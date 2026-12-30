import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const config = {
  source: "MARKETPLACE",
  start_uri: "https://upload.facebook.com/start?fb_dtsg=stale",
  receive_uri: "https://vupload-edge.facebook.com/receive?lsd=stale",
};
const movie = new Blob(["abcdef"], { type: "video/mp4" });
const photo = new Blob(["fixture-photo"], { type: "image/png" });
function uploader(replies, overrides = {}) {
  const requests = [],
    progress = [];
  const env = vm.createContext({
    URL,
    URLSearchParams,
    FormData,
    Blob,
    TextDecoder,
    AbortSignal,
    fetch: async (url, options) => {
      requests.push({ url, ...options });
      const reply = replies.shift();
      if (!reply) throw Error("Unexpected extra upload request");
      return reply instanceof Response
        ? reply
        : new Response("for (;;);" + JSON.stringify({ payload: reply }));
    },
  });
  for (const file of ["renew.js", "media.js"])
    vm.runInContext(
      readFileSync(new URL("../" + file, import.meta.url), "utf8"),
      env,
    );
  const media = env.RenewMedia;
  const upload = (video = movie) =>
    media.uploadVideo(
      {
        sourceUrl: "https://video.fbcdn.net/clip.mp4",
        actorId: "99",
        fbDtsg: "test-token",
        lsd: "test-param",
        rawConfig: JSON.stringify({ video_upload_config: config }),
        transportParams: { ignored: "not allowed", __rev: 7, __user: "other" },
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        createId: () => "test-run",
        onProgress: (sent, total) => progress.push([sent, total]),
        ...overrides,
      },
      video,
    );
  const uploadPhoto = (image = photo) =>
    media.uploadPhoto(
      {
        actorId: "99",
        targetId: "111",
        fbDtsg: "test-token",
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        ...overrides,
      },
      image,
    );
  return { upload, uploadPhoto, requests, progress, media };
}
const start = { video_id: "234", start_offset: 0, end_offset: 3 };

test("photo • upload saved bytes once to the fixed endpoint with session fields in the body", async () => {
  let checks = 0;
  const { uploadPhoto, requests } = uploader(
    [{ photoID: "9007199254740993" }],
    {
      assertCurrent: async () => {
        checks++;
      },
    },
  );
  assert.equal(await uploadPhoto(), "9007199254740993");
  assert.equal(checks, 1);
  assert.equal(requests.length, 1);
  const [req] = requests;
  assert.equal(
    req.url.href,
    "https://upload.facebook.com/ajax/react_composer/attachments/photo/upload?av=99&__user=99&__a=1",
  );
  assert.equal(req.method, "POST");
  assert.equal(req.mode, "cors");
  assert.equal(req.credentials, "include");
  assert.equal(req.redirect, "error");
  assert.equal(req.referrerPolicy, "no-referrer");
  assert.equal(req.signal.aborted, false);
  assert.ok(req.body instanceof FormData);
  assert.equal(req.body.get("profile_id"), "99");
  assert.equal(req.body.get("target_id"), "111");
  assert.equal(req.body.get("source"), "8");
  assert.equal(req.body.get("fb_dtsg"), "test-token");
  const file = req.body.get("farr");
  assert.equal(file.type, photo.type);
  assert.equal(await file.text(), await photo.text());
  const numeric = uploader([Response.json({ payload: { photoID: 234 } })]);
  assert.equal(await numeric.uploadPhoto(), "234");
});

