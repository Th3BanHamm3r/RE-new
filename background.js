/* global Renew */
// Firefox requires the cookies permission to select a container. No
// cookie contents are read. Never fall back to the default container.
async function openInContainer(tab, url, active) {
  Renew.check(
    !tab.incognito &&
      typeof tab.cookieStoreId === "string" &&
      tab.cookieStoreId.length > 0,
    "Cannot identify the Firefox container. Reload Selling.",
  );
  return browser.tabs.create({
    windowId: tab.windowId,
    cookieStoreId: tab.cookieStoreId,
    active,
    url,
  });
}

(() => {
  "use strict";
  const { check, id, doc, operations } = Renew;
  const live = new Map(),
    locks = new Map(),
    helpers = new Set(),
    badged = new Set(),
    backupJobs = new Map();
  let transfer = null;
  const legacy = [
    "FB_TOKEN_CACHE",
    "FB_DOC_ID_CACHE",
    "mrf_listings",
    "mrf_relisted",
    "mrf_has_relisted",
    "mrf_show_celebration",
  ];
  const clearLegacy = () =>
    browser.storage.local
      .remove(legacy)
      .catch(() => console.warn("RE:new could not clear legacy caches."));
  browser.runtime.onInstalled.addListener(clearLegacy);
  void clearLegacy();

  const facebookPages = [
    "https://www.facebook.com/*",
    "https://web.facebook.com/*",
  ];
  function sellingTab(tabId, tab) {
    return (
      !tab.incognito &&
      !helpers.has(tabId) &&
      Renew.selling(tab.url) &&
      new URL(tab.url).hash !== "#renew-helper"
    );
  }

  const startupWarnings = new Set();
  async function clearWarning(tabId) {
    if (!startupWarnings.delete(tabId)) return;
    await Promise.allSettled([
      browser.action.setBadgeText({ tabId, text: "" }),
      browser.action.setTitle({ tabId, title: null }),
    ]);
  }
  async function startSelling(tabId, tab) {
    if (!sellingTab(tabId, tab) || tab.status !== "complete") return;
    try {
      // The document_idle script may already be running. Use only the
      // extension's isolated world and never run duplicate scans on recovery.
      const [probe] = await browser.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        world: "ISOLATED",
        func: () => {
          const wake = globalThis["__renewSellingController"];
          if (typeof wake !== "function") return false;
          wake();
          return true;
        },
      });
      if (probe?.result !== true) {
        const files = browser.runtime.getManifest().content_scripts[0].js;
        const results = await browser.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          files,
        });
        check(
          results.length && results.every((entry) => !entry.error),
          "Panel could not start.",
        );
      }
      await clearWarning(tabId);
    } catch {
      const current = await browser.tabs.get(tabId).catch(() => null);
      if (!current || !sellingTab(tabId, current) || current.url !== tab.url)
        return;
      const allowed = await browser.permissions
        .contains({ origins: [new URL(current.url).origin + "/*"] })
        .catch(() => false);
      const title = allowed
        ? "RE:new could not start. Reload the extension and refresh Selling."
        : "RE:new needs site access. Allow this Facebook site in Firefox Add-ons.";
      startupWarnings.add(tabId);
      console.warn(title);
      await Promise.allSettled([
        browser.action.setBadgeText({ tabId, text: "!" }),
        browser.action.setTitle({ tabId, title }),
      ]);
    }
  }

  // Existing tabs do not necessarily receive a new declarative script when
  // Firefox reloads the extension. Repair only already open Selling tabs.
  browser.runtime.onInstalled.addListener(async () => {
    const tabs = await browser.tabs.query({ url: facebookPages });
    await Promise.all(tabs.map((tab) => startSelling(tab.id, tab)));
  });

  // History navigation can switch the route before the initial document
  // finishes. Firefox can then send only a status change for the final URL.
  browser.tabs.onUpdated.addListener(
    async (tabId, change, tab) => {
      if (
        (change.url && change.url !== tab.url) ||
        (!change.url && change.status !== "complete") ||
        tab.incognito ||
        helpers.has(tabId)
      )
        return;
      if (!sellingTab(tabId, tab)) {
        if (transfer?.tabId === tabId) releaseVideo(transfer);
        cancelBackup(tabId);
        await clearWarning(tabId);
        if (badged.delete(tabId))
          await browser.action
            .setBadgeText({ tabId, text: "" })
            .catch(() => undefined);
        return;
      }
      await startSelling(tabId, tab);
    },
    { properties: ["url", "status"], urls: facebookPages },
  );

  function senderTab(sender) {
    check(
      sender.id === browser.runtime.id &&
        sender.frameId === 0 &&
        Number.isInteger(sender.tab?.id) &&
        !sender.tab.incognito &&
        !helpers.has(sender.tab.id) &&
        Renew.selling(sender.url) &&
        new URL(sender.url).hash !== "#renew-helper" &&
        Renew.selling(sender.tab.url) &&
        new URL(sender.url).origin === new URL(sender.tab.url).origin,
      "Open the Selling page in a regular Firefox tab.",
    );
    return sender.tab;
  }

  async function permission(origin) {
    check(
      await browser.permissions.contains({ origins: [origin + "/*"] }),
      "Allow RE:new access to Facebook and its media hosts in Firefox Add-ons, then reload Selling.",
    );
  }

  // Executed in the page. All reads are fixed here, with no caller-selected methods.
  async function readInPage(kind, op, path, waitMs, origin, listing) {
    const end = Date.now() + waitMs;
    const inspected = new WeakMap();
    for (;;) {
      if (
        location.origin !== origin ||
        location.pathname.replace(/\/+$/, "") !== path ||
        (kind === "composer" &&
          new URL(location.href).searchParams.get("listing_id") !== listing)
      )
        return null;
      try {
        const read = window["require"];
        const user = read("CurrentUserInitialData")?.USER_ID;
        if (user) {
          if (kind === "identity") {
            const token = read("DTSGInitialData")?.token;
            if (token) return { user, value: token };
          } else if (kind === "params") {
            const p = read("getAsyncParams")("POST");
            if (p?.lsd && (!p.__user || String(p.__user) === user)) {
              const value = {};
              for (const key of [
                "lsd",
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
                "dpr",
                "qpl_active_flow_ids",
              ]) {
                if (["string", "boolean", "number"].includes(typeof p[key]))
                  value[key] = p[key];
              }
              return { user, value };
            }
          } else if (op) {
            // MAIN-world modules can wrap the ID in functions or objects
            // that Firefox cannot clone. Only inspect known Relay containers.
            const queue = [read(op + "_facebookRelayOperation")];
            const seen = new Set();
            const ids = new Set();
            for (const value of queue) {
              if (value == null || seen.has(value)) continue;
              seen.add(value);
              if (seen.size > 64) return null;
              if (typeof value === "number" && !Number.isSafeInteger(value))
                return null;
              if (typeof value === "string" || typeof value === "number") {
                if (/^[1-9]\d{7,29}$/.test(String(value)))
                  ids.add(String(value));
                continue;
              }
              if (typeof value !== "object" && typeof value !== "function")
                continue;
              for (const key of [
                "id",
                "doc_id",
                "docId",
                "params",
                "default",
                "request",
                "operation",
                "node",
                "value",
                "relayOperation",
                "preloadableRequest",
                "concreteRequest",
              ]) {
                const child = value[key];
                if (child != null) queue.push(child);
              }
            }
            if (ids.size > 1) return null;
            if (ids.size === 1)
              return { user, value: ids.values().next().value };
          } else {
            const key =
              kind === "market"
                ? "current_marketplace"
                : "marketplace_composer_video_uploader_config";
            const markets = new Set();
            for (const script of document.querySelectorAll(
              'script[type="application/json"]',
            )) {
              const text = script.textContent;
              if (inspected.get(script) === text) continue;
              inspected.set(script, text);
              let data;
              try {
                data = JSON.parse(text.replace(/^\s*for\s*\(;;\);\s*/, ""));
              } catch {
                continue;
              }
              const stack = [data];
              while (stack.length) {
                const obj = stack.pop();
                if (!obj || typeof obj !== "object") continue;
                if (kind === "market") {
                  const raw = obj[key]?.id;
                  if (raw != null) {
                    const market = Number.isSafeInteger(raw)
                      ? String(raw)
                      : raw;
                    if (
                      typeof market !== "string" ||
                      !/^[1-9]\d{0,29}$/.test(market)
                    )
                      return null;
                    markets.add(market);
                  }
                } else if (obj[key]) return { user, value: obj[key] };
                for (const x of Object.values(obj))
                  if (x && typeof x === "object") stack.push(x);
              }
            }
            if (markets.size > 1) return null;
            if (markets.size === 1)
              return { user, value: markets.values().next().value };
          }
        }
      } catch {
        /* Modules are loaded asynchronously. */
      }
      if (Date.now() >= end) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return null;
  }

  async function inject(tabId, expected, kind, actor, waitMs) {
    const tab = await browser.tabs.get(tabId);
    const url = Renew.secure(tab.url);
    const path = expected.pathname.replace(/\/+$/, "");
    check(
      url.origin === expected.origin &&
        url.pathname.replace(/\/+$/, "") === path &&
        (kind !== "composer" ||
          url.searchParams.get("listing_id") ===
            expected.searchParams.get("listing_id")),
      "Marketplace navigation changed. Refresh Selling.",
    );
    if (kind === "item") {
      const listing = path.split("/").at(-1);
      check(
        id(listing) && helperPage(tab.url, expected),
        "Item navigation changed.",
      );
      const [result] = await browser.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: Renew.readItemPage,
        args: [expected.origin, listing, waitMs],
      });
      const pair = result?.result;
      check(
        pair?.user === actor,
        "Cannot verify the item tab account. Reload Selling.",
      );
      check(
        pair.value,
        pair.reason === "partial"
          ? "The item page did not include the listing ID, type, price or location."
          : pair.reason === "different" || pair.reason === "conflict"
            ? "Item details conflict with the selected listing."
            : "Facebook did not load the item details. Open the listing in Selling and check its availability.",
        pair.reason === "different" || pair.reason === "conflict"
          ? "ITEM_CONFLICT"
          : "ITEM_NOT_READY",
      );
      check(
        JSON.stringify(pair.value).length < 1000000,
        "Item data is too large.",
      );
      Renew.identity(pair.value.target, listing, actor);
      return pair.value;
    }
    const op = Object.hasOwn(operations, kind) ? operations[kind] : null;
    const [result] = await browser.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: readInPage,
      args: [
        kind,
        op,
        path,
        waitMs,
        expected.origin,
        expected.searchParams.get("listing_id"),
      ],
    });
    const pair = result?.result;
    if (!pair) return null;
    check(
      id(pair.user) && (!actor || pair.user === actor),
      "Account changed. Reload Selling.",
    );
    const value = pair.value;
    if (kind === "identity") {
      check(
        typeof value === "string" && value.length > 0 && value.length < 8192,
        "Invalid session data.",
      );
      return { user: pair.user, token: value };
    }
    if (kind === "params")
      check(
        typeof value?.lsd === "string" &&
          value.lsd.length > 0 &&
          JSON.stringify(value).length < 65536,
        "Incomplete video parameters.",
      );
    else if (kind === "market")
      check(id(value), "Missing Marketplace identity.");
    else if (kind === "videoConfig")
      check(
        JSON.stringify(value).length < 500000,
        "Invalid video configuration.",
      );
    else check(doc(value), "Invalid operation ID.");
    return value;
  }

  function helperPage(raw, expected) {
    try {
      const url = Renew.secure(raw);
      return (
        url.origin === expected.origin &&
        url.pathname.replace(/\/+$/, "") ===
          expected.pathname.replace(/\/+$/, "") &&
        url.search === expected.search &&
        url.hash === expected.hash
      );
    } catch {
      return false;
    }
  }

  async function helper(tab, expected, kind, actor) {
    const created = await openInContainer(tab, expected.href, false);
    helpers.add(created.id);
    try {
      const deadline = Date.now() + 25000;
      while (Date.now() < deadline) {
        const status = await browser.tabs.get(created.id);
        check(
          helpers.has(created.id) && !status.active,
          "The helper tab was activated. Refresh Selling.",
        );
        if (status.status === "complete" && status.url !== "about:blank") {
          check(
            helperPage(status.url, expected),
            "Marketplace navigation changed. Refresh Selling.",
          );
          const source = await browser.tabs.get(tab.id);
          check(
            Renew.selling(source.url) &&
              new URL(source.url).origin === expected.origin &&
              source.cookieStoreId === tab.cookieStoreId &&
              status.cookieStoreId === tab.cookieStoreId &&
              !status.incognito &&
              !source.incognito,
            "Cannot match the original browsing context.",
          );
          const result = await inject(created.id, expected, kind, actor, 6000);
          if (kind === "item") {
            const [last, seller] = await Promise.all([
              browser.tabs.get(created.id),
              browser.tabs.get(tab.id),
            ]);
            check(
              helpers.has(created.id) &&
                !last.active &&
                helperPage(last.url, expected) &&
                last.cookieStoreId === tab.cookieStoreId &&
                seller.cookieStoreId === tab.cookieStoreId &&
                Renew.selling(seller.url) &&
                new URL(seller.url).origin === expected.origin,
              "The item or Selling tab changed. Refresh Selling.",
            );
          }
          check(
            result != null,
            "Marketplace data is unavailable. Reload Selling.",
          );
          return result;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      throw new Error("Marketplace helper tab timed out.");
    } finally {
      // A user may have closed the helper or repurposed it while we waited.
      const last = await browser.tabs.get(created.id).catch(() => null);
      if (
        helpers.delete(created.id) &&
        last &&
        !last.active &&
        (last.url === "about:blank" || helperPage(last.url, expected))
      )
        await browser.tabs.remove(created.id).catch(() => undefined);
    }
  }

  async function read(tab, kind, actor, listing) {
    const base = new URL(tab.url);
    await permission(base.origin);
    if (kind === "identity") {
      const result = await inject(tab.id, base, kind, actor, 3000);
      check(result, "Cannot verify the current Facebook account.");
      return result;
    }
    check(id(actor), "Missing seller identity.");
    // If the create-page response omitted its marketplace, try the live
    // seller's page once before opening the create-page helper.
    if (["remove", "params", "market", "photos"].includes(kind)) {
      const local = await inject(
        tab.id,
        base,
        kind,
        actor,
        kind === "remove" ? 2500 : kind === "params" ? 750 : 0,
      );
      if (local) return local;
    }
    if (kind === "item") {
      check(id(listing), "Invalid item request.");
      return helper(
        tab,
        new URL("/marketplace/item/" + listing + "/", base),
        kind,
        actor,
      );
    }
    if (kind === "composer") check(id(listing), "Invalid edit request.");
    const path =
      kind === "composer"
        ? "/marketplace/edit/?listing_id=" + listing
        : kind === "remove"
          ? "/marketplace/you/selling/#renew-helper"
          : kind === "photos"
            ? "/marketplace/"
            : "/marketplace/create/item";
    return helper(tab, new URL(path, base), kind, actor);
  }

  function releaseVideo(owner) {
    if (owner && transfer === owner) {
      transfer = null;
      owner.controller.abort();
    }
  }

  // Limit transfers across sellers through the last upload request. Hand
  // chunks to immutable Blob parts as we go instead of retaining every
  // network buffer or converting the whole movie through an ArrayBuffer.
  async function video(tab, raw, port) {
    const url = Renew.media(raw);
    check(!transfer, "Another video transfer is in progress.");
    const controller = new AbortController();
    const owner = { tabId: tab.id, controller, port };
    transfer = owner;
    const timer = setTimeout(() => controller.abort(), 90000);
    try {
      return await downloadMedia(url, controller.signal);
    } catch (error) {
      releaseVideo(owner);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  const PHOTO_LIMIT = 20 * 1024 * 1024;
  const PHOTO_TOTAL = 128 * 1024 * 1024;
  const VIDEO_LIMIT = 128 * 1024 * 1024;
  const VIDEO_TYPES = ["video/mp4", "video/webm", "video/quicktime"];
  const PHOTO_TYPES = [
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/webp",
    "image/avif",
  ];

  // The owner aborts all active readers on failure, disconnect or timeout.
  async function downloadMedia(url, signal, photo = null) {
    await permission(new URL(url).origin);
    signal.throwIfAborted();
    const response = await fetch(url, {
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal,
      cache: "no-store",
    });
    check(
      photo || ![401, 403, 404].includes(response.status),
      "Facebook video source expired.",
      "VIDEO_SOURCE_EXPIRED",
    );
    const type = response.headers
      .get("content-type")
      ?.split(";")[0]
      .trim()
      .toLowerCase();
    const length = response.headers.get("content-length");
    const size = length === null ? null : Number(length);
    const limit = photo ? PHOTO_LIMIT : VIDEO_LIMIT;
    check(
      response.status === 200 &&
        !response.redirected &&
        (photo ? PHOTO_TYPES : VIDEO_TYPES).includes(type) &&
        (size === null ||
          (Number.isSafeInteger(size) &&
            size > 0 &&
            size <= limit &&
            (!photo || size <= photo.remaining))) &&
        response.body,
      photo
        ? "Unsupported or oversized backup photo."
        : "Unsupported or oversized video.",
    );
    const reader = response.body.getReader();
    const parts = [],
      chunks = [];
    let total = 0,
      flushed = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      signal.throwIfAborted();
      total += value.byteLength;
      if (photo) photo.remaining -= value.byteLength;
      check(
        total <= limit &&
          (!photo || photo.remaining >= 0) &&
          (size === null || total <= size),
        photo
          ? "Backup photos exceed the allowed size."
          : "Video exceeds the allowed size.",
      );
      chunks.push(value);
      if (total - flushed >= 1024 * 1024 || chunks.length >= 256) {
        parts.push(new Blob(chunks));
        chunks.length = 0;
        flushed = total;
      }
    }
    signal.throwIfAborted();
    check(
      total > 0 && (size === null || size === total),
      photo ? "Incomplete backup photo." : "Incomplete video.",
    );
    return new Blob([...parts, ...chunks], { type });
  }

  function cancelBackup(tabId) {
    for (const job of backupJobs.values()) {
      if (job.tabId === tabId) job.controller.abort();
    }
  }

  // Persist only the normalized creation fields. Source URLs, API parameters
  // and the seller's session never enter the database.
  const backupFields = new Set([
    "title",
    "description",
    "category_id",
    "item_price",
    "latitude",
    "longitude",
    "photo_ids",
    "video_ids",
    "xpost_target_ids",
    "hidden_from_friends_visibility",
    "sku",
    "serialized_verticals_data",
    "attribute_data_json",
    "product_hashtag_names",
    "surface",
    "is_preview",
    "is_personalization_required",
    "personalization_info",
    "draft_type",
    "quantity",
    "cost_per_additional_item",
    "comparable_price",
    "min_acceptable_checkout_offer_price",
    "suggested_hashtag_names",
    "variants",
    "delivery_types",
    "shipping_offered",
    "shipping_cost_option",
    "shipping_price",
    "shipping_label_price",
    "shipping_label_rate_code",
    "shipping_label_rate_type",
    "shipping_service_type",
    "shipping_package_weight",
    "shipping_options_data",
    "shipping_calculation_logic_version",
    "shipping_cost_range_lower_cost",
    "shipping_cost_range_upper_cost",
    "commerce_shipping_carrier",
    "commerce_shipping_carriers",
  ]);

  function checkBackup(
    { value, structuredDescription, photos, video },
    stored,
  ) {
    const keys = value?.photo_ids,
      videos = value?.video_ids;
    check(
      typeof structuredDescription === "boolean" &&
        typeof value?.title === "string" &&
        value.title.trim() &&
        typeof value.description === "string" &&
        Object.keys(value).every((key) => backupFields.has(key)) &&
        Array.isArray(keys) &&
        keys.length > 0 &&
        keys.length <= 50 &&
        new Set(keys).size === keys.length &&
        keys.every(id) &&
        Array.isArray(photos) &&
        photos.length === keys.length &&
        Array.isArray(videos) &&
        videos.length <= 1 &&
        videos.every(id),
      "Invalid listing backup fields or media IDs.",
    );
    const json = JSON.stringify(value, (_key, entry) => {
      if (entry !== null && typeof entry === "object") {
        check(
          Array.isArray(entry) ||
            Object.prototype.toString.call(entry) === "[object Object]",
          "Invalid listing backup data.",
        );
      }
      return entry;
    });
    check(
      json.length <= 1000000 &&
        !/\.fbcdn\.net\b|"(?:fb_dtsg|lsd|__user|__proto__|authorization|cookie|(?:access_)?token|(?:media_)?url|uri)"\s*:/i.test(
          json.replaceAll('\\"', '"'),
        ),
      "Invalid or oversized listing backup.",
    );
    check(
      !videos.length
        ? video === null
        : video instanceof Blob &&
            video.size > 0 &&
            video.size <= VIDEO_LIMIT &&
            VIDEO_TYPES.includes(video.type),
      "Missing or invalid backup video.",
    );
    let total = 0;
    for (const [i, key] of keys.entries()) {
      const photo = photos[i];
      if (!stored) {
        check(
          photo?.id === key && typeof photo.url === "string",
          "Backup photos do not match this listing.",
        );
        Renew.media(photo.url);
      } else {
        check(
          photo instanceof Blob &&
            photo.size > 0 &&
            photo.size <= PHOTO_LIMIT &&
            PHOTO_TYPES.includes(photo.type),
          "Stored backup photo is invalid.",
        );
        total += photo.size;
      }
    }
    check(total <= PHOTO_TOTAL, "Backup photos exceed the allowed size.");
    return json;
  }

  async function downloadPhotos(photos, signal) {
    const budget = { remaining: PHOTO_TOTAL };
    const blobs = new Array(photos.length);
    let next = 0;
    async function worker() {
      while (next < photos.length) {
        const index = next++;
        const blob = await downloadMedia(
          Renew.media(photos[index].url),
          signal,
          budget,
        );
        // A successful CDN response can still contain invalid image data.
        // Decode a thumbnail solely for validation. Keep the original bytes.
        const bitmap = await createImageBitmap(blob, {
          resizeWidth: 1,
          resizeHeight: 1,
        }).catch(() => null);
        check(bitmap, "A backup photo could not be decoded.");
        bitmap.close();
        signal.throwIfAborted();
        blobs[index] = blob;
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(3, photos.length) }, worker),
    );
    return blobs;
  }

  // Most unchanged images can be verified without decoding. Compare chunks
  // so large photos never need two additional full-size byte buffers.
  async function identicalBytes(a, b, signal) {
    if (a.size !== b.size) return false;
    const chunk = 256 * 1024;
    for (let start = 0; start < a.size; start += chunk) {
      signal.throwIfAborted();
      const [left, right] = await Promise.all(
        [a, b].map(
          async (blob) =>
            new Uint8Array(
              await blob.slice(start, start + chunk).arrayBuffer(),
            ),
        ),
      );
      if (
        left.length !== right.length ||
        left.length !== Math.min(chunk, a.size - start)
      )
        return false;
      for (let i = 0; i < left.length; i++)
        if (left[i] !== right[i]) return false;
    }
    return true;
  }

  const PHOTO_GRID = 128;
  async function samplePhoto(blob) {
    // Specify just the width so the decoder preserves the aspect ratio.
    // Scale both images to the same grid only after recording that ratio.
    let image;
    try {
      image = await createImageBitmap(blob, {
        // Two source columns per sample keep downscaling from skipping
        // thin details in textured photos.
        resizeWidth: PHOTO_GRID * 2,
        resizeQuality: "high",
      });
      if (!image.width || !image.height) return null;
      const canvas = new OffscreenCanvas(PHOTO_GRID, PHOTO_GRID);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(image, 0, 0, PHOTO_GRID, PHOTO_GRID);
      return {
        ratio: image.width / image.height,
        pixels: ctx.getImageData(0, 0, PHOTO_GRID, PHOTO_GRID).data,
      };
    } catch {
      return null;
    } finally {
      image?.close();
    }
  }

  function compareSamples(left, right) {
    if (!left || !right) return "PHOTO_DECODE";
    if (
      Math.abs(left.ratio - right.ratio) >
      Math.min(left.ratio, right.ratio) * 0.01
    )
      return "PHOTO_ASPECT";
    // Require agreement across the entire image and each 8x8 patch. A
    // similar background must not conceal a missing object or a large edit.
    const a = left.pixels,
      b = right.pixels;
    const count = PHOTO_GRID * PHOTO_GRID;
    let total = 0,
      squared = 0,
      outliers = 0;
    for (let y = 0; y < PHOTO_GRID; y += 8) {
      for (let x = 0; x < PHOTO_GRID; x += 8) {
        let patch = 0;
        for (let row = y; row < y + 8; row++) {
          const start = 4 * (row * PHOTO_GRID + x);
          for (let i = start; i < start + 32; i += 4) {
            const diff = Math.max(
              Math.abs(a[i] - b[i]),
              Math.abs(a[i + 1] - b[i + 1]),
              Math.abs(a[i + 2] - b[i + 2]),
              Math.abs(a[i + 3] - b[i + 3]),
            );
            patch += diff;
            squared += diff * diff;
            if (diff > 32) outliers++;
          }
        }
        if (patch > 16 * 64) return "PHOTO_DIFFERENT";
        total += patch;
      }
    }
    return total <= 4.5 * count &&
      squared <= 64 * count &&
      outliers <= 0.005 * count
      ? "PIXELS"
      : "PHOTO_DIFFERENT";
  }

  // Compare in original order, with one bounded CDN download per replacement
  // photo. A mismatch ends the comparison before fetching the next image.
  async function comparePhotos(saved, photos, signal) {
    if (!saved) return { match: false, reason: "BACKUP_MISSING" };
    if (!Array.isArray(photos) || photos.length !== saved.photos.length)
      return { match: false, reason: "PHOTO_COUNT" };
    const urls = new Set(),
      ids = new Set();
    try {
      for (const photo of photos) {
        if (!id(photo?.id) || typeof photo.url !== "string")
          return { match: false, reason: "PHOTO_SOURCE" };
        ids.add(photo.id);
        urls.add(Renew.media(photo.url).split("#")[0]);
      }
    } catch {
      return { match: false, reason: "PHOTO_SOURCE" };
    }
    if (urls.size !== photos.length || ids.size !== photos.length)
      return { match: false, reason: "PHOTO_SOURCE" };
    let reason = "EXACT",
      index = 0;
    const budget = { remaining: PHOTO_TOTAL };
    for (const url of urls) {
      const original = saved.photos[index++];
      const replacement = await downloadMedia(url, signal, budget);
      if (await identicalBytes(original, replacement, signal)) continue;
      signal.throwIfAborted();
      const before = await samplePhoto(original);
      signal.throwIfAborted();
      const after = await samplePhoto(replacement);
      reason = compareSamples(before, after);
      if (reason !== "PIXELS") return { match: false, reason };
    }
    return { match: true, reason };
  }

  function openBackupDatabase(signal) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const request = indexedDB.open("renew-recovery", 1);
      const cancel = () =>
        reject(new Error("Listing backup storage is unavailable."));
      signal.addEventListener("abort", cancel, { once: true });
      request.onerror = request.onblocked = cancel;
      request.onupgradeneeded = () =>
        request.result.createObjectStore("listings");
      request.onsuccess = () => {
        signal.removeEventListener("abort", cancel);
        if (signal.aborted) request.result.close();
        else resolve(request.result);
      };
    });
  }

  // Read the structured clone back inside the write transaction. Abort on
  // any mismatch and acknowledge only after the strict transaction commits.
  async function backupTransaction(msg, payload, signal) {
    const database = await openBackupDatabase(signal);
    try {
      signal.throwIfAborted();
      return await new Promise((resolve, reject) => {
        const { kind, actor, listing } = msg;
        const reading = kind === "backupRead" || kind === "comparePhotos";
        const tx = database.transaction(
          "listings",
          reading ? "readonly" : "readwrite",
          { durability: "strict" },
        );
        const abort = () => {
          try {
            tx.abort();
          } catch {
            /* Already finished. */
          }
        };
        signal.addEventListener("abort", abort, { once: true });
        let result = reading ? null : true;
        let failure;
        tx.onabort = () => {
          signal.removeEventListener("abort", abort);
          reject(failure ?? tx.error);
        };
        tx.oncomplete = () => {
          signal.removeEventListener("abort", abort);
          resolve(result);
        };
        const store = tx.objectStore("listings");
        if (payload) store.put({ listing, payload }, actor);
        const request = store.get(actor);
        request.onsuccess = () => {
          try {
            const record = request.result;
            if (kind === "backupClear") {
              if (record?.listing === listing) store.delete(actor);
              return;
            }
            if (!payload && record?.listing !== listing) return;
            check(
              record?.listing === listing,
              "Could not verify the saved listing.",
            );
            const saved = record.payload;
            checkBackup(saved, true);
            if (payload) {
              const equalBlob = (a, b) =>
                a?.size === b?.size && a?.type === b?.type;
              check(
                Renew.similar(payload.value, saved.value) &&
                  payload.structuredDescription ===
                    saved.structuredDescription &&
                  equalBlob(payload.video, saved.video) &&
                  payload.photos.every((photo, i) =>
                    equalBlob(photo, saved.photos[i]),
                  ),
                "Could not verify the saved listing.",
              );
            } else result = saved;
          } catch (error) {
            failure = error;
            abort();
          }
        };
      });
    } finally {
      database.close();
    }
  }

  async function backup(tab, port, msg) {
    const { kind, actor } = msg;
    check(!backupJobs.has(actor), "A backup operation is in progress.");
    const controller = new AbortController();
    const { signal } = controller;
    backupJobs.set(actor, { tabId: tab.id, port, controller });
    const timer = setTimeout(() => controller.abort(), 120000);
    const current = async () => {
      signal.throwIfAborted();
      await read(tab, "identity", actor);
      if (kind === "backupSave") {
        const key = "renew.pending." + actor;
        check(
          !(await browser.storage.local.get(key))[key],
          "Review the previous relist before saving another backup.",
        );
      }
      signal.throwIfAborted();
      check(
        locks.get(actor) === port,
        "Backup requires the active seller lock.",
      );
    };
    try {
      await current();
      let payload = null;
      if (kind === "backupSave") {
        const value = JSON.parse(checkBackup(msg, false));
        const photos = await downloadPhotos(msg.photos, signal);
        const { structuredDescription, video } = msg;
        payload = { value, structuredDescription, photos, video };
        await current();
      }
      const result = await backupTransaction(msg, payload, signal);
      signal.throwIfAborted();
      if (kind === "comparePhotos") {
        const comparison = await comparePhotos(result, msg.photos, signal);
        await current();
        return comparison;
      }
      if (kind === "backupRead" && result) await current();
      return result;
    } catch (error) {
      if (error instanceof Renew.ValidationError) throw error;
      throw new Error(
        error?.name === "QuotaExceededError"
          ? "Not enough space for the listing backup."
          : "Listing backup failed. Check media access and available storage.",
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
      controller.abort();
      backupJobs.delete(actor);
    }
  }

  async function route(msg, sender) {
    const tab = senderTab(sender);
    const { kind, actor, listing } = msg;
    if (kind === "badge") {
      check(
        Number.isSafeInteger(msg.count) && msg.count >= 0,
        "Invalid count.",
      );
      await clearWarning(tab.id);
      if (msg.count) badged.add(tab.id);
      else badged.delete(tab.id);
      await browser.action.setBadgeText({
        tabId: tab.id,
        text: msg.count ? String(msg.count) : "",
      });
      return true;
    }
    if (
      ["backupSave", "backupRead", "backupClear", "comparePhotos"].includes(
        kind,
      )
    ) {
      const port = locks.get(actor);
      check(
        port &&
          port.sender.tab.id === tab.id &&
          port.sender.documentId === sender.documentId &&
          id(listing),
        "Backup requires a valid listing and the active seller lock.",
      );
      return backup(tab, port, msg);
    }
    if (kind === "video" || kind === "videoDone") {
      const port = locks.get(actor);
      check(
        port &&
          port.sender.tab.id === tab.id &&
          port.sender.documentId === sender.documentId,
        "Video requires the active seller lock.",
      );
      if (kind === "video") return video(tab, msg.url, port);
      if (transfer?.port === port) releaseVideo(transfer);
      return true;
    }
    check(
      [
        "identity",
        "item",
        "create",
        "remove",
        "composer",
        "market",
        "photos",
        "params",
        "videoConfig",
      ].includes(kind),
      "Unsupported page read.",
    );
    const key = JSON.stringify([
      tab.id,
      sender.documentId,
      tab.url,
      kind,
      actor,
      listing,
    ]);
    if (!live.has(key))
      live.set(
        key,
        read(tab, kind, actor, listing).finally(() => live.delete(key)),
      );
    return live.get(key);
  }
  browser.runtime.onMessage.addListener((msg, sender) =>
    route(msg, sender)
      .then((value) => ({ value }))
      .catch((error) => ({
        code: ["ITEM_NOT_READY", "VIDEO_SOURCE_EXPIRED"].includes(error?.code)
          ? error.code
          : undefined,
        error: /permission|access to Facebook/i.test(error.message)
          ? "Check Facebook and CDN site access in Firefox Add-ons."
          : /^([A-Z][A-Za-z0-9 .,–-]{2,140})$/.test(error.message)
            ? error.message
            : "Marketplace read failed. Refresh Selling.",
      })),
  );
  browser.runtime.onConnect.addListener((port) => {
    try {
      senderTab(port.sender);
    } catch {
      port.disconnect();
      return;
    }
    const actor = port.name.split("/")[1];
    if (!id(actor) || port.name !== "renew/" + actor || locks.has(actor)) {
      port.disconnect();
      return;
    }
    locks.set(actor, port);
    port.onDisconnect.addListener(() => {
      if (locks.get(actor) === port) locks.delete(actor);
      const job = backupJobs.get(actor);
      if (job?.port === port) job.controller.abort();
      if (transfer?.port === port) releaseVideo(transfer);
    });
    port.postMessage("locked");
  });
  // An activated helper belongs to the user even after they switch away.
  browser.tabs.onActivated.addListener(({ tabId }) => helpers.delete(tabId));
  browser.tabs.onRemoved.addListener((tabId) => {
    badged.delete(tabId);
    startupWarnings.delete(tabId);
    helpers.delete(tabId);
    if (transfer?.tabId === tabId) releaseVideo(transfer);
    cancelBackup(tabId);
  });
  browser.action.onClicked.addListener(async (tab) => {
    if (tab.incognito || !tab.cookieStoreId) return;
    const tabs = await browser.tabs.query({ windowId: tab.windowId });
    const open =
      tabs.find((t) => t.id === tab.id && sellingTab(t.id, t)) ??
      tabs.find(
        (t) => sellingTab(t.id, t) && t.cookieStoreId === tab.cookieStoreId,
      );
    if (open) {
      const active = await browser.tabs.update(open.id, { active: true });
      await startSelling(open.id, active);
    } else
      await openInContainer(
        tab,
        "https://www.facebook.com/marketplace/you/selling/",
        true,
      );
  });
})();
