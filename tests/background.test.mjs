import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const scripts = ["renew.js", "background.js"].map(
  (file) =>
    new vm.Script(
      readFileSync(new URL("../" + file, import.meta.url), "utf8"),
      { filename: file },
    ),
);
const selling = "https://www.facebook.com/marketplace/you/selling/";
const video = {
  kind: "video",
  actor: "4",
  url: "https://video.fbcdn.net/movie.mp4",
};

function setup(options = {}) {
  const source = {
    id: 1,
    windowId: 10,
    url: selling,
    cookieStoreId: "firefox-container-2",
  };
  const sender = {
    id: "test",
    frameId: 0,
    tab: source,
    url: selling,
    documentId: "document-1",
  };
  const events = {};
  const listener = (key) => ({
    addListener(fn) {
      events[key] = fn;
    },
  });
  const created = [],
    closed = [],
    badges = [],
    injections = [],
    signals = [];
  const browser = {
    runtime: {
      id: "test",
      onInstalled: listener("install"),
      onMessage: listener("message"),
      onConnect: listener("connect"),
      getManifest: () => ({ content_scripts: [{ js: ["contentScript.js"] }] }),
    },
    permissions: { contains: async () => options.allowed?.() ?? true },
    storage: {
      local: {
        remove: async () => {},
        get: async (key) => ({ [key]: options.pending?.() }),
      },
    },
    action: {
      onClicked: listener("click"),
      setTitle: async (details) => options.setTitle?.(details),
      setBadgeText: async ({ tabId, text }) => badges.push([tabId, text]),
    },
    tabs: {
      onUpdated: listener("navigate"),
      onActivated: listener("activated"),
      onRemoved: listener("removed"),
      create: async (params) => {
        const tab = { ...params, id: 2, status: "complete", ...options.helper };
        created.push(tab);
        return tab;
      },
      get: async (id) => (id === source.id ? source : created.at(-1)),
      remove: async (id) => closed.push(id),
    },
    scripting: {
      executeScript: async (request) => {
        injections.push(request);
        if (options.inject) return options.inject(request, created.at(-1));
        return [
          {
            result:
              request.target.tabId === 1
                ? null
                : { user: "4", value: "123456789" },
          },
        ];
      },
    },
  };
  const env = vm.createContext({
    URL,
    AbortController,
    Response,
    Blob,
    setTimeout,
    clearTimeout,
    browser,
    console,
    fetch: async (url, optionsInit) => {
      signals.push(optionsInit.signal);
      if (options.fetch)
        return options.fetch(optionsInit.signal, url, optionsInit);
      return new Response("content", {
        headers: { "content-type": "video/mp4" },
      });
    },
    ...options.page,
  });
  for (const script of scripts) script.runInContext(env);
  const send = (msg, from = sender) => events.message(msg, from);
  const connect = (from = sender, actor = "4") => {
    let disconnect;
    events.connect({
      name: "renew/" + actor,
      sender: from,
      onDisconnect: {
        addListener(fn) {
          disconnect = fn;
        },
      },
      postMessage: (msg) => assert.equal(msg, "locked"),
    });
    return disconnect;
  };
  return {
    events,
    source,
    sender,
    created,
    closed,
    badges,
    injections,
    signals,
    send,
    connect,
  };
}

test("helpers • require the exact container before opening or reading a listing", async () => {
  const message = { kind: "composer", actor: "4", listing: "42" };
  const missing = setup();
  delete missing.source.cookieStoreId;
  assert.match((await missing.send(message)).error, /container/);
  assert.equal(missing.created.length, 0);
  const wrong = setup({ helper: { cookieStoreId: "firefox-default" } });
  assert.match((await wrong.send(message)).error, /context/);
  assert.equal(wrong.injections.length, 0);
  assert.deepEqual(wrong.closed, [2]);
  const matched = setup();
  assert.equal((await matched.send(message)).value, "123456789");
  assert.equal(matched.created[0].cookieStoreId, matched.source.cookieStoreId);
  assert.equal(matched.created[0].active, false);
  assert.deepEqual(matched.closed, [2]);
});