test("photo • invalid backup, lost session or cancellation prevents the request", async () => {
  const controller = new AbortController();
  for (const [options, blob, reason] of [
    [{ actorId: "other" }, photo, /session/],
    [{ targetId: "" }, photo, /session/],
    [{ fbDtsg: "" }, photo, /session/],
    [{}, new Blob([], { type: "image/png" }), /backup photo/],
    [{}, movie, /backup photo/],
    [{}, { type: "image/png", size: 1 }, /backup photo/],
    [
      {
        assertCurrent: async () => {
          throw Error("Account changed");
        },
      },
      photo,
      /Account changed/,
    ],
    [
      {
        signal: controller.signal,
        assertCurrent: async () => controller.abort(),
      },
      photo,
      { name: "AbortError" },
    ],
    [{ signal: controller.signal }, photo, { name: "AbortError" }],
  ]) {
    const { uploadPhoto, requests } = uploader([], options);
    await assert.rejects(() => uploadPhoto(blob), reason);
    assert.equal(requests.length, 0);
  }
});

test("photo • reject malformed, failed or ambiguous responses without replay", async () => {
  for (const reply of [
    new Response("", { status: 429 }),
    new Response("<!DOCTYPE html>"),
    new Response("x".repeat(1024 * 1024 + 1)),
    Response.json({ photoID: "234" }),
    Response.json({ error: true, payload: { photoID: "234" } }),
    Response.json({ errors: [{}], payload: { photoID: "234" } }),
    Response.json({ error_code: 42, payload: { photoID: "234" } }),
    { error: true, photoID: "234" },
    { errorSummary: "Failed", photoID: "234" },
    { success: false, photoID: "234" },
    { errors: [{}], photoID: "234" },
    { photoID: "0" },
    { photoID: "1234 " },
    { photoID: Number.MAX_SAFE_INTEGER + 1 },
    { photoID: null },
    {},
  ]) {
    const { uploadPhoto, requests } = uploader([reply]);
    await assert.rejects(uploadPhoto, { code: "PHOTO_UPLOAD" });
    assert.equal(requests.length, 1);
  }
});

test("video • retry infers the file extension from the saved type without a source URL", async () => {
  for (const [type, ext] of [
    ["video/mp4", "mp4"],
    ["video/quicktime", "mov"],
    ["video/webm", "webm"],
  ]) {
    const { upload, requests } = uploader(
      [
        { ...start, end_offset: 6 },
        { start_offset: 6, end_offset: 6 },
      ],
      { sourceUrl: null },
    );
    assert.equal(await upload(new Blob([movie], { type })), "234");
    assert.equal(requests[0].body.get("file_extension"), ext);
  }
  const { upload, requests } = uploader([], { sourceUrl: null });
  await assert.rejects(() => upload(photo), /video type/);
  assert.equal(requests.length, 0);
});

test("video • select HD, send ordered chunks, filter transport keys and report progress", async () => {
  const { media, upload, requests, progress } = uploader([
    start,
    { start_offset: 3, end_offset: 6 },
    { start_offset: 6, end_offset: 6 },
  ]);
  assert.equal(
    media.getPreferredVideoUrl([
      {
        playable_url_quality_hd: "https://video.fbcdn.net/HD",
        playable_url: "https://video.fbcdn.net/SD",
      },
    ]),
    "https://video.fbcdn.net/HD",
  );
  assert.throws(() => media.getPreferredVideoUrl([{}]), /downloadable/);
  assert.equal(
    media.getPreferredVideoUrl([
      { playable_url_quality_hd: "https://example.org/invalid" },
      { playable_url: "https://video.fbcdn.net/clip.mp4" },
    ]),
    "https://video.fbcdn.net/clip.mp4",
  );
  assert.equal(await upload(), "234");
  assert.deepEqual(progress, [
    [3, 6],
    [6, 6],
  ]);
  assert.deepEqual(
    requests.map((x) => x.url.pathname),
    ["/start", "/receive", "/receive"],
  );
  for (const req of requests) {
    assert.equal(req.url.search, "");
    assert.equal(req.method, "POST");
    assert.equal(req.redirect, "error");
    assert.equal(req.body.get("ignored"), null);
    assert.equal(req.body.get("__user"), "99");
    assert.equal(req.body.get("__rev"), "7");
    assert.equal(req.body.get("fb_dtsg"), "test-token");
  }
  assert.equal(requests[0].body.get("file_size"), "6");
  const chunks = await Promise.all(
    requests.slice(1).map((r) => r.body.get("video_file_chunk").text()),
  );
  assert.deepEqual(chunks, ["abc", "def"]);
});

