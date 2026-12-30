// In-memory Marketplace and WebExtension APIs. Never use a real browser profile.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const assets = new Map();
function read(name) {
  if (!assets.has(name))
    assets.set(name, readFileSync(new URL("../" + name, import.meta.url)));
  return assets.get(name);
}
const manifest = JSON.parse(read("manifest.json"));
const origin = "https://www.facebook.com";
const selling = "/marketplace/you/selling/";

// This function executes in the disposable Firefox page.
function installBrowser(version, settings) {
  const state = (window.fixture = {
    seller: "99",
    token: "fixture-session",
    allowed: settings.allowed,
    clicks: 0,
    badge: "",
    helpers: [],
  });
  const tab = {
    id: 1,
    windowId: 1,
    url: location.href,
    status: "complete",
    cookieStoreId: "firefox-default",
    incognito: false,
  };
  // The transfer uses the real message, lock, download and upload paths. Only
  // these transport responses are in memory so CORS cannot reach a live host.
  const originalFetch = window.fetch.bind(window);
  state.photoFetches = 0;
  state.photoUploads = 0;
  state.photoSources = [];
  state.uploadedPhotoIds = [];
  state.chunks = [];
  state.videoFetches = 0;
  state.videoUploads = 0;
  state.videoConfigReads = 0;
  let videoOffset = 0;
  // A decodable 1x1 PNG. A URL string or a JSON-serialized Blob cannot
  // satisfy the retry upload check after a transfer through IndexedDB.
  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    ),
    (char) => char.charCodeAt(0),
  );
  // Map different Marketplace IDs to the same pixels. Re-encode selected
  // IDs as JPEG so a visual match cannot rely on the file bytes or size.
  const jpegIds = new Set((settings.photoJPEGIds ?? []).map(String));
  const images = new Map();
  async function photoBytes(id) {
    const pattern = settings.photoPatterns?.[id];
    if (!pattern) return png;
    const type = jpegIds.has(id) ? "image/jpeg" : "image/png";
    const key = type + pattern;
    if (!images.has(key)) {
      const canvas = new OffscreenCanvas(64, 64);
      const context = canvas.getContext("2d");
      context.fillStyle = "#123456";
      context.fillRect(0, 0, 64, 64);
      context.fillStyle = "#f8ce47";
      if (pattern === 1) context.fillRect(0, 0, 32, 64);
      else if (pattern === 2) context.fillRect(0, 0, 64, 32);
      else if (pattern === 3) context.fillRect(32, 0, 32, 64);
      else throw Error("Unknown fixture photo pattern");
      images.set(key, canvas.convertToBlob({ type, quality: 0.9 }));
    }
    const blob = await images.get(key);
    if (blob.type !== type) throw Error("Unsupported fixture image encoder");
    return new Uint8Array(await blob.arrayBuffer());
  }
  async function savedPhotoMatches(file) {
    if (!(file instanceof Blob)) return false;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const same = (expected) =>
      bytes.length === expected.length &&
      bytes.every((value, i) => value === expected[i]);
    if (same(png)) return true;
    for (const id of Object.keys(settings.photoPatterns ?? {}))
      if (same(await photoBytes(id))) return true;
    return false;
  }
  const fail = (setting, attempt) => setting === true || setting === attempt;
  window.fetch = async (input, init) => {
    const url = String(input);
    const { origin, pathname } = new URL(url, location.href);
    if (origin === "https://scontent.fbcdn.net") {
      if (init?.credentials !== "omit") throw Error("Unexpected credentials");
      state.photoSources.push(url);
      state.photoFetches++;
      if (fail(settings.photoFailure, state.photoFetches))
        return new Response("", { status: 503 });
      const id = pathname.match(/^\/photos\/(\d+)\.png$/)?.[1];
      const bytes = await photoBytes(id);
      return new Response(bytes, {
        headers: {
          "Content-Type":
            bytes === png || !jpegIds.has(id) ? "image/png" : "image/jpeg",
          "Content-Length": String(bytes.length),
        },
      });
    }
    if (
      origin === "https://upload.facebook.com" &&
      pathname === "/ajax/react_composer/attachments/photo/upload"
    ) {
      const form = init?.body;
      if (init?.method !== "POST" || !(form instanceof FormData))
        throw Error("Expected a photo form POST");
      const attempt = ++state.photoUploads;
      const file = form.get("farr");
      if (!(await savedPhotoMatches(file)))
        throw Error("Expected the backed-up photo bytes");
      if (fail(settings.photoUploadFailure, attempt))
        return new Response("", { status: 503 });
      const photoID = String(910000 + attempt);
      state.uploadedPhotoIds.push(photoID);
      return new Response(
        "for (;;);" + JSON.stringify({ payload: { photoID } }),
        {
          headers: { "Content-Type": "application/json" },
        },
      );
    }
    if (url === "https://video.fbcdn.net/clip.mp4") {
      if (init.credentials !== "omit") throw Error("Unexpected credentials");
      state.videoFetches++;
      if (settings.expireVideo && state.videoFetches === 1)
        return new Response("", { status: 403 });
      return new Response("abcdef", {
        headers: { "Content-Type": "video/mp4" },
      });
    }
    if (url === "https://upload.facebook.com/start") {
      videoOffset = 0;
      const video_id = String(888 + state.videoUploads++);
      return Response.json({
        payload: { video_id, start_offset: 0, end_offset: 3 },
      });
    }
    if (url === "https://upload.facebook.com/receive") {
      const chunk = await init.body.get("video_file_chunk").text();
      state.chunks.push(chunk);
      videoOffset += chunk.length;
      if (settings.interrupt === "lock") state.port.disconnect();
      if (settings.interrupt === "seller") state.seller = "14";
      if (settings.interrupt === "route") {
        history.pushState({}, "", "/marketplace/");
        dispatchEvent(new PopStateEvent("popstate"));
      }
      return Response.json({
        payload: { start_offset: videoOffset, end_offset: 6 },
      });
    }
    return originalFetch(input, init);
  };
  const sender = { id: "test", frameId: 0, tab, url: tab.url };
  let receive, connect;
  let nextTabId = 2;
  const unused = { addListener() {} };
  const local = {
    async set(data) {
      for (const [key, value] of Object.entries(data))
        localStorage.setItem(key, JSON.stringify(value));
    },
    async get(key) {
      return { [key]: JSON.parse(localStorage.getItem(key)) };
    },
    async remove(keys) {
      for (const key of [keys].flat()) localStorage.removeItem(key);
    },
  };
  window.require = (name) => {
    if (name === "CurrentUserInitialData") return { USER_ID: state.seller };
    if (name === "getAsyncParams")
      return () => ({ lsd: "fixture", __user: state.seller });
    if (name === "DTSGInitialData") return { token: state.token };
    if (
      name ===
      "useCometMarketplaceForSaleItemDeleteMutation_facebookRelayOperation"
    )
      return "333333333";
    throw new Error("Unexpected module");
  };
  window.chrome = window.browser = {
    runtime: {
      id: sender.id,
      getURL: (name) => location.origin + "/" + name,
      getManifest: () => ({ version }),
      onInstalled: unused,
      onMessage: {
        addListener(fn) {
          receive = fn;
        },
      },
      sendMessage: (message) => receive(structuredClone(message), sender),
      onConnect: {
        addListener(fn) {
          connect = fn;
        },
      },
      connect({ name }) {
        const disconnect = [];
        let onMessage;
        const port = {
          name,
          sender,
          onDisconnect: {
            addListener(fn) {
              disconnect.push(fn);
            },
          },
          onMessage: {
            addListener(fn) {
              onMessage = fn;
            },
          },
          postMessage(message) {
            queueMicrotask(() => onMessage(message));
          },
          disconnect() {
            state.disconnected = true;
            for (const fn of disconnect.splice(0)) fn();
          },
        };
        state.port = port;
        queueMicrotask(() => connect(port));
        return port;
      },
    },
    action: {
      onClicked: unused,
      async setBadgeText({ text }) {
        state.badge = text;
      },
    },
    storage: { local },
    permissions: { contains: async () => state.allowed },
    tabs: {
      onActivated: unused,
      onRemoved: unused,
      onUpdated: unused,
      get: async (id) =>
        id === tab.id ? tab : state.helpers.find((t) => t.id === id),
      async create({ url, active, cookieStoreId }) {
        if (cookieStoreId !== tab.cookieStoreId) throw Error("Wrong container");
        if (
          active ||
          (url !== location.origin + "/marketplace/create/item" &&
            url !== location.origin + "/marketplace/" &&
            !(
              settings.renderItems &&
              /^\/marketplace\/item\/[1-9]\d*\/$/.test(new URL(url).pathname)
            ))
        )
          throw Error("Unexpected helper");
        const helper = { ...tab, id: nextTabId++, url, active };
        state.helpers.push(helper);
        return helper;
      },
      async remove(id) {
        state.helpers = state.helpers.filter((t) => t.id !== id);
      },
    },
    scripting: {
      async executeScript({ target, func, args }) {
        // Run the actual page reader on Selling. The helper tab is synthetic.
        if (target.tabId === tab.id) return [{ result: await func(...args) }];
        if (settings.renderItems && func.name === "readItemPage") {
          const helper = await window.browser.tabs.get(target.tabId);
          return [
            { result: await window.renderItem(helper.url, args, state.seller) },
          ];
        }
        if (args[0] === "videoConfig" && settings.liveVideoConfig) {
          const helper = await window.browser.tabs.get(target.tabId);
          if (helper.url !== location.origin + "/marketplace/create/item")
            throw Error("Unexpected video composer");
          state.videoConfigReads++;
          return [
            { result: { user: state.seller, value: settings.liveVideoConfig } },
          ];
        }
        if (args[0] === "photos") {
          const helper = await window.browser.tabs.get(target.tabId);
          if (
            helper.url !== location.origin + "/marketplace/" ||
            args[1] !== "MarketplacePDPC2CMediaViewerWithImagesQuery"
          )
            throw Error("Unexpected media viewer operation");
          return [{ result: { user: state.seller, value: "555555555" } }];
        }
        if (args[0] !== "create") throw Error("Unexpected helper request");
        return [{ result: { user: state.seller, value: "222222222" } }];
      },
    },
  };
}