test("helpers • never close a tab that was activated or navigated elsewhere", async () => {
  for (const helper of [
    { active: true },
    { url: "https://www.facebook.com/marketplace/create/item?custom=1" },
    { url: "https://www.facebook.com/marketplace/item/42/" },
  ]) {
    const { send, closed, injections } = setup({ helper });
    assert.ok((await send({ kind: "create", actor: "4" })).error);
    assert.deepEqual(closed, []);
    assert.equal(injections.length, 0);
  }
});

test("helpers • switching away after activating a helper keeps it open", async () => {
  const { events, send, closed } = setup({
    inject: async () => {
      events.activated({ tabId: 2 });
      return [{ result: { user: "4", value: "123456789" } }];
    },
  });
  await send({ kind: "create", actor: "4" });
  assert.deepEqual(closed, []);
});

test("helpers • suppress the Selling fallback inventory scan and clear stale badges", async () => {
  const { send, events, badges, created, closed, injections } = setup();
  assert.equal((await send({ kind: "remove", actor: "4" })).value, "123456789");
  const helper = created[0];
  assert.equal(helper.url, selling + "#renew-helper");
  await events.navigate(helper.id, { url: helper.url }, helper);
  assert.equal(injections.length, 2);
  assert.deepEqual(closed, [2]);
  await send({ kind: "badge", count: 7 });
  const url = "https://www.facebook.com/groups/";
  for (let i = 0; i < 2; i++)
    await events.navigate(1, { url }, { url, status: "complete" });
  assert.deepEqual(badges, [
    [1, "7"],
    [1, ""],
  ]);
});

test("helpers • recover the marketplace from the same seller before opening a helper", async () => {
  for (const user of ["4", "5"]) {
    const { send, created, injections } = setup({
      inject: async ({ func, args }) => [{ result: await func(...args) }],
      page: {
        location: new URL(selling),
        window: { require: () => ({ USER_ID: user }) },
        document: {
          querySelectorAll: () => [
            { textContent: 'for (;;);{"current_marketplace":{"id":99}}' },
          ],
        },
      },
    });
    const result = await send({ kind: "market", actor: "4" });
    if (user === "4") assert.equal(result.value, "99");
    else assert.match(result.error, /Account changed/);
    assert.equal(created.length, 0);
    assert.equal(injections.length, 1);
  }
});

test("helpers • read nested Relay wrappers without accepting conflicting, unsafe or unrelated IDs", async () => {
  const wrapped = {
    default: {
      preloadableRequest: { relayOperation: { params: { doc_id: 12345678 } } },
    },
  };
  wrapped.default.value = wrapped;
  for (const [descriptor, expected] of [
    [wrapped, "12345678"],
    [{ request: { params: { docId: "12345678" } } }, "12345678"],
    [{ params: { id: "unavailable" }, docId: "12345678" }, "12345678"],
    [{ id: "12345678", params: { docId: "23456789" } }, undefined],
    [{ id: Number.MAX_SAFE_INTEGER + 1 }, undefined],
    [{ relatedListing: { id: "12345678" } }, undefined],
  ]) {
    const { send, closed } = setup({
      inject: async ({ func, args }) => [{ result: await func(...args) }],
      page: {
        location: new URL("https://www.facebook.com/marketplace/create/item"),
        window: {
          require: (name) =>
            name === "CurrentUserInitialData" ? { USER_ID: "4" } : descriptor,
        },
        setTimeout: () => {
          throw Error("No more modules");
        },
      },
    });
    const result = await send({ kind: "create", actor: "4" });
    assert.equal(result.value, expected);
    if (!expected) assert.ok(result.error);
    assert.deepEqual(closed, [2]);
  }
});