test("video • reject unapproved hosts before sending data", async () => {
  const { upload, requests } = uploader([], {
    rawConfig: { ...config, receive_uri: "https://untrusted.invalid/receive" },
  });
  await assert.rejects(upload, /upload host/);
  assert.equal(requests.length, 0);
});
for (const [name, response, reason] of [
  ["stalled chunk", { start_offset: 0, end_offset: 3 }, /progressing/],
  ["skipped bytes", { start_offset: 4, end_offset: 6 }, /progressing/],
  ["invalid offsets", { start_offset: 3, end_offset: 9 }, /offsets/],
  ["server rejection", { error: true }, /rejected/],
  ["unreadable response", new Response("invalid"), /unreadable/],
  ["throttling", new Response("", { status: 429 }), /request failed/],
])
  test("video • stop without replay on " + name, async () => {
    const { upload, requests } = uploader([start, response]);
    await assert.rejects(upload, reason);
    assert.equal(requests.length, 2);
  });

test("video • reject missing identifiers before sending any chunks", async () => {
  const { upload, requests } = uploader([{ ...start, video_id: "" }]);
  await assert.rejects(upload, /video ID/);
  assert.equal(requests.length, 1);
});

test("video • invalid initial and final offsets never produce a completed upload", async () => {
  for (const offset of [
    null,
    false,
    "",
    " ",
    "0.0",
    "+0",
    "00",
    [],
    -1,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    const { upload, requests } = uploader([{ ...start, start_offset: offset }]);
    await assert.rejects(upload, /offsets/);
    assert.equal(requests.length, 1);
  }
  for (const offset of [null, false, " ", 0, 5, 99]) {
    const { upload, requests, progress } = uploader([
      { ...start, end_offset: "6" },
      { start_offset: "6", end_offset: offset },
    ]);
    await assert.rejects(upload, /offsets/);
    assert.equal(requests.length, 2);
    assert.deepEqual(progress, []);
  }
});

test("video • reauthenticate before every request and stop on session loss", async () => {
  let checks = 0;
  const { upload, requests } = uploader(
    [start, { start_offset: 3, end_offset: 6 }],
    {
      assertCurrent: async () => {
        if (++checks === 3) throw Error("Account changed");
      },
    },
  );
  await assert.rejects(upload, /Account changed/);
  assert.equal(checks, 3);
  assert.equal(requests.length, 2);
});

test("video • disconnect aborts the active signal and blocks further chunks", async () => {
  const controller = new AbortController();
  const { upload, requests } = uploader(
    [start, { start_offset: 3, end_offset: 6 }],
    { signal: controller.signal, onProgress: () => controller.abort() },
  );
  await assert.rejects(upload, { name: "AbortError" });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].signal.aborted, true);
  const cancelled = uploader([], { signal: controller.signal });
  await assert.rejects(cancelled.upload, { name: "AbortError" });
  assert.equal(cancelled.requests.length, 0);
});

test("video • cancellation during authentication prevents the pending POST", async () => {
  const controller = new AbortController();
  const { upload, requests } = uploader([], {
    signal: controller.signal,
    assertCurrent: async () => controller.abort(),
  });
  await assert.rejects(upload, { name: "AbortError" });
  assert.equal(requests.length, 0);
});

test("video • prefer validated edge chunk endpoints and accept exact string offsets", async () => {
  const { upload, requests } = uploader(
    [
      { ...start, start_offset: "0", end_offset: "6" },
      { start_offset: "6", end_offset: "6" },
    ],
    {
      rawConfig: JSON.stringify(
        JSON.stringify({
          ...config,
          chunk: {
            chunk_start_uri:
              "https://vupload-edge.facebook.com/open?lsd=secret&lsd=old&jazoest=stale",
            chunk_receive_uri:
              "https://vupload-edge.facebook.com/chunk?__user=old",
          },
        }),
      ),
    },
  );
  assert.equal(await upload(), "234");
  assert.deepEqual(
    requests.map(({ url }) => url.pathname + url.search),
    ["/open", "/chunk"],
  );
  assert.equal(requests[1].body.get("video_id"), "234");
});