export function listing(id, title, days) {
  return {
    id,
    marketplace_listing_seller: { id: "99" },
    marketplace_listing_title: title,
    listing_price: { amount: "95.00", currency: "USD" },
    marketplace_listing_category_id: "120",
    redacted_description: "Good condition",
    hidden_from_friends: true,
    is_sold: false,
    is_pending: false,
    is_draft: false,
    listing_photos: [{ id: "45" }, { id: "46" }],
    pre_recorded_videos: [],
    location: { latitude: 12, longitude: 21 },
    creation_time: Math.floor(Date.now() / 1000) - (days + 0.25) * 86400,
    delivery_types: ["IN_PERSON"],
  };
}
// Attach URLs only to ID-only photo records, after fixture projections.
// Preserve missing lists, malformed images and explicit custom URLs.
function photoUrls(key, value) {
  if (key !== "listing_photos" || !Array.isArray(value)) return value;
  return value.map((photo) =>
    photo?.id && !("image" in photo || "uri" in photo || "url" in photo)
      ? {
          ...photo,
          image: {
            uri: `https://scontent.fbcdn.net/photos/${encodeURIComponent(photo.id)}.png`,
          },
        }
      : photo,
  );
}
function jsonPage(data, viewerOnly = false) {
  return (
    '<script type="application/json">' +
    JSON.stringify(data, viewerOnly ? undefined : photoUrls).replaceAll(
      "<",
      "\\u003c",
    ) +
    "</script>"
  );
}