test("helpers • poll new or changed JSON only and still detect late data", async () => {
  const script = { textContent: '{"other":1}' };
  let rounds = 0,
    parses = 0;
  const { send, closed } = setup({
    inject: async ({ func, args }) => [{ result: await func(...args) }],
    page: {
      location: new URL("https://www.facebook.com/marketplace/create/item"),
      window: { require: () => ({ USER_ID: "4" }) },
      document: { querySelectorAll: () => [script] },
      JSON: {
        stringify: JSON.stringify,
        parse(text) {
          parses++;
          return JSON.parse(text);
        },
      },
      setTimeout: (fn) => {
        if (++rounds === 3)
          script.textContent = '{"current_marketplace":{"id":"99"}}';
        if (rounds > 3) throw Error("Unexpected poll");
        queueMicrotask(fn);
      },
    },
  });
  assert.equal((await send({ kind: "market", actor: "4" })).value, "99");
  assert.equal(parses, 2);
  assert.deepEqual(closed, [2]);
});

const itemRequest = { kind: "item", actor: "4", listing: "42" };
const itemUrl = "https://www.facebook.com/marketplace/item/42/";
const itemPage = {
  __typename: "MarketplaceForSaleItemProductDetailsPage",
  target: {
    id: "42",
    listing_price: { amount: "1", currency: "USD" },
    location: { latitude: 0, longitude: 0 },
    marketplace_listing_seller: { id: "4" },
  },
};

test("helpers • read late item details in the seller's inactive container tab", async () => {
  const script = { textContent: '{"marketplace_product_details_page":null}' };
  let polls = 0;
  const { send, source, created, closed, injections } = setup({
    inject: async ({ func, args }) => [{ result: await func(...args) }],
    page: {
      location: new URL(itemUrl),
      window: { require: () => ({ USER_ID: "4" }) },
      document: { querySelectorAll: () => [script] },
      setTimeout: (fn) => {
        if (++polls > 1)
          throw Error("Item details should already be available");
        script.textContent = JSON.stringify({
          data: { viewer: { marketplace_product_details_page: itemPage } },
        });
        queueMicrotask(fn);
      },
    },
  });
  assert.deepEqual(structuredClone(await send(itemRequest)), {
    value: itemPage,
  });
  assert.equal(polls, 1);
  assert.equal(created.length, 1);
  assert.equal(created[0].url, itemUrl);
  assert.equal(created[0].windowId, source.windowId);
  assert.equal(created[0].cookieStoreId, source.cookieStoreId);
  assert.equal(created[0].active, false);
  assert.equal(injections[0].target.tabId, created[0].id);
  assert.deepEqual(closed, [created[0].id]);
});

test("helpers • reject invalid item requests before opening a tab", async () => {
  const { send, created, injections } = setup();
  for (const listing of [undefined, 42, "0", "42/../43", "42?other=1"]) {
    assert.ok((await send({ ...itemRequest, listing })).error);
  }
  assert.ok((await send({ ...itemRequest, actor: "" })).error);
  assert.equal(created.length, 0);
  assert.equal(injections.length, 0);
});

test("helpers • validate both account and item ID returned by the page", async () => {
  for (const result of [
    { user: "5", value: itemPage },
    {
      user: "4",
      value: { ...itemPage, target: { ...itemPage.target, id: "43" } },
    },
  ]) {
    const { send, closed } = setup({ inject: async () => [{ result }] });
    assert.ok((await send(itemRequest)).error);
    assert.deepEqual(closed, [2]);
  }
});

test("helpers • discard results and leave the item tab open if it changed during a read", async () => {
  for (const change of ["navigate", "activate"]) {
    const { events, send, closed, injections } = setup({
      inject: async (_request, helper) => {
        if (change === "navigate") helper.url = itemUrl.replace("/42/", "/43/");
        else events.activated({ tabId: helper.id });
        return [{ result: { user: "4", value: itemPage } }];
      },
    });
    assert.ok((await send(itemRequest)).error);
    assert.equal(injections.length, 1);
    assert.deepEqual(closed, []);
  }
});