test("video • skip unusable alternatives and choose the validated edge pair", async () => {
  const { upload, requests } = uploader(
    [
      { ...start, end_offset: 6 },
      { start_offset: 6, end_offset: 6 },
    ],
    {
      rawConfig: {
        video_upload_config: {
          ...config,
          chunk_start_uri: "https://untrusted.invalid/start?value=private",
          unreliable_receive_uri: "not a URL",
          irrelevant_restart_uri: "https://vupload-edge.facebook.com/wrong",
          streams: [
            {
              chunk_start_uri:
                "https://vupload-edge.facebook.com/open?fb_dtsg=old&__user=secret&keep=yes#private",
              chunk_receive_uri:
                "https://vupload-edge.facebook.com/chunk?lsd=old",
            },
          ],
        },
        alt_receive_uri: "https://upload.facebook.com.example.org/receive",
      },
    },
  );
  assert.equal(await upload(), "234");
  assert.deepEqual(
    requests.map((r) => r.url.href),
    [
      "https://vupload-edge.facebook.com/open?keep=yes",
      "https://vupload-edge.facebook.com/chunk",
    ],
  );
});

test("video • allow only stage-specific web video routes as a fallback", async () => {
  const { upload, requests } = uploader(
    [
      { ...start, end_offset: 6 },
      { start_offset: 6, end_offset: 6 },
    ],
    {
      rawConfig: {
        source: "MARKETPLACE",
        start_uri:
          "https://www.facebook.com/ajax/video/upload/requests/start/?lsd=private",
        receive_uri:
          "https://web.facebook.com/ajax/video/upload/requests/receive/",
      },
    },
  );
  assert.equal(await upload(), "234");
  assert.deepEqual(
    requests.map((r) => r.url.href),
    [
      "https://www.facebook.com/ajax/video/upload/requests/start/",
      "https://web.facebook.com/ajax/video/upload/requests/receive/",
    ],
  );
  for (const receive_uri of [
    "https://www.facebook.com/ajax/video/upload/requests/start/",
    "https://www.facebook.com/ajax/video/upload/requests/receive/extra",
    "https://www.facebook.com/login",
    "https://www.facebook.com/api/graphql/",
    "https://untrusted.facebook.com/ajax/video/upload/requests/receive/",
    "https://vupload-edge.facebook.com.example.org/receive",
    "https://name@vupload.facebook.com/receive",
    "https://upload.facebook.com:8443/receive",
    "http://upload.facebook.com/receive",
    "//vupload.facebook.com/receive",
    "invalid",
  ]) {
    const blocked = uploader([], { rawConfig: { ...config, receive_uri } });
    await assert.rejects(blocked.upload, { code: "VIDEO_UPLOAD_ENDPOINT" });
    assert.equal(blocked.requests.length, 0);
  }
});

test("video • route filtering strips duplicate, encoded and mixed-case credentials without changing signed parameters", () => {
  const { media } = uploader([]);
  const settings = media.uploadSettings({
    ...config,
    start_uri:
      "https://upload.facebook.com/start?LSd=a&%66b_dtsg=b&lsd=c&access_token=d&sign=abc%2B%20def#private",
    receive_uri:
      "https://upload.facebook.com/receive?%61uthorization=a&__user=b&JAZOEST=c",
  });
  assert.equal(
    settings.start.href,
    "https://upload.facebook.com/start?sign=abc%2B%20def",
  );
  assert.equal(settings.receive.href, "https://upload.facebook.com/receive");
  assert.throws(
    () =>
      media.uploadSettings({
        ...config,
        start_uri: "https://upload.facebook.com/start?%GG=1",
      }),
    /No approved video upload host/,
  );
});