// A replacement is derived solely from submitted fields and server-assigned
// identifiers. Copying the old row would hide missing fields during verification.
function createdRow(input, id, actor) {
  const attributes = JSON.parse(input.attribute_data_json ?? "{}");
  const attribute_data = [
    ...Object.entries(attributes)
      .filter(
        ([key]) =>
          !["vt_attributes_free_form", "vt_attributes_normalized"].includes(
            key,
          ),
      )
      .map(([attribute_name, value]) => ({ attribute_name, value })),
    ...Object.entries(attributes.vt_attributes_normalized ?? {}).map(
      ([attribute_id, attribute_value_id]) => ({
        attribute_type: "DYNAMIC",
        attribute_id,
        attribute_value_id,
      }),
    ),
  ];
  return {
    attribute_data,
    id,
    marketplace_listing_seller: { id: actor },
    marketplace_listing_title: input.title,
    // Store the text so individual item/editor fixtures can independently
    // provide a structured or plain projection without nesting {text} twice.
    redacted_description: input.description?.text ?? input.description,
    marketplace_listing_category_id: input.category_id,
    listing_price: {
      amount: input.item_price.price,
      currency: input.item_price.currency,
    },
    location: { latitude: input.latitude, longitude: input.longitude },
    listing_photos: input.photo_ids.map((id) => ({ id })),
    pre_recorded_videos: input.video_ids.map((id) => ({ id })),
    hidden_from_friends_visibility: input.hidden_from_friends_visibility,
    marketplace_hashtags: {
      nodes: input.product_hashtag_names.map((tag_name) => ({ tag_name })),
    },
    xpost_target_ids: input.xpost_target_ids,
    delivery_types: input.delivery_types,
    shipping_offered: input.shipping_offered,
    shipping_price: input.shipping_price,
    shipping_cost_option: input.shipping_cost_option,
    shipping_label_price: input.shipping_label_price,
    shipping_label_rate_code: input.shipping_label_rate_code,
    shipping_label_rate_type: input.shipping_label_rate_type,
    shipping_service_type: input.shipping_service_type,
    shipping_package_weight: input.shipping_package_weight,
    shipping_options_data: input.shipping_options_data,
    shipping_calculation_logic_version:
      input.shipping_calculation_logic_version,
    shipping_cost_range_lower_cost: input.shipping_cost_range_lower_cost,
    shipping_cost_range_upper_cost: input.shipping_cost_range_upper_cost,
    commerce_shipping_carrier: input.commerce_shipping_carrier,
    commerce_shipping_carriers: input.commerce_shipping_carriers,
    sku: input.sku,
    is_sold: false,
    is_pending: false,
    is_draft: false,
    creation_time: Math.floor(Date.now() / 1000),
  };
}
const code = (names) => names.map((name) => read(name).toString()).join("\n");
const groups = [manifest.background.scripts, manifest.content_scripts[0].js]
  .map((names) => "(() => {\n" + code(names) + "\n})();")
  .join("\n");