test("video • bound concurrent transfers until the owning seller releases the blob", async () => {
  const { send, connect, sender, signals } = setup();
  const other = {
    ...sender,
    tab: { ...sender.tab, id: 2 },
    documentId: "document-2",
  };
  assert.match((await send(video)).error, /lock/);
  const disconnect = connect();
  connect(other, "5");
  assert.match(
    (await send(video, { ...sender, documentId: "different" })).error,
    /lock/,
  );
  assert.equal((await send(video)).value.size, 7);
  await send({ kind: "videoDone", actor: "5" }, other);
  assert.equal(signals[0].aborted, false);
  assert.match(
    (await send({ ...video, actor: "5" }, other)).error,
    /in progress/,
  );
  await send({ kind: "videoDone", actor: "4" });
  assert.equal((await send({ ...video, actor: "5" }, other)).value.size, 7);
  disconnect();
  assert.equal(signals[1].aborted, false);
});

test("video • tab loss, route change and seller disconnect stop pending media", async () => {
  for (const cause of ["tab", "route", "disconnect", "setup failed"]) {
    let ready;
    const started = new Promise((resolve) => {
      ready = resolve;
    });
    const { send, connect, events, signals } = setup({
      fetch: (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
          ready();
        }),
    });
    const disconnect = connect();
    const result = send(video);
    await started;
    if (cause === "tab") events.removed(1);
    if (cause === "disconnect") disconnect();
    if (cause === "setup failed") await send({ kind: "videoDone", actor: "4" });
    if (cause === "route") {
      const url = "https://www.facebook.com/";
      await events.navigate(1, { url }, { url, status: "complete" });
    }
    assert.equal(signals[0].aborted, true);
    assert.ok((await result).error);
  }
});

test("video • grouped download chunks retain byte order without a length header", async () => {
  const pieces = [
    new Uint8Array(800000).fill(1),
    new Uint8Array(300000).fill(2),
    new Uint8Array([3, 4]),
  ];
  const { send, connect } = setup({
    fetch: async () =>
      new Response(
        new ReadableStream({
          start(sink) {
            for (const piece of pieces) sink.enqueue(piece);
            sink.close();
          },
        }),
        { headers: { "content-type": "Video/WebM; codecs=vp9" } },
      ),
  });
  const disconnect = connect();
  const { value } = await send(video);
  assert.equal(value.type, "video/webm");
  assert.equal(value.size, 1100002);
  assert.deepEqual(
    [...new Uint8Array(await value.slice(799999, 800001).arrayBuffer())],
    [1, 2],
  );
  assert.deepEqual(
    [...new Uint8Array(await value.slice(-3).arrayBuffer())],
    [2, 3, 4],
  );
  disconnect();
});

test("startup • a denied injection shows a site-access warning and recovers when granted", async () => {
  let allowed = false;
  const titles = [];
  const { source, events, badges } = setup({
    allowed: () => allowed,
    setTitle: ({ title }) => titles.push(title),
    inject: async () => {
      if (!allowed) throw Error("Denied");
      return [{ result: true }];
    },
  });
  source.status = "complete";
  await events.navigate(1, { status: "complete" }, source);
  assert.equal(badges.at(-1)[1], "!");
  assert.match(titles.at(-1), /needs site access/);
  allowed = true;
  await events.navigate(1, { url: source.url }, source);
  assert.equal(badges.at(-1)[1], "");
  assert.equal(titles.at(-1), null);
});

test("photos • use the current seller's media viewer operation or an inactive Marketplace helper", async () => {
  for (const local of [true, false]) {
    const { send, created, closed, injections } = setup({
      inject: async ({ target }) => [
        {
          result:
            local || target.tabId !== 1
              ? { user: "4", value: "123456789" }
              : null,
        },
      ],
    });
    assert.equal(
      (await send({ kind: "photos", actor: "4" })).value,
      "123456789",
    );
    assert.equal(
      injections[0].args[1],
      "MarketplacePDPC2CMediaViewerWithImagesQuery",
    );
    assert.deepEqual(
      created.map((t) => t.url),
      local ? [] : ["https://www.facebook.com/marketplace/"],
    );
    assert.deepEqual(closed, local ? [] : [2]);
  }
});

