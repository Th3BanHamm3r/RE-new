/* global Renew */
/* exported RenewMedia */
var RenewMedia = (() => {
  "use strict";
  class VideoPreservationError extends Error {
    stage;
    status;
    retryable;

    constructor(stage, message, status = undefined, retryable = false) {
      super(message);
      this.stage = stage;
      this.status = status;
      this.retryable = retryable;
      this.name = "VideoPreservationError";
    }
  }

  const TRANSPORT_PARAM_ALLOWLIST = new Set([
    "__a",
    "__aaid",
    "__ccg",
    "__comet_req",
    "__crn",
    "__csr",
    "__dyn",
    "__hblp",
    "__hs",
    "__hsdp",
    "__hsi",
    "__req",
    "__rev",
    "__s",
    "__sjsp",
    "__spin_b",
    "__spin_r",
    "__spin_t",
    "__user",
    "dpr",
    "fb_dtsg",
    "jazoest",
    "lsd",
    "qpl_active_flow_ids",
  ]);

  function filterTransportParams(params) {
    return Object.fromEntries(
      Object.entries(params ?? {}).filter(
        ([name, value]) =>
          TRANSPORT_PARAM_ALLOWLIST.has(name) &&
          ["string", "number", "boolean"].includes(typeof value),
      ),
    );
  }

  function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function uploadSettings(raw, report = undefined) {
    // Facebook sometimes embeds the configuration as a JSON-encoded string.
    function decode(value) {
      for (let level = 0; level < 2 && typeof value === "string"; level++) {
        try {
          value = JSON.parse(value);
        } catch {
          break;
        }
      }
      return value;
    }
    const config = decode(raw);
    const video = decode(config?.video_upload_config ?? config);
    Renew.check(
      isPlainObject(video) &&
        typeof video.source === "string" &&
        video.source.trim(),
      "Facebook video upload configuration is invalid.",
      "VIDEO_UPLOAD_CONFIG",
    );
    // Optional routes (including non-video services) can co-exist with
    // the working pair. Never let one bad alternative poison either stage.
    const best = new Map();
    const queue = [video, config];
    const seen = new Set();
    let rejected = 0;
    for (const item of queue) {
      if (!item || typeof item !== "object" || seen.has(item)) continue;
      seen.add(item);
      for (const [name, value] of Object.entries(item)) {
        if (value && typeof value === "object") queue.push(value);
        if (typeof value !== "string") continue;
        const match = name
          .toLowerCase()
          .match(/(?:^|_)(start|receive)_uri(?:_|$)/);
        if (!match) continue;
        const stage = match[1];
        let url;
        try {
          url = Renew.videoEndpoint(value, stage);
        } catch {
          rejected++;
          continue;
        }
        const service =
          url.hostname === "vupload-edge.facebook.com"
            ? "edge"
            : ["vupload.facebook.com", "upload.facebook.com"].includes(
                  url.hostname,
                )
              ? "upload"
              : "web";
        const rank =
          (service === "edge" ? 4 : service === "upload" ? 2 : 0) +
          Number(/chunk/i.test(name));
        if (!best.has(stage) || rank > best.get(stage).rank) {
          url.hash = "";
          // Firefox content scripts may expose URLSearchParams without
          // iterable methods. Keep the original encoding of route parameters.
          try {
            url.search = url.search
              .slice(1)
              .split("&")
              .filter((pair) => {
                const name = decodeURIComponent(pair.split("=", 1)[0]);
                return !/^(?:fb_dtsg|lsd|jazoest|__user|access_token|authorization)$/i.test(
                  name,
                );
              })
              .join("&");
          } catch {
            rejected++;
            continue;
          }
          best.set(stage, { url, rank, service });
        }
      }
    }
    // Only fixed labels and counts enter a diagnostic report.
    const start = best.get("start");
    const receive = best.get("receive");
    report?.(
      "Video routes — start " +
        (start?.service ?? "missing") +
        ", receive " +
        (receive?.service ?? "missing") +
        ", rejected " +
        rejected,
    );
    Renew.check(
      start && receive,
      "No approved video upload host for " +
        (!start && !receive
          ? "start and receive"
          : !start
            ? "start"
            : "receive") +
        ". No upload was sent.",
      "VIDEO_UPLOAD_ENDPOINT",
    );
    return {
      start: start.url,
      receive: receive.url,
      source: video.source,
      composerDialogVersion:
        typeof video.composer_dialog_version === "string"
          ? video.composer_dialog_version
          : "",
    };
  }

  function getPreferredVideoUrl(videos) {
    for (const field of [
      "playable_url_quality_hd",
      "playable_url",
      "playable_url_quality_sd",
    ]) {
      for (const video of videos) {
        const url = video?.[field];
        if (typeof url !== "string" || !url) continue;
        try {
          return Renew.media(url);
        } catch {
          // Other verified records for this same ID may have a usable URL.
        }
      }
    }
    throw new Error("Facebook did not provide a downloadable video source.");
  }

  function buildUrlSearchParams(values) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(values))
      if (value != null) params.set(key, String(value));
    return params;
  }

  function inferVideoFileExtension(raw, type) {
    // A local retry deliberately has no signed CDN URL in its backup.
    const path = raw === null ? "" : new URL(Renew.media(raw)).pathname;
    const extension = path.match(/\.(mp4|webm|mov)$/i)?.[1];
    if (extension) return extension.toLowerCase();
    Renew.check(
      ["video/mp4", "video/quicktime", "video/webm"].includes(type),
      "Unsupported backup video type.",
    );
    return type === "video/quicktime"
      ? "mov"
      : type === "video/webm"
        ? "webm"
        : "mp4";
  }

  async function postMedia({ url, body, signal, assertCurrent, headers = {} }) {
    signal.throwIfAborted();
    await assertCurrent();
    signal.throwIfAborted();
    return fetch(url, {
      method: "POST",
      body,
      headers,
      mode: "cors",
      credentials: "include",
      referrerPolicy: "no-referrer",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
    });
  }

  function decodeUploadBody(raw) {
    return JSON.parse(raw.replace(/^\s*for\s*\(;;\);\s*/, ""));
  }

  // Use only the saved bytes on an explicit retry. Never follow an upload
  // destination from a listing or put a session token in the URL.
  async function uploadPhoto(
    { actorId, targetId, fbDtsg, signal, assertCurrent },
    blob,
  ) {
    signal.throwIfAborted();
    Renew.check(
      Renew.id(actorId) &&
        Renew.id(targetId) &&
        typeof fbDtsg === "string" &&
        fbDtsg.length > 0,
      "Invalid photo upload session.",
    );
    Renew.check(
      blob instanceof Blob &&
        blob.size > 0 &&
        blob.size <= 20 * 1024 * 1024 &&
        [
          "image/jpeg",
          "image/jpg",
          "image/png",
          "image/webp",
          "image/avif",
        ].includes(blob.type),
      "Invalid backup photo.",
    );
    const url = new URL(
      "https://upload.facebook.com/ajax/react_composer/attachments/photo/upload",
    );
    url.search = new URLSearchParams({
      av: actorId,
      __user: actorId,
      __a: "1",
    }).toString();
    const body = new FormData();
    body.append("fb_dtsg", fbDtsg);
    body.append("target_id", targetId);
    body.append("source", "8");
    body.append("profile_id", actorId);
    body.append("farr", blob, "blob");
    const response = await postMedia({ url, body, signal, assertCurrent });
    signal.throwIfAborted();
    Renew.check(
      response.status === 200 && !response.redirected && response.body,
      "Facebook photo upload request failed.",
      "PHOTO_UPLOAD",
    );
    // Bound the response even if the server did not provide a length.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1024 * 1024) {
        await reader.cancel();
        throw new Renew.ValidationError(
          "Oversized photo upload response.",
          "PHOTO_UPLOAD",
        );
      }
      text += decoder.decode(value, { stream: true });
    }
    let result;
    try {
      result = decodeUploadBody(text + decoder.decode());
    } catch {
      throw new Renew.ValidationError(
        "Unreadable photo upload response.",
        "PHOTO_UPLOAD",
      );
    }
    const payload = result?.payload;
    const photoId = Renew.exactId(payload?.photoID);
    Renew.check(
      isPlainObject(result) &&
        isPlainObject(payload) &&
        [result, payload].every(
          (part) =>
            !part.error &&
            !part.error_code &&
            !part.errorSummary &&
            part.success !== false &&
            (part.errors == null ||
              (Array.isArray(part.errors) && !part.errors.length)),
        ) &&
        Renew.id(photoId),
      "Facebook did not confirm a photo ID.",
      "PHOTO_UPLOAD",
    );
    return photoId;
  }

  function readUploadOffset(data, key, stage) {
    const value = data[key];
    const offset =
      typeof value === "string" && /^(0|[1-9]\d*)$/.test(value)
        ? Number(value)
        : value;
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new VideoPreservationError(
        stage,
        `Facebook returned invalid ${stage} upload offsets.`,
      );
    return offset;
  }

  async function parseUploadResponse(response, stage) {
    if (!response.ok)
      throw new VideoPreservationError(
        stage,
        `Facebook video ${stage} request failed.`,
        response.status,
        response.status === 408 ||
          response.status === 429 ||
          response.status >= 500,
      );
    const raw = await response.text();
    let parsed;
    try {
      parsed = decodeUploadBody(raw);
    } catch {
      throw new VideoPreservationError(
        stage,
        "Facebook returned an unreadable video upload response.",
      );
    }
    const payload = parsed?.payload ?? parsed;
    if (!isPlainObject(payload) || parsed?.error || payload.error)
      throw new VideoPreservationError(
        stage,
        "Facebook rejected the video upload request.",
      );
    return payload;
  }

  async function uploadVideo(
    {
      sourceUrl,
      rawConfig,
      actorId,
      fbDtsg,
      lsd,
      transportParams,
      signal,
      assertCurrent,
      createId = () => crypto.randomUUID(),
      onProgress = undefined,
    },
    blob,
  ) {
    signal.throwIfAborted();
    const settings = uploadSettings(rawConfig);
    const waterfall = createId();
    const fields = {
      ...filterTransportParams(transportParams),
      __user: actorId,
      __a: 1,
      fb_dtsg: fbDtsg,
      lsd,
      jazoest: `2${[...fbDtsg].reduce((sum, char) => sum + char.charCodeAt(0), 0)}`,
      target_id: actorId,
      source: settings.source,
      composer_dialog_version: settings.composerDialogVersion,
      waterfall_id: waterfall,
      has_file_been_replaced: false,
      supports_chunking: true,
      partition_start_offset: 0,
      partition_end_offset: blob.size,
    };

    async function post(stage, body) {
      const response = await postMedia({
        url: settings[stage],
        body,
        signal,
        assertCurrent,
        headers: { X_FB_VIDEO_WATERFALL_ID: waterfall },
      });
      const payload = await parseUploadResponse(response, stage);
      signal.throwIfAborted();
      return payload;
    }
    const started = await post(
      "start",
      buildUrlSearchParams({
        ...fields,
        file_size: blob.size,
        file_extension: inferVideoFileExtension(sourceUrl, blob.type),
        supports_file_api: true,
        spherical: false,
        composer_entry_point_ref: "",
        composer_work_shared_draft_mode: "",
        creator_product: 2,
        video_publisher_action_source: "",
      }),
    );
    const videoId = started.video_id;
    if (!Renew.id(videoId))
      throw new VideoPreservationError(
        "start",
        "Facebook did not return a fresh video ID.",
      );

    let start = readUploadOffset(started, "start_offset", "start");
    let end = readUploadOffset(started, "end_offset", "start");
    Renew.check(start === 0 && blob.size > 0, "Invalid video upload start.");
    while (start < blob.size) {
      if (end <= start || end > blob.size)
        throw new VideoPreservationError(
          "receive",
          "Facebook returned invalid receive upload offsets.",
        );

      const form = new FormData();
      form.append("video_file_chunk", blob.slice(start, end), "blob");
      buildUrlSearchParams({
        ...fields,
        video_id: videoId,
        start_offset: start,
        end_offset: end,
      }).forEach((value, key) => form.append(key, value));
      const result = await post("receive", form);
      const nextStart = readUploadOffset(result, "start_offset", "receive");
      const nextEnd = readUploadOffset(result, "end_offset", "receive");
      if (nextStart !== end)
        throw new VideoPreservationError(
          "receive",
          "Facebook video upload stopped progressing.",
        );
      if (
        nextEnd > blob.size ||
        nextEnd < nextStart ||
        (nextStart < blob.size && nextEnd === nextStart)
      )
        throw new VideoPreservationError(
          "receive",
          "Facebook returned invalid receive upload offsets.",
        );
      start = nextStart;
      end = nextEnd;
      onProgress?.(start, blob.size);
    }
    return videoId;
  }

  return { uploadPhoto, uploadVideo, uploadSettings, getPreferredVideoUrl };
})();