export async function marketplace(t, browser, options = {}) {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const errors = [];
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, [], "Unexpected page error or request");
  });
  const items = new Map(
    (options.items ?? [listing("12", "Bicycle", 30)]).map((item) => [
      item.id,
      item,
    ]),
  );
  const writes = [],
    reads = [],
    creates = [];
  let nextId = 100;
  let delayedReplacement = false;
  // Keep only a test-side label. A removed record must no longer be
  // visible in item, editor or Selling responses.
  let removedRow;
  const site = {
    page,
    items,
    reads,
    writes,
    creates,
    inventoryPages: 0,
    composerReads: 0,
    viewerReads: [],
    rendered: [],
  };
  if (options.renderItem) {
    // Run the same reader in a separate Firefox document at the item URL.
    await page.exposeFunction("renderItem", async (url, args, seller) => {
      const helper = await context.newPage();
      try {
        await helper.goto(url);
        await helper.addScriptTag({ content: code(["renew.js"]) });
        return await helper.evaluate(
          ([args, seller]) => {
            window.require = () => ({ USER_ID: seller });
            return window.Renew.readItemPage(...args);
          },
          [args, seller],
        );
      } finally {
        await helper.close();
      }
    });
  }
  // Keep each manifest script group in its own scope, in manifest order.
  await page.addInitScript({
    content: [
      "(" +
        installBrowser.toString() +
        ")(" +
        JSON.stringify(manifest.version) +
        "," +
        JSON.stringify({
          allowed: options.allowed ?? true,
          renderItems: !!options.renderItem,
          interrupt: options.interrupt,
          expireVideo: options.expireVideo,
          liveVideoConfig: options.liveVideoConfig,
          photoFailure: options.photoFailure,
          photoUploadFailure: options.photoUploadFailure,
          photoPatterns: options.photoPatterns,
          photoJPEGIds: options.photoJPEGIds,
        }) +
        ");",
      groups,
    ].join("\n"),
  });

  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const html = (body) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body });
    const reply = (data) =>
      options.multipart
        ? route.fulfill({
            contentType: "application/json",
            body:
              JSON.stringify({ data: {} }) + "\n" + JSON.stringify({ data }),
          })
        : route.fulfill({ json: { data } });
    try {
      if (req.resourceType() === "image" && url.hostname.endsWith(".fbcdn.net"))
        return route.fulfill({
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160"><rect width="160" height="160" fill="#668899"/></svg>',
        });
      assert.equal(url.origin, origin);
      if (path === selling)
        return html(
          '<!doctype html><html class="__fb-dark-mode"><head></head><body>' +
            '<button id="outside" onclick="fixture.clicks++">Open a listing</button>' +
            '<main role="main">' +
            (options.cards ??
              '<div role="row"><a href="/marketplace/item/12/"><img width="120" height="100" alt="item"></a></div>') +
            "</main></body></html>",
        );
      if (path === "/assets/overlay.css" || path === "/assets/brand-glyph.png")
        return route.fulfill({
          body: read(path.slice(1)),
          contentType: path.endsWith(".css") ? "text/css" : "image/png",
        });
      if (path === "/favicon.ico") return route.fulfill({ status: 204 });
      if (path === "/marketplace/create/item")
        return html(
          jsonPage({
            current_marketplace: { id: "111" },
            marketplace_composer_video_uploader_config: options.videoConfig ?? {
              source: "MARKETPLACE",
              start_uri: "https://upload.facebook.com/start",
              receive_uri: "https://upload.facebook.com/receive",
            },
          }),
        );
      if (path.startsWith("/marketplace/item/")) {
        const id = path.split("/")[3];
        const record = {
          __typename: "MarketplaceForSaleItemProductDetailsPage",
          target: items.get(id),
        };
        if (req.isNavigationRequest()) {
          site.rendered.push(id);
          return html(jsonPage(options.renderItem(record), options.viewerOnly));
        }
        reads.push(id);
        assert.match(req.headers().accept, /text\/html/);
        return html(
          jsonPage(
            options.itemPage
              ? options.itemPage(record)
              : { marketplace_product_details_page: record },
            options.viewerOnly,
          ),
        );
      }
      if (path === "/marketplace/edit/")
        return html(
          jsonPage({
            CometMarketplaceComposerRootComponentQuery_facebookRelayOperation:
              "444444444",
          }),
        );
      assert.equal(path, "/api/graphql/");
      assert.equal(req.method(), "POST");
      const form = new URLSearchParams(req.postData());
      const vars = JSON.parse(form.get("variables"));
      assert.equal(form.get("av"), "99");
      assert.equal(
        form.get("fb_dtsg"),
        options.rotatedToken
          ? await page.evaluate(() => window.fixture.token)
          : "fixture-session",
      );
      const op = form.get("fb_api_req_friendly_name");
      switch (op) {
        case "MarketplaceYouSellingFastActiveSectionPaginationQuery": {
          site.inventoryPages++;
          await options.beforeInventory?.(site, vars.cursor);
          if (options.brokenPage && vars.cursor)
            return route.fulfill({ status: 500, body: "incomplete" });
          // The Selling query returns summaries, independently of item/edit data.
          const rows = [...items.values()].map((item) => {
            const row = { ...item };
            if (options.omitTitle) delete row.marketplace_listing_title;
            if (options.omitInventorySeller)
              delete row.marketplace_listing_seller;
            return options.inventoryRow ? options.inventoryRow(row) : row;
          });
          const start = Number(vars.cursor ?? 0);
          const end = start + 1;
          return reply({
            marketplace_listing_sets: {
              edges: rows
                .slice(start, end)
                .map((first_listing) => ({ node: { first_listing } })),
              page_info: {
                has_next_page: end < rows.length,
                end_cursor: String(end),
              },
            },
          });
        }
        case "CometMarketplaceComposerRootComponentQuery": {
          assert.equal(form.get("doc_id"), "444444444");
          site.composerReads++;
          if (!items.has(vars.listingId))
            return reply(
              options.deletedEditor
                ? options.deletedEditor(vars.listingId)
                : { listing: null },
            );
          if (
            options.delayReplacement &&
            Number(vars.listingId) >= 100 &&
            !delayedReplacement
          ) {
            delayedReplacement = true;
            return reply({ listing: null });
          }
          const listing = options.editor
            ? options.editor(items.get(vars.listingId))
            : { ...items.get(vars.listingId), ...options.edit };
          return reply({
            listing:
              !options.viewerOnly && Array.isArray(listing?.listing_photos)
                ? {
                    ...listing,
                    listing_photos: photoUrls(
                      "listing_photos",
                      listing.listing_photos,
                    ),
                  }
                : listing,
          });
        }
        case "MediaViewerResponse": {
          assert.equal(form.get("doc_id"), "555555555");
          const id = vars.targetId;
          assert.deepEqual(vars, { targetId: id });
          site.viewerReads.push(id);
          const row = items.get(id);
          if (!row)
            return reply({
              viewer: {
                marketplace_product_details_page: options.deletedViewer
                  ? options.deletedViewer(id)
                  : { target: null },
              },
            });
          const target = {
            id,
            listing_photos: photoUrls("listing_photos", row.listing_photos),
          };
          return reply({
            viewer: {
              marketplace_product_details_page: {
                target: options.viewer ? options.viewer(target) : target,
              },
            },
          });
        }
        case "useCometMarketplaceListingCreateMutation": {
          assert.equal(form.get("doc_id"), "222222222");
          const input = vars.input.data.common;
          creates.push(input);
          assert.ok(removedRow, "Creation requires one prior removal");
          assert.equal(input.title, removedRow.marketplace_listing_title);
          writes.push("create " + removedRow.id);
          if (options.beforeCreate) await options.beforeCreate(vars.input, req);
          if (options.createStatus)
            return route.fulfill({
              status: options.createStatus,
              body: "failed",
            });
          // Keep the removed label on rejection for a manual retry only.
          removedRow = undefined;
          const id = String(nextId++);
          items.set(id, {
            ...createdRow(input, id, vars.input.actor_id),
            ...options.replacement,
          });
          return reply({ marketplace_listing_create: { listing: { id } } });
        }
        case "useCometMarketplaceForSaleItemDeleteMutation": {
          assert.equal(form.get("doc_id"), "333333333");
          const id = vars.input.for_sale_item_id;
          assert.equal(
            req.headers().referer,
            origin + "/marketplace/you/selling",
          );
          assert.deepEqual(vars.input, {
            client_mutation_id: "-1",
            actor_id: "99",
            batch_delete_variants: false,
            for_sale_item_id: id,
            referral_surface: "MARKETPLACE_INSIGHTS",
            surface: "MARKETPLACE_PAGE_SELLING",
          });
          writes.push("delete " + id);
          if (options.unconfirmedDelete)
            return reply({ marketplace_listing_delete: { success: false } });
          if (!options.keepOriginal) {
            assert.ok(
              items.has(id),
              "Only an existing original can be removed",
            );
            const { marketplace_listing_title } = items.get(id);
            removedRow = { id, marketplace_listing_title };
            items.delete(id);
          }
          if (options.deleteResponse)
            return reply(options.deleteResponse(site, id));
          return reply({
            marketplace_listing_delete: options.ackDelete
              ? { success: true }
              : { deleted_listing_id: id },
          });
        }
        default:
          throw Error("Unexpected operation " + op);
      }
    } catch (error) {
      errors.push(error.message);
      await route.abort();
    }
  });
  await page.goto(origin + selling);
  await page
    .locator(
      "#mrf-select-all, .renew-feedback, .mrf-pick-loading:has-text('No active listings')",
    )
    .first()
    .waitFor();
  return site;
}