const saveRequest = {
  kind: "backupSave",
  actor: "4",
  listing: "42",
  value: {
    title: "Chair",
    description: "Oak",
    photo_ids: ["45"],
    video_ids: [],
  },
  structuredDescription: true,
  photos: [
    { id: "45", url: "https://scontent.fbcdn.net/cover.jpg?temporary=secret" },
  ],
  video: null,
};
const seller = async () => [{ result: { user: "4", value: "valid" } }];

test("backups • lock, tab, document, seller and original ID are required for every action", async () => {
  const { send, connect, sender, signals } = setup({
    inject: async () => [{ result: { user: "5", value: "changed" } }],
  });
  const permissions = [
    "backupRead",
    "backupClear",
    "backupSave",
    "comparePhotos",
  ];
  for (const kind of permissions)
    assert.match((await send({ ...saveRequest, kind })).error, /lock/);
  connect();
  for (const kind of permissions) {
    const request = { ...saveRequest, kind };
    assert.match(
      (await send(request, { ...sender, documentId: "other" })).error,
      /lock/,
    );
    assert.match(
      (await send(request, { ...sender, tab: { ...sender.tab, id: 2 } })).error,
      /lock/,
    );
    assert.match((await send({ ...request, actor: "5" })).error, /lock/);
    assert.ok((await send({ ...request, listing: "0" })).error);
    assert.match((await send(request)).error, /Account changed/);
  }
  assert.deepEqual(signals, []);
});

test("backups • pending work, mismatched media, unsafe URLs and session fields fail before the first download", async () => {
  let pending = { original: "99", stage: "removal pending" };
  const { send, connect, signals } = setup({
    inject: seller,
    pending: () => pending,
  });
  connect();
  assert.match((await send(saveRequest)).error, /previous relist/);
  pending = null;
  const { value, photos } = saveRequest;
  for (const extra of [
    { photos: [] },
    { photos: [{ ...photos[0], id: "47" }] },
    {
      photos: [
        { ...photos[0], url: "https://scontent.fbcdn.net.example.org/photo" },
      ],
    },
    {
      photos: [{ ...photos[0], url: "https://user@scontent.fbcdn.net/photo" }],
    },
    {
      value: { ...value, photo_ids: ["45", "45"] },
      photos: [...photos, ...photos],
    },
    { value: { ...value, video_ids: ["99"] } },
    { video: new Blob(["video"], { type: "video/mp4" }) },
    {
      value: { ...value, video_ids: ["99"] },
      video: new Blob(["bad"], { type: "text/html" }),
    },
    { value: { ...value, fb_dtsg: "private" } },
    { value: { ...value, attribute_data_json: '{"access_token":"private"}' } },
    { value: { ...value, item_price: new Blob(["private"]) } },
  ]) {
    const { error } = await send({ ...saveRequest, ...extra });
    assert.ok(error);
    assert.doesNotMatch(error, /private|secret/);
  }
  assert.equal(signals.length, 0);
});

test("backups • reject invalid MIME, size, incomplete media and quota errors without leaking CDN details", async () => {
  const responses = [
    new Response("x", { headers: { "content-type": "image/svg+xml" } }),
    new Response("x", {
      headers: {
        "content-type": "image/jpeg",
        "content-length": String(20 * 1024 * 1024 + 1),
      },
    }),
    new Response("x", {
      headers: { "content-type": "image/jpeg", "content-length": "5" },
    }),
    new Response("", { headers: { "content-type": "image/jpeg" } }),
    new Response("x", {
      headers: { "content-type": "image/webp" },
      status: 403,
    }),
    new Response("invalid", { headers: { "content-type": "image/png" } }),
    new Response("x", { headers: { "content-type": "image/jpeg" } }),
  ];
  const requests = [];
  let closed = false;
  const { send, connect } = setup({
    inject: seller,
    fetch: async (_signal, url, init) => {
      requests.push([
        url,
        init.credentials,
        init.redirect,
        init.referrerPolicy,
        init.cache,
      ]);
      return responses.shift();
    },
    page: {
      async createImageBitmap(blob) {
        if ((await blob.text()) === "invalid") throw Error("private data");
        return { close: () => (closed = true) };
      },
      indexedDB: {
        open() {
          throw new DOMException("private metadata", "QuotaExceededError");
        },
      },
    },
  });
  connect();
  for (const expected of [
    /oversized/,
    /oversized/,
    /Incomplete/,
    /Incomplete/,
    /unsupported/i,
    /decoded/,
    /space/,
  ]) {
    const { error } = await send(saveRequest);
    assert.match(error, expected);
    assert.doesNotMatch(error, /private|secret/);
    assert.deepEqual(requests.at(-1), [
      saveRequest.photos[0].url,
      "omit",
      "error",
      "no-referrer",
      "no-store",
    ]);
  }
  assert.equal(requests.length, 7);
  assert.equal(closed, true);
});

test("backups • refuse overlapping operations and abort media on disconnect or navigation", async () => {
  for (const cause of ["disconnect", "route", "tab"]) {
    const started = Promise.withResolvers();
    const { send, connect, signals, events } = setup({
      inject: seller,
      fetch: (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
          started.resolve();
        }),
    });
    const disconnect = connect();
    const saving = send(saveRequest);
    await started.promise;
    assert.match(
      (await send({ ...saveRequest, kind: "backupClear" })).error,
      /in progress/,
    );
    if (cause === "disconnect") disconnect();
    else if (cause === "tab") events.removed(1);
    else {
      const url = "https://www.facebook.com/";
      await events.navigate(1, { url }, { url });
    }
    assert.ok((await saving).error);
    assert.equal(signals[0].aborted, true);
  }
});

function backupDatabase(rows, corrupt = () => false) {
  // Stage writes and supply a damaged clone on demand. Only a transaction
  // that finishes without abort may change the previously committed data.
  const database = {
    close() {},
    transaction(name, mode, options) {
      assert.equal(name, "listings");
      assert.equal(options.durability, "strict");
      const tx = {
        abort() {
          tx.aborted = true;
          tx.onabort();
        },
        objectStore() {
          let staged, clear;
          return {
            put(value, key) {
              assert.equal(mode, "readwrite");
              staged = { key, value: structuredClone(value) };
            },
            delete(key) {
              assert.equal(mode, "readwrite");
              clear = key;
            },
            get(key) {
              const request = {};
              queueMicrotask(() => {
                request.result = structuredClone(
                  staged?.key === key ? staged.value : rows.get(key),
                );
                if (corrupt()) request.result.payload.value.title = "Changed";
                request.onsuccess();
                if (tx.aborted) return;
                if (staged) rows.set(staged.key, staged.value);
                if (clear) rows.delete(clear);
                tx.oncomplete();
              });
              return request;
            },
          };
        },
      };
      return tx;
    },
  };
  return {
    open() {
      const request = { result: database };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
}

test("backups • readback must match before commit and another seller or listing cannot clear a record", async () => {
  let actor = "4",
    corrupt = false;
  const rows = new Map();
  const { send, connect, sender } = setup({
    inject: async () => [{ result: { user: actor, value: "valid" } }],
    fetch: async () =>
      new Response("image", { headers: { "content-type": "image/jpeg" } }),
    page: {
      createImageBitmap: async () => ({ close() {} }),
      indexedDB: backupDatabase(rows, () => corrupt),
    },
  });
  const disconnect = connect();
  const call = (kind, listing = "42") => send({ kind, actor, listing });
  assert.equal((await send(saveRequest)).value, true);
  assert.doesNotMatch(JSON.stringify(rows.get(actor)), /secret|fbcdn|valid/);
  corrupt = true;
  assert.match((await send({ ...saveRequest, listing: "43" })).error, /verify/);
  corrupt = false;
  await call("backupClear", "43");
  assert.equal((await call("backupRead", "43")).value, null);
  disconnect();
  actor = "5";
  const other = connect(sender, actor);
  assert.equal((await call("backupRead")).value, null);
  await call("backupClear");
  other();
  actor = "4";
  connect();
  const { value } = await call("backupRead");
  assert.equal(value.value.title, "Chair");
  assert.equal(await value.photos[0].text(), "image");
  assert.equal((await call("backupClear")).value, true);
  assert.equal((await call("backupRead")).value, null);
  assert.equal(rows.size, 0);
});

test("photos • backup comparison checks the entire ordered set, rejects local edits and stops at the first mismatch", async () => {
  const png = { type: "image/png" };
  const photos = [new Blob(["A"], png), new Blob(["B"], png)];
  const rows = new Map([
    [
      "4",
      {
        listing: "42",
        payload: {
          value: { ...saveRequest.value, photo_ids: ["45", "46"] },
          structuredDescription: true,
          photos,
          video: null,
        },
      },
    ],
  ]);
  const downloads = [];
  let current = "4";
  const { send, connect } = setup({
    inject: async () => [{ result: { user: current, value: "valid" } }],
    fetch: async (_signal, url) => {
      const code = new URL(url).pathname.slice(1);
      downloads.push(code);
      if (code === "refused") return new Response(null, { status: 403 });
      if (code === "switch") current = "5";
      return new Response(code, { headers: { "content-type": png.type } });
    },
    page: {
      indexedDB: backupDatabase(rows),
      createImageBitmap: async (blob) => {
        const code = await blob.text();
        if (code === "bad") throw Error("Invalid image.");
        return {
          width: 128,
          height: code === "tall" ? 200 : 128,
          code,
          close() {},
        };
      },
      // The Firefox workflow tests cover actual decoding. Fixed pixels
      // isolate the difference thresholds and the local patch check.
      OffscreenCanvas: class {
        constructor(width, height) {
          this.length = width * height * 4;
        }
        getContext() {
          return this;
        }
        drawImage(image) {
          this.code = image.code;
        }
        getImageData() {
          const data = new Uint8ClampedArray(this.length);
          const base = this.code.startsWith("B") ? 160 : 20;
          data.fill(base + (this.code.endsWith("jpeg") ? 2 : 0));
          if (this.code === "patch") {
            for (let row = 0; row < 8; row++)
              data.fill(base + 20, row * 128 * 4, row * 128 * 4 + 32);
          }
          return { data };
        }
      },
    },
  });
  connect();
  const request = (codes) => ({
    kind: "comparePhotos",
    actor: "4",
    listing: "42",
    photos: codes.map((code, i) => ({
      id: String(100 + i),
      url: "https://scontent.fbcdn.net/" + code,
    })),
  });
  const expect = async (msg, reason) => {
    const { value, error } = await send(msg);
    assert.equal(error, undefined);
    assert.equal(value.match, ["EXACT", "PIXELS"].includes(reason));
    assert.equal(value.reason, reason);
  };
  await expect({ ...request(["A", "B"]), listing: "99" }, "BACKUP_MISSING");
  await expect(request(["A"]), "PHOTO_COUNT");
  await expect(request(["A", "A"]), "PHOTO_SOURCE");
  const bad = request(["A", "B"]);
  bad.photos[1].id = bad.photos[0].id;
  await expect(bad, "PHOTO_SOURCE");
  bad.photos[1].id = "104";
  bad.photos[1].url = "https://scontent.fbcdn.net.example.org/B";
  await expect(bad, "PHOTO_SOURCE");
  assert.deepEqual(downloads, []);
  await expect(request(["A", "B"]), "EXACT");
  await expect(request(["Ajpeg", "B"]), "PIXELS");
  await expect(request(["B", "A"]), "PHOTO_DIFFERENT");
  assert.deepEqual(downloads, ["A", "B", "Ajpeg", "B", "B"]);
  await expect(request(["patch", "B"]), "PHOTO_DIFFERENT");
  await expect(request(["A", "tall"]), "PHOTO_ASPECT");
  await expect(request(["A", "bad"]), "PHOTO_DECODE");
  assert.ok((await send(request(["refused", "B"]))).error);
  assert.match((await send(request(["switch", "B"]))).error, /Account changed/);
  assert.equal(rows.get("4").payload.photos, photos);
});
