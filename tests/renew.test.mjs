import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import vm from "node:vm";
const read = (name) =>
  fs.readFileSync(new URL("../" + name, import.meta.url), "utf8");
function harness(extra = {}) {
  const env = vm.createContext({
    URL,
    AbortController,
    Response,
    TransformStream,
    Blob,
    TextEncoder,
    URLSearchParams,
    FormData,
    setTimeout,
    clearTimeout,
    console,
    ...extra,
  });
  vm.runInContext(read("renew.js"), env);
  return env;
}
const { Renew: r } = harness();
const item = () => ({
  id: "17",
  seller: { id: "4" },
  is_sold: false,
  is_draft: false,
  is_pending: false,
  hidden_from_friends: true,
  listing_price: { amount: "19.00", currency: "USD" },
  listing_photos: [{ id: "111" }, { id: "112" }],
  pre_recorded_videos: [],
  delivery_types: ["IN_PERSON"],
  location: { latitude: 0, longitude: 0 },
  marketplace_listing_category_id: "22",
  marketplace_listing_title: "Bike",
  redacted_description: "Blue",
});
const readItem = (blocks, id = "17") =>
  r.readItemPage("https://www.facebook.com", id, 0, {
    querySelectorAll: () =>
      blocks.map((block) => ({
        textContent: typeof block === "string" ? block : JSON.stringify(block),
      })),
  });
const itemBlock = (target) => ({
  marketplace_product_details_page: {
    __typename: "MarketplaceForSaleItemProductDetailsPage",
    target,
  },
});

test("item pages • use explicit IDs or the target's own same-origin permalink in Relay data", async () => {
  const { id, ...rest } = item();
  for (const fields of [
    { id },
    { id: 17 },
    { listing_id: "17" },
    { marketplace_listing_id: "17" },
    { share_uri: "https://www.facebook.com/marketplace/item/17/?ref=selling" },
    { url: "/marketplace/item/17/" },
  ]) {
    const record = itemBlock({ ...rest, ...fields });
    const block = { __bbox: { result: { data: JSON.stringify(record) } } };
    const result = await readItem([
      "{",
      { USER_ID: "4" },
      "for (;;);" + JSON.stringify(block),
    ]);
    assert.equal(result.user, "4");
    assert.equal(result.value.target.id, id);
    assert.equal(result.value.target.marketplace_listing_title, "Bike");
  }
});

test("item pages • refuse unbound targets, unrelated data, unsafe IDs and conflicting records", async () => {
  for (const data of [
    [itemBlock({ ...item(), id: null })],
    [
      itemBlock({
        ...item(),
        id: null,
        url: "https://example.org/marketplace/item/17/",
      }),
    ],
    [{ listing: item() }],
    [{ redacted_description: JSON.stringify(itemBlock(item())) }],
    [itemBlock({ ...item(), id: "18" })],
    [itemBlock({ ...item(), id: "18", listing_id: "17" })],
    [itemBlock({ ...item(), share_uri: "/marketplace/item/18/" })],
    [itemBlock(item()), itemBlock({ ...item(), seller: { id: "8" } })],
    [itemBlock(item()), itemBlock({ ...item(), is_sold: true })],
    [
      itemBlock(item()),
      itemBlock({
        ...item(),
        listing_price: { amount: "32", currency: "USD" },
      }),
    ],
  ]) {
    assert.equal((await readItem(data)).value, null);
  }
  const unsafe = Number.MAX_SAFE_INTEGER + 1;
  assert.equal(
    (await readItem([itemBlock({ ...item(), id: unsafe })], String(unsafe)))
      .value,
    null,
  );
});

test("select by ID, ignore duplicate photo filenames and reject conflicting links", () => {
  const root = "https://www.facebook.com/marketplace/";
  assert.equal(
    r.cardId([root + "item/17/", root + "edit/?listing_id=17"]),
    "17",
  );
  assert.equal(
    r.cardId([root + "item/17/", root + "edit/?listing_id=18"]),
    null,
  );
  assert.equal(r.cardId(["https://s.fbcdn.net/common.jpg"]), null);
  assert.equal(r.cardId(["https://example.org/marketplace/item/17/"]), null);
});
test("reject untrusted sources, redirects to other origins and malformed operation IDs", () => {
  for (const url of [
    "http://s.fbcdn.net/x",
    "https://fbcdn.net.example.org/a",
    "https://s.fbcdn.net:123/a",
    "https://x@s.fbcdn.net/a",
  ])
    assert.throws(() => r.media(url));
  assert.equal(r.media("https://s.fbcdn.net/a"), "https://s.fbcdn.net/a");
  assert.throws(() => r.videoEndpoint("https://x.facebook.com/a"));
  assert.equal(r.doc("12345678&x"), false);
  assert.equal(
    r.selling("https://www.facebook.com/marketplace/you/selling/"),
    true,
  );
});
test("payload preserves ordered media and currency, rejects mismatched or unsupported items", () => {
  const a = item();
  const payload = r.payload(
    { target: a, __typename: "MarketplaceForSaleItemProductDetailsPage" },
    item(),
    "17",
    "4",
  );
  assert.deepEqual([...payload.photo_ids], ["111", "112"]);
  assert.equal(payload.item_price.price, "19");
  assert.equal(payload.item_price.currency, "USD");
  for (const patch of [
    { id: "18" },
    { seller: { id: "5" } },
    { is_sold: true },
    { is_pending: true },
    { shipping_offered: true },
    { delivery_types: ["SHIPPING_ONLY"] },
    { has_variants: true },
    { variants: {} },
    { variants: { edges: [{ node: { id: "19" } }] } },
    { shipping_options_data: {} },
    { quantity: 2 },
    { listing_price: { amount: "19.99", currency: "USD" } },
    { listing_photos: [{ id: "111" }] },
    { listing_photos: [{ id: "112" }, { id: "111" }] },
    { listing_photos_count: 3 },
    { pre_recorded_videos: [{ id: "2" }, { id: "3" }] },
  ]) {
    assert.throws(() =>
      r.validateDetails(a, { ...item(), ...patch }, "17", "4"),
    );
  }
});
function payload(
  target = {},
  edit = {},
  type = "MarketplaceForSaleItemProductDetailsPage",
) {
  return r.payload(
    { target: { ...item(), ...target }, __typename: type },
    { ...item(), ...edit },
    "17",
    "4",
  );
}

// Independently check the ZIP directory, CRCs and every extracted byte.
async function unzipBackup(backup, checkpoint) {
  const archive = await r.backupZip(backup, checkpoint);
  assert.equal(archive.type, "application/zip");
  const python =
    process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
  const report = execFileSync(
    python,
    [
      "-I",
      "-c",
      [
        "import base64, io, json, sys, zipfile",
        "with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:",
        "    assert archive.testzip() is None",
        "    assert all(i.compress_type == zipfile.ZIP_STORED for i in archive.infolist())",
        "    print(json.dumps([[p, base64.b64encode(archive.read(p)).decode('ascii')] for p in archive.namelist()]))",
      ].join("\n"),
    ],
    { input: Buffer.from(await archive.arrayBuffer()), encoding: "utf8" },
  );
  const entries = JSON.parse(report).map(([path, raw]) => [
    path,
    Buffer.from(raw, "base64"),
  ]);
  const files = new Map(entries);
  assert.equal(files.size, entries.length);
  return files;
}
const savedCheckpoint = {
  original: "9007199254740993",
  replacement: "9007199254740994",
  stage: "replacement created",
  time: Date.UTC(2026, 11, 29, 21, 5, 44),
};
const savedBackup = () => ({
  value: payload(),
  structuredDescription: false,
  photos: [
    new Blob(["first"], { type: "image/jpeg" }),
    new Blob(["second"], { type: "image/png" }),
  ],
  video: null,
});

test("backup ZIP • ordered original bytes, UTF-8 details and no request credentials or source URLs", async () => {
  const backup = savedBackup();
  const movie = Buffer.alloc(192 * 1024 + 17, 0xe3);
  movie[0] = 0;
  movie[65536] = 255;
  backup.video = new Blob([movie], { type: "video/quicktime" });
  backup.structuredDescription = true;
  backup.token = "secret-session";
  Object.assign(backup.value, {
    title: "../Café 🪑",
    description: "Solid oak\nMade in Montréal",
    video_ids: ["9007199254740995"],
    sku: "001",
    attribute_data_json: JSON.stringify({
      wood: "oak",
      token: "secret-attribute",
    }),
    photo_url: "https://scontent.fbcdn.net/secret-photo",
    fb_dtsg: "secret-form",
  });
  const files = await unzipBackup(backup, {
    ...savedCheckpoint,
    actor: "secret-actor",
  });
  assert.deepEqual(
    [...files.keys()],
    [
      "listing.json",
      "listing.txt",
      "photos/01.jpg",
      "photos/02.png",
      "video/01.mov",
    ],
  );
  const metadata = files.get("listing.json").toString();
  const text = files.get("listing.txt").toString();
  assert.doesNotMatch(metadata + text, /secret-|fb_dtsg|fbcdn|https?:\/\//);
  const doc = JSON.parse(metadata);
  assert.equal(doc.original_id, savedCheckpoint.original);
  assert.equal(doc.replacement_id, savedCheckpoint.replacement);
  assert.deepEqual(doc.checkpoint, {
    stage: "replacement created",
    timestamp: "2026-12-29T21:05:44.000Z",
  });
  assert.equal(doc.structured_description, true);
  assert.equal(doc.listing.title, backup.value.title);
  assert.equal(doc.listing.description, backup.value.description);
  assert.equal(doc.listing.item_price.price, "19");
  assert.equal(doc.listing.sku, "001");
  assert.deepEqual(JSON.parse(doc.listing.attribute_data_json), {
    wood: "oak",
  });
  assert.deepEqual(doc.media, [
    {
      kind: "photo",
      id: "111",
      path: "photos/01.jpg",
      type: "image/jpeg",
      bytes: 5,
    },
    {
      kind: "photo",
      id: "112",
      path: "photos/02.png",
      type: "image/png",
      bytes: 6,
    },
    {
      kind: "video",
      id: "9007199254740995",
      path: "video/01.mov",
      type: "video/quicktime",
      bytes: movie.length,
    },
  ]);
  for (const value of [
    backup.value.title,
    backup.value.description,
    "19 USD",
    "photos/01.jpg",
    "video/01.mov",
  ])
    assert.ok(text.includes(value));
  assert.equal(files.get("photos/01.jpg").toString(), "first");
  assert.equal(files.get("photos/02.png").toString(), "second");
  assert.deepEqual(files.get("video/01.mov"), movie);
});

test("backup ZIP • pending listing without a video needs no replacement ID", async () => {
  const backup = savedBackup();
  backup.value.description = "Manual at https://example.org/item/1";
  backup.photos = [
    new Blob(["x"], { type: "image/avif" }),
    new Blob(["y"], { type: "image/webp" }),
  ];
  const files = await unzipBackup(backup, {
    ...savedCheckpoint,
    replacement: null,
    stage: "create pending",
  });
  assert.deepEqual(
    [...files.keys()],
    ["listing.json", "listing.txt", "photos/01.avif", "photos/02.webp"],
  );
  const doc = JSON.parse(files.get("listing.json").toString());
  assert.equal(doc.replacement_id, null);
  assert.equal(doc.listing.description, backup.value.description);
  assert.deepEqual(doc.listing, JSON.parse(JSON.stringify(backup.value)));
  assert.equal(doc.media.length, 2);
});

test("backup ZIP • reject missing or invalid bytes, metadata and checkpoints", async () => {
  const backup = savedBackup();
  for (const patch of [
    { photos: backup.photos.slice(1) },
    { photos: [new Blob([], { type: "image/png" }), backup.photos[1]] },
    { photos: [new Blob(["x"], { type: "text/html" }), backup.photos[1]] },
    { video: new Blob(["x"], { type: "video/mp4" }) },
    { value: { ...backup.value, video_ids: ["111"] } },
    { value: { ...backup.value, photo_ids: ["../file", "112"] } },
  ])
    await assert.rejects(
      () => r.backupZip({ ...backup, ...patch }, savedCheckpoint),
      /backup/,
    );
  for (const patch of [
    { time: NaN },
    { stage: "other" },
    { original: "../escape" },
    { replacement: "1e2" },
  ])
    await assert.rejects(
      () => r.backupZip(backup, { ...savedCheckpoint, ...patch }),
      /checkpoint/,
    );
});

test("prices • normalize exact whole units across item, editor and inventory", () => {
  const expected = { price: "250", currency: "USD" };
  const usd = { currency: "USD", amount: "250.00" };
  for (const [item, editor] of [
    [{ currency: "USD", amount: 250 }, { formatted_amount: "$250" }],
    [usd, { currency: "USD" }],
    [usd, { amount: "$250.00", currency: "USD" }],
    [{ amount: " 000250.000 ", currency: "usd" }, { amount: 250 }],
    [{ formatted_amount: "$250", currency: "USD" }, { amount: 250 }],
    [
      { amount_in_hundredths: "25000", currency_code: "USD" },
      { amount: "250" },
    ],
    [{ amount: 250, currency: "USD" }, undefined],
    [
      { currency: "USD", formatted_amount: "$250" },
      { formatted_amount: "US$250.00" },
    ],
    [250, usd],
  ]) {
    const value = payload({ listing_price: item }, { listing_price: editor });
    assert.deepEqual({ ...value.item_price }, expected);
    r.verifyInventoryRow({ listing_price: usd }, value);
  }
  assert.equal(
    r.listingPrice({ ...usd, amount: 1250 }, { formatted_amount: "$1,250.00" })
      .price,
    "1250",
  );
  assert.equal(
    r.listingPrice({ ...usd, amount: 0 }, { amount: "0.00" }).price,
    "0",
  );
  assert.equal(
    r.listingPrice(
      { amount: 250, currency: "CAD" },
      { currency: "CAD", amount: "250.0" },
    ).currency,
    "CAD",
  );
});

test("prices • refuse disagreements, fractions, unsafe or ambiguous values and missing evidence", () => {
  const usd = { amount: 250, currency: "USD" };
  for (const amount of [
    "250.01",
    250.5,
    "250abc",
    "2.5e2",
    "250,00",
    "2,50",
    -250,
    -1,
    false,
    {},
    ["250"],
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    "9999999999999999999999",
  ]) {
    assert.throws(() => r.listingPrice(usd, { amount }), /price/i);
  }
  for (const record of [
    { currency: "EUR" },
    { currency_code: "CAD" },
    { amount: 260 },
    { formatted_amount: "$260" },
    { amount_in_hundredths: "25001" },
    { amount_in_hundredths: 250 },
    { amount: 250, formatted_amount: "$249.00" },
  ])
    assert.throws(
      () => r.listingPrice(usd, record),
      (e) => e.code.startsWith("PRICE_"),
    );
  assert.throws(
    () => r.listingPrice({ amount: 250 }, { formatted_amount: "$250" }),
    /currency/,
  );
  assert.throws(
    () => r.listingPrice({ currency: "USD" }, {}),
    /No usable price/,
  );
  assert.throws(
    () => r.listingPrice({ currency: "USD", formatted_amount: "$250" }, {}),
    /formatted price/,
  );
  assert.throws(
    () => r.verifyInventoryRow({ listing_price: usd }, payload()),
    /Inventory price conflicts/,
  );
});

test("prices • multiple item fragments accept equivalent number and string forms and retain conflicts", async () => {
  const base = itemBlock(item());
  const page = await readItem([
    base,
    itemBlock({ ...item(), listing_price: { amount: 19, currency: "USD" } }),
  ]);
  assert.equal(r.payload(page.value, item(), "17", "4").item_price.price, "19");
  const bad = await readItem([
    base,
    itemBlock({
      ...item(),
      listing_price: { formatted_amount: "$20", currency: "USD" },
    }),
  ]);
  assert.throws(
    () => r.payload(bad.value, item(), "17", "4"),
    /price conflicts/,
  );
});

test("explicit inactive, conflicting and malformed states cannot pass as active", () => {
  for (const status of [
    "INACTIVE",
    "OUT_OF_STOCK",
    "UNPUBLISHED",
    "future_state",
    1,
  ]) {
    const patch = { status, is_active: true };
    assert.equal(r.active({ ...item(), ...patch }), false);
    assert.throws(() => payload(patch), /status/);
    assert.throws(() => payload({}, patch), /status/);
  }
  assert.equal(r.active({ id: "17" }), false);
  assert.equal(r.active({ id: "17", status: "ACTIVE" }), true);
  assert.equal(r.active({ id: "17", is_active: true }), true);
  assert.throws(() => payload({ is_active: "true" }), /status/);
  assert.throws(
    () => payload({ status: "ACTIVE", is_in_review: true }),
    /status/,
  );
});

test("only a verified audience with no additional sharing targets is supported", () => {
  const missing = { hidden_from_friends: undefined };
  const visible = { hidden_from_friends: false };
  assert.equal(
    payload(missing).hidden_from_friends_visibility,
    "HIDDEN_FROM_FRIENDS",
  );
  assert.equal(
    payload(visible, {
      ...missing,
      hidden_from_friends_visibility: "VISIBLE_TO_FRIENDS",
    }).hidden_from_friends_visibility,
    "VISIBLE_TO_FRIENDS",
  );
  assert.throws(() => payload(missing, missing), /visibility/);
  assert.throws(() => payload({}, visible), /visibility/);
  assert.throws(
    () => payload({ hidden_from_friends: "UNKNOWN" }),
    /visibility/,
  );
  assert.throws(
    () => payload({ hidden_from_friends_visibility: "VISIBLE_TO_FRIENDS" }),
    /visibility/,
  );
  for (const patch of [
    { xpost_target_ids: ["5"] },
    { crosspost_target_ids: {} },
    { is_crossposted: true },
  ])
    assert.throws(() => payload({}, patch), /Cross-posted/);
});

test("visibility • preserve editor enum and compare equivalent verified representations", () => {
  const visible = (value) => ({ hidden_from_friends: value });
  const legacyMode = "NOT_HIDDEN_FROM_FRIENDS";
  assert.equal(
    payload(visible(false), visible(legacyMode)).hidden_from_friends_visibility,
    legacyMode,
  );
  assert.equal(
    payload(visible(legacyMode), visible("false"))
      .hidden_from_friends_visibility,
    legacyMode,
  );
  const before = payload(visible(legacyMode), visible(legacyMode));
  const after = payload(visible("VISIBLE_TO_FRIENDS"), visible(false));
  assert.equal(r.sameListing(before, after), true);
  assert.equal(r.sameListing(before, payload()), false);
  r.verifyInventoryRow(visible(false), before);
  r.verifyInventoryRow(visible(legacyMode), before);
  assert.throws(
    () => r.verifyInventoryRow(visible(true), before),
    /visibility differs/,
  );
});

test("visibility • an explicit public audience can come from either record without changing the audience", () => {
  const everyone = { hidden_from_friends: "VISIBLE_TO_EVERYONE" };
  const missing = { hidden_from_friends: undefined };
  const value = payload(everyone, missing);
  assert.equal(value.hidden_from_friends_visibility, "VISIBLE_TO_EVERYONE");
  assert.ok(r.sameListing(value, payload(missing, everyone)));
  for (const other of ["HIDDEN_FROM_FRIENDS", "VISIBLE_TO_FRIENDS", false]) {
    const changed = { hidden_from_friends: other };
    assert.throws(() => payload(everyone, changed), /visibility differs/);
    assert.throws(
      () => r.verifyInventoryRow(changed, value),
      /visibility differs/,
    );
    assert.equal(r.sameListing(value, payload(changed, changed)), false);
  }
});

test("visibility • require exact agreement for additional server enum values, without defaulting", () => {
  const opaque = "FRIENDS_VISIBILITY_CUSTOM";
  const visible = (value) => ({ hidden_from_friends: value });
  for (const mode of [opaque, "friends_visibility_custom"]) {
    const value = payload(visible(mode), visible(mode));
    assert.equal(value.hidden_from_friends_visibility, mode);
    r.verifyInventoryRow({}, value);
    r.verifyInventoryRow(visible(mode), value);
    assert.throws(
      () => r.verifyInventoryRow(visible(true), value),
      /visibility differs/,
    );
    assert.throws(
      () => payload(visible(mode), visible(undefined)),
      /matching item and editor/,
    );
    assert.throws(
      () => payload(visible(mode), visible(true)),
      /visibility differs/,
    );
  }
  for (const mode of [
    "",
    "UNKNOWN",
    "UNKNOWN_ENUM_VALUE",
    "DEFAULT",
    "NOT_SUPPORTED",
    "not_set",
    "<unknown>",
    "private free text",
    "A".repeat(65),
  ]) {
    assert.throws(
      () => payload(visible(mode), visible(mode)),
      /cannot verify listing visibility/,
    );
  }
  assert.throws(
    () =>
      payload(visible(opaque), {
        ...visible(opaque),
        hidden_from_friends_visibility: "HIDDEN_FROM_FRIENDS",
      }),
    /visibility differs/,
  );
});

test("visibility • duplicate item fragments cannot conceal a conflict or reject equivalent values", async () => {
  const main = item();
  const alternate = { ...main, hidden_from_friends: "HIDDEN_FROM_FRIENDS" };
  const page = await readItem([itemBlock(main), itemBlock(alternate)]);
  assert.ok(page.value);
  assert.equal(page.value.otherVisibility.length, 1);
  assert.equal(
    r.payload(page.value, main, "17", "4").hidden_from_friends_visibility,
    "HIDDEN_FROM_FRIENDS",
  );
  const conflicting = await readItem([
    itemBlock(main),
    itemBlock({
      ...main,
      hidden_from_friends: undefined,
      hidden_from_friends_visibility: "NOT_HIDDEN_FROM_FRIENDS",
    }),
  ]);
  assert.ok(conflicting.value);
  assert.throws(
    () => r.payload(conflicting.value, main, "17", "4"),
    /visibility differs/,
  );
});

test("title, location, category, SKU and quantity discrepancies stop the relist", () => {
  for (const patch of [
    { marketplace_listing_title: "Other" },
    { location: { latitude: 30, longitude: 20 } },
    { marketplace_listing_category_id: "37" },
    { sku: "different" },
    { quantity: 0 },
    { quantity: "unknown" },
    { pre_recorded_videos_count: 1 },
    { delivery_types: [] },
    { listing_price: { amount: "19", currency: "CAD" } },
  ])
    assert.throws(() => payload({ sku: "serial" }, patch));
  assert.throws(
    () => payload({ redacted_description: {} }, { redacted_description: null }),
    /description/,
  );
  assert.throws(
    () => payload({ location: { latitude: 91, longitude: 0 } }),
    /location/,
  );
  assert.throws(() => payload({}, {}, "UnsupportedPage"), /Unsupported/);
  assert.equal(payload({ sku: "serial" }).sku, "serial");
});

test("1.0.3 compatibility • editor SKU and taxonomy take priority over the display summary", () => {
  const taxonomy = (id) => ({
    marketplace_listing_virtual_taxonomy_category: { id },
  });
  const value = payload(
    {
      sku: "",
      marketplace_listing_category_id: 22,
      shipping_offered: false,
      delivery_types: [],
      listing_photos_count: "2",
      pre_recorded_videos_count: "0",
    },
    {
      sku: "1",
      ...taxonomy("37"),
      location: { latitude: "0.0", longitude: "0" },
    },
  );
  assert.equal(value.sku, "1");
  assert.equal(value.category_id, "37");
  assert.equal(payload(taxonomy("37"), taxonomy(37)).category_id, "37");
  assert.equal(payload(taxonomy("37")).category_id, "22");
  assert.equal(payload({ sku: "007" }, { sku: " " }).sku, "007");
  assert.equal(payload({ sku: 1 }, { sku: "1" }).sku, "1");
  assert.equal(
    Object.hasOwn(payload({ sku: "" }, { sku: null }), "sku"),
    false,
  );
  assert.throws(
    () => payload(taxonomy("37"), taxonomy("38")),
    /taxonomy category/,
  );
  assert.throws(() => payload({ sku: "007" }, { sku: "7" }), /SKU/);
  assert.throws(
    () =>
      payload({ marketplace_listing_category_id: Number.MAX_SAFE_INTEGER + 1 }),
    /category/,
  );
  assert.throws(
    () =>
      payload(
        { delivery_types: [], shipping_offered: false },
        { delivery_types: ["SHIPPING_ONLY"] },
      ),
    /Shipping|delivery/,
  );
  assert.throws(() => payload({ listing_photos_count: "3" }), /photos/);
});

test("wrapped text and display formatting compare without changing submitted text", async () => {
  const display = {
    marketplace_listing_title: { text: "Cafe\u0301\u00a0 Bike" },
    redacted_description: { text: " Blue\n\nSize M " },
  };
  const editor = {
    marketplace_listing_title: "Café Bike",
    redacted_description: "Blue\r\n\r\nSize M",
  };
  const value = payload(display, editor);
  assert.equal(value.title, editor.marketplace_listing_title);
  assert.equal(value.description, editor.redacted_description);
  const blocks = [display, editor].map((fields) =>
    itemBlock({ ...item(), ...fields }),
  );
  assert.ok((await readItem(blocks)).value);
  assert.equal(
    r.sameListing(value, { ...value, description: "Blue\n\nSize M" }),
    true,
  );
  assert.equal(
    r.sameListing(value, { ...value, description: "Blue\nSize M" }),
    false,
  );
  assert.equal(
    r.sameListing(value, { ...value, photo_ids: ["112", "111"] }),
    false,
  );
  assert.throws(
    () =>
      payload(display, { ...editor, marketplace_listing_title: "Café Kit" }),
    /title/,
  );
  assert.throws(
    () =>
      payload(display, { ...editor, redacted_description: "Blue\n\nSize L" }),
    /description/,
  );
  assert.throws(
    () => payload({ redacted_description: { text: 42 } }),
    /description/,
  );
  assert.throws(
    () => payload({}, { marketplace_listing_category_id: "24" }),
    /category/,
  );
});

test("complementary display and editor attributes and tags survive without being dropped", () => {
  const dynamic = {
    attribute_type: "DYNAMIC",
    attribute_id: "20",
    attribute_value_id: "98",
  };
  const item = {
    attribute_data: [dynamic],
    marketplace_hashtags: { nodes: [] },
  };
  const edit = {
    attribute_data: [dynamic, { attribute_name: "Color", value: "Blue" }],
    marketplace_hashtags: { nodes: [{ tag_name: "Bike" }] },
  };
  const value = payload(item, edit);
  assert.equal(JSON.parse(value.attribute_data_json).color, "Blue");
  assert.deepEqual([...value.product_hashtag_names], ["Bike"]);
  assert.deepEqual([...payload(edit, item).product_hashtag_names], ["Bike"]);
  assert.equal(
    JSON.parse(payload(edit, item).attribute_data_json).color,
    "Blue",
  );
  assert.throws(
    () =>
      payload(item, {
        attribute_data: [{ ...dynamic, attribute_value_id: "99" }],
      }),
    /attributes/,
  );
  assert.equal(
    JSON.parse(payload(item, { attribute_data: [] }).attribute_data_json)
      .vt_attributes_normalized["20"],
    "98",
  );
});

test("hashtags and normalized attributes survive differing read formats and key order", () => {
  const tag = { tag_name: "Bikes" };
  const attrs = [
    { attribute_name: "Condition", value: "Used" },
    { attribute_type: "DYNAMIC", attribute_id: "42", attribute_value_id: "88" },
  ];
  const value = payload(
    { marketplace_hashtags: { nodes: [tag] }, attribute_data: attrs },
    {
      marketplace_hashtags: { edges: [{ node: tag }] },
      attribute_data: [...attrs].reverse(),
    },
  );
  assert.deepEqual([...value.product_hashtag_names], ["Bikes"]);
  assert.deepEqual(
    [
      ...payload(
        { marketplace_hashtags: { count: 2, nodes: [tag] } },
        {
          marketplace_hashtags: {
            count: 2,
            nodes: [tag, { tag_name: "Bike" }],
          },
        },
      ).product_hashtag_names,
    ],
    ["Bikes", "Bike"],
  );
  assert.throws(
    () => payload({ marketplace_hashtags: { count: 2, nodes: [tag] } }),
    /incomplete/,
  );
  assert.deepEqual(JSON.parse(value.attribute_data_json), {
    condition: "Used",
    vt_attributes_normalized: { 42: "88" },
    vt_attributes_free_form: {},
  });
  assert.throws(
    () => payload({ marketplace_hashtags: { edges: [{ node: {} }] } }),
    /hashtag/,
  );
  assert.deepEqual(
    [
      ...payload({ marketplace_hashtags: { nodes: [tag], edges: [] } })
        .product_hashtag_names,
    ],
    ["Bikes"],
  );
  assert.equal(
    JSON.parse(
      payload({ attribute_data: [...attrs, attrs[0]] }).attribute_data_json,
    ).condition,
    "Used",
  );
  assert.throws(
    () =>
      payload({ attribute_data: [...attrs, { ...attrs[0], value: "New" }] }),
    /attribute/,
  );
  assert.throws(
    () =>
      payload({
        attribute_data: [{ attribute_name: "__proto__", value: "x" }],
      }),
    /attribute/,
  );
  assert.equal(
    JSON.parse(
      payload({ attribute_data: attrs }, { attribute_data: [] })
        .attribute_data_json,
    ).condition,
    "Used",
  );
  assert.equal(r.similar({ b: 1, a: [1, 2] }, { a: [1, 2], b: 1 }), true);
  assert.equal(r.similar({ b: 1, a: [1, 2] }, { a: [2, 1], b: 1 }), false);
});

test("remaining compatibility • exact fractional and free prices without rounding", () => {
  for (const [a, b, expected] of [
    [
      { amount: "250.50", currency: "USD" },
      { amount_in_hundredths: 25050, formatted_amount: "$250.50" },
      "250.50",
    ],
    [
      { amount: 19.99, currency: "USD" },
      { formatted_amount: "$19.9900" },
      "19.99",
    ],
    [{ amount: 0, currency: "USD" }, { formatted_amount: "Free" }, "0"],
    [
      { formatted_amount: "FREE", currency: "USD" },
      { formatted_amount: "$0.00" },
      "0",
    ],
  ]) {
    const value = payload({ listing_price: a }, { listing_price: b });
    assert.equal(value.item_price.price, expected);
    r.verifyInventoryRow({ listing_price: b }, value);
  }
  for (const amount of ["250.001", "250.999", "90071992547409.92"]) {
    assert.throws(
      () => r.listingPrice({ amount, currency: "USD" }, {}),
      /precision|range/i,
    );
  }
  assert.throws(
    () =>
      r.listingPrice(
        { amount: "250.50", currency: "USD" },
        { formatted_amount: "$250.49" },
      ),
    /conflicts/,
  );
});

test("remaining compatibility • explicitly empty description and clipped display text", () => {
  assert.equal(
    payload(
      { redacted_description: "" },
      { redacted_description: { text: "" } },
    ).description,
    "",
  );
  assert.equal(
    payload({ redacted_description: null }, { redacted_description: "" })
      .description,
    "",
  );
  const value = payload(
    {
      marketplace_listing_title: "Vintage wooden…",
      redacted_description: "Long description about...",
    },
    {
      marketplace_listing_title: "Vintage wooden chair",
      redacted_description:
        "Long description about this chair.\nSolid and clean.",
    },
  );
  assert.equal(value.title, "Vintage wooden chair");
  assert.equal(
    value.description,
    "Long description about this chair.\nSolid and clean.",
  );
  assert.equal(
    r.matchesDisplayText("Vintage wooden…", value.title, "title"),
    true,
  );
  assert.throws(
    () =>
      payload(
        { redacted_description: "Different text" },
        { redacted_description: "" },
      ),
    /description/,
  );
  assert.throws(
    () =>
      payload({ redacted_description: null }, { redacted_description: null }),
    /description/,
  );
});

test("remaining compatibility • local-only projections, precise category and location, and empty media previews", () => {
  const value = payload(
    {
      marketplace_listing_category_id: "22",
      location: { latitude: 39.739235, longitude: -104.99025 },
      listing_photos: [],
      pre_recorded_videos: [],
      delivery_types: [],
    },
    {
      marketplace_listing_category_id: "23",
      marketplace_listing_virtual_taxonomy_category: { id: "37" },
      location: { latitude: 39.73924, longitude: -104.99025 },
      pre_recorded_videos: [{ id: "99" }],
      delivery_types: ["IN_PERSON", "DOOR_PICKUP"],
    },
  );
  assert.equal(value.category_id, "37");
  assert.deepEqual([...value.photo_ids], ["111", "112"]);
  assert.deepEqual([...value.video_ids], ["99"]);
  assert.equal(value.shipping_offered, false);
  assert.equal(
    r.sameListing(value, { ...value, latitude: value.latitude + 0.000001 }),
    true,
  );
  assert.equal(
    r.sameListing(value, { ...value, latitude: value.latitude + 0.001 }),
    false,
  );
  assert.throws(
    () => payload({ listing_photos: [], listing_photos_count: 3 }),
    /photos/,
  );
  assert.throws(
    () =>
      payload({ delivery_types: [] }, { delivery_types: ["SHIPPING_ONLY"] }),
    /delivery/,
  );
  assert.throws(
    () =>
      payload(
        { marketplace_listing_category_id: "22" },
        { marketplace_listing_category_id: "23" },
      ),
    /category/,
  );
  assert.deepEqual(
    [
      ...payload(
        { pre_recorded_videos: undefined, pre_recorded_videos_count: 0 },
        { pre_recorded_videos: undefined, pre_recorded_videos_count: "0" },
      ).video_ids,
    ],
    [],
  );
});

test("remaining compatibility • projection-specific attributes and normalized condition values", () => {
  const a = [
    { attribute_name: "Condition", value: "Used - Good" },
    { attribute_name: "Width", value: 20 },
  ];
  const b = [
    { attribute_name: "condition", value: "USED_GOOD" },
    { attribute_name: "width", value: "20" },
    { attribute_name: "Color", value: "Blue" },
  ];
  const value = payload({ attribute_data: a }, { attribute_data: b });
  const attrs = JSON.parse(value.attribute_data_json);
  assert.equal(attrs.condition, "USED_GOOD");
  assert.equal(attrs.width, "20");
  assert.equal(attrs.color, "Blue");
  assert.equal(
    r.sameListing(value, {
      ...value,
      attribute_data_json: JSON.stringify({
        ...attrs,
        condition: "Used - Good",
        width: 20,
      }),
    }),
    true,
  );
  assert.equal(
    r.sameListing(value, {
      ...value,
      attribute_data_json: JSON.stringify({ ...attrs, condition: "NEW" }),
    }),
    false,
  );
  assert.throws(
    () =>
      payload(
        { attribute_data: a },
        { attribute_data: [{ attribute_name: "Width", value: "21" }] },
      ),
    /attributes differ/,
  );
  assert.throws(
    () =>
      payload(
        { marketplace_hashtags: { nodes: [{ tag_name: "Bike" }] } },
        { marketplace_hashtags: { nodes: [{ tag_name: "Chair" }] } },
      ),
    /hashtags differ/,
  );
});

test("remaining compatibility • nested response fields merge and genuine contradictions stop", () => {
  const result = r.operationData(
    [
      {
        data: {
          listing: {
            id: "17",
            listing_price: { amount: "19.50" },
            location: { latitude: 0 },
          },
        },
      },
      {
        data: {
          listing: {
            id: "17",
            listing_price: { currency: "USD" },
            location: { longitude: 0 },
          },
        },
      },
    ],
    "listing",
  );
  assert.equal(result.listing_price.amount, "19.50");
  assert.equal(result.listing_price.currency, "USD");
  assert.equal(result.location.longitude, 0);
  assert.throws(
    () =>
      r.operationData(
        [
          { data: { listing: { listing_price: { amount: "19" } } } },
          { data: { listing: { listing_price: { amount: "20" } } } },
        ],
        "listing",
      ),
    /Conflicting/,
  );
});

test("vehicle and property data must round-trip with consistent fields and visibility", () => {
  const vehicle = "MarketplaceVehicleProductDetailsPage";
  const property = "MarketplaceRealEstateProductDetailsPage";
  const data = {
    serialized_verticals_data: '{"model":"Station wagon","year":2020}',
  };
  const car = payload(
    data,
    { serialized_verticals_data: '{"year":2020,"model":"Station wagon"}' },
    vehicle,
  );
  assert.equal(car.hidden_from_friends_visibility, "HIDDEN_FROM_FRIENDS");
  assert.equal(JSON.parse(car.serialized_verticals_data).year, 2020);
  for (const type of [vehicle, property]) {
    assert.throws(() => payload({}, {}, type), /missing/);
    assert.throws(
      () => payload({}, { serialized_verticals_data: "[]" }, type),
      /Invalid/,
    );
    assert.throws(
      () => payload(data, { serialized_verticals_data: '{"year":2021}' }, type),
      /differ/,
    );
  }
  const unit = payload(
    {},
    {
      serialized_verticals_data: '{"rooms":1}',
      available_date: 0,
      furnishing_type: "FULL",
      parking_spaces: 0,
    },
    property,
  );
  assert.deepEqual(JSON.parse(unit.serialized_verticals_data), {
    rooms: 1,
    availableDate: "1970-01-01T00:00:00.000Z",
    furnishingType: "full",
    parkingSpaces: "0",
  });
  assert.throws(
    () =>
      payload(
        { parking_spaces: 1 },
        { serialized_verticals_data: '{"parkingSpaces":"0"}' },
        property,
      ),
    /differ/,
  );
});

test("inventory tolerates omitted seller IDs but rejects conflicts and unverified status", async () => {
  const scan = (...rows) =>
    r.inventory(
      async () => ({
        edges: rows.map((first_listing) => ({ node: { first_listing } })),
        info: { has_next_page: false },
      }),
      "4",
    );
  const partial = { id: "18", status: "ACTIVE" };
  const results = await scan(item(), partial, {
    ...item(),
    id: "19",
    seller: null,
  });
  assert.deepEqual(
    Array.from(results, (row) => row.id),
    ["17", "18", "19"],
  );
  assert.equal(results[1].seller_id, undefined);
  await assert.rejects(scan({ ...partial, seller_id: "5" }), /owner/);
  await assert.rejects(
    scan({ ...partial, marketplace_listing_seller: { id: "5" } }),
    /owner/,
  );
  await assert.rejects(scan({ ...partial, seller: { id: "5" } }), /owner/);
  await assert.rejects(scan({ ...item(), owner: { id: "3" } }), /owner/);
  await assert.rejects(scan({ id: "17", seller_id: "4" }), /active listing/);
  await assert.rejects(
    scan(item(), { ...item(), marketplace_listing_title: "Changed" }),
    /changed/,
  );
  const sorted = await scan(
    { ...item(), creation_time: 1700000000000 },
    { ...item(), id: "19", creation_time: "1700000100" },
    { ...item(), id: "22", creation_time: "unknown" },
  );
  assert.deepEqual(
    Array.from(sorted, (row) => row.id),
    ["19", "17", "22"],
  );
  assert.equal((await scan(item(), item())).length, 1);
  assert.equal(
    (
      await scan(
        { ...item(), marketplace_listing_click_count: 1 },
        { ...item(), marketplace_listing_click_count: 2 },
      )
    ).length,
    1,
  );
  assert.equal((await scan({ ...item(), status: "INACTIVE" })).length, 0);
});

test("details require seller evidence from at least one source and reject conflicting owners", () => {
  const missing = { seller: undefined };
  assert.doesNotThrow(() => payload(missing, {}));
  assert.doesNotThrow(() => payload({}, missing));
  assert.throws(() => payload(missing, missing), /Cannot verify the seller/);
  assert.throws(() => payload({ seller_id: "5" }, {}), /owner/);
  assert.throws(() => payload({}, { owner: { id: "5" } }), /owner/);
});

test("age selection includes the cutoff and excludes future and unknown dates", () => {
  const now = 1800000000;
  const mixed = [
    now + 1,
    now,
    now - 86400 + 1,
    (now - 86400) * 1000,
    now - 86400,
    now - 86400 * 30,
    0,
    -1,
    null,
    "unknown",
  ];
  const large = Array.from({ length: 2500 }, (_, i) => now - 3600 * i);
  for (const times of [[], mixed, large]) {
    const rows = times.map((creation_time) => ({ creation_time }));
    for (const days of [1, 30, 60, 365]) {
      const { start, end } = r.staleRange(rows, days, now);
      const expected = rows.filter(({ creation_time }) => {
        const seconds =
          creation_time > 1e12 ? creation_time / 1000 : Number(creation_time);
        return seconds > 0 && Math.floor((now - seconds) / 86400) >= days;
      });
      assert.deepEqual(rows.slice(start, end), expected);
      assert.equal(end - start, expected.length);
    }
  }
});

test("fresh inventory cannot contradict the audience or silently drop a cross-post", () => {
  const data = payload();
  r.verifyInventoryRow({}, data);
  r.verifyInventoryRow({ hidden_from_friends: true }, data);
  assert.throws(
    () => r.verifyInventoryRow({ hidden_from_friends: false }, data),
    /visibility/,
  );
  assert.throws(
    () => r.verifyInventoryRow({ xpost_target_ids: ["49"] }, data),
    /Cross-post/,
  );
});

test("editor • accept unambiguous operation-ID aliases only", () => {
  for (const descriptor of [
    "12345678",
    12345678,
    { doc_id: 12345678 },
    { params: { docId: "12345678" } },
    { id: 12345678, params: { doc_id: "12345678" } },
    { id: "unavailable", docId: "12345678" },
  ])
    assert.equal(r.inlineDoc(descriptor), "12345678");
  for (const descriptor of [
    "12345678?x",
    { listing: { id: "12345678" } },
    { params: { id: Number.MAX_SAFE_INTEGER + 1 } },
    { docId: "12345678", params: { id: "23456789" } },
  ])
    assert.equal(r.inlineDoc(descriptor), undefined);
});

test("editor • retain required variables inside exact Relay operation wrappers only", () => {
  const op = r.operations.composer;
  const full = op + "_facebookRelayOperation";
  const vars = { listingId: "17", __relay_internal__pv__test: true };
  const request = { variables: JSON.stringify(vars) };
  for (const data of [
    { name: full, request },
    { [full]: { params: request } },
    { operation: { params: { name: op } }, ...request },
  ])
    assert.deepEqual({ ...r.variables(data, op, "17") }, vars);
  for (const data of [
    { name: op, related: request },
    { operation: { params: { name: op } }, request },
    { name: op + "Other", request },
    { name: op, request: { name: "Other", ...request } },
    { [full]: { params: { variables: { ...vars, listingID: "19" } } } },
    {
      name: op,
      request: { variables: { listingId: Number.MAX_SAFE_INTEGER + 1 } },
    },
    { name: op, request, params: { variables: { ...vars, is_edit: false } } },
  ])
    assert.equal(r.variables(data, op, "17"), undefined);
});

test("require both exact operation and listing", () => {
  const vars = { listingId: "17", is_edit: true };
  assert.equal(
    r.variables({ name: "other", variables: vars }, "edit", "17"),
    undefined,
  );
  assert.equal(
    r.variables({ name: "edit", variables: vars }, "edit", "1"),
    undefined,
  );
  const first = { name: "edit", variables: vars };
  const repeat = {
    params: { name: "edit" },
    variables: JSON.stringify({ is_edit: true, listingId: "17" }),
  };
  assert.equal(r.variables([first, repeat], "edit", "17").is_edit, true);
  assert.equal(
    r.variables(
      [first, { ...first, variables: { ...vars, is_edit: false } }],
      "edit",
      "17",
    ),
    undefined,
  );
  assert.equal(
    r.variables({ name: "edit", variables: "not json" }, "edit", "17"),
    undefined,
  );
  assert.equal(
    r.variables({ name: "edit", variables: vars }, "edit", "17"),
    vars,
  );
});
test("GraphQL error metadata only reports recognized fields, fixed hints and numeric subcodes", () => {
  let result;
  assert.throws(
    () =>
      r.decode(
        JSON.stringify({
          errors: [
            {
              code: 1675012,
              error_subcode: "123",
              path: ["input", "photo_ids", "private"],
              message: "Missing required field secret",
            },
            {
              code: "PRIVATE_CODE",
              extensions: {
                subcode: "secret",
                path: ["https://example.invalid"],
                message: "duplicate listing: secret title",
              },
            },
          ],
        }),
        (count, codes, metadata) => {
          result = JSON.parse(JSON.stringify({ count, codes, metadata }));
        },
      ),
    /Facebook reported an error/,
  );
  assert.deepEqual(result, {
    count: 2,
    codes: [1675012],
    metadata: {
      subcodes: ["123"],
      fields: ["input", "photo_ids"],
      hints: ["missing required value", "duplicate listing"],
    },
  });
});
test("creation error metadata classifies variable coercion without copying private details", () => {
  let detail;
  const body = JSON.stringify({
    errors: [
      {
        code: 1675012,
        message:
          "A server error noncoercible_variable_value occurred. Check server logs for details.",
        query_path: "input.data.common.description.secret",
        summary: "Private title",
        description_raw: "Confidential seller information",
      },
    ],
  });
  assert.throws(
    () =>
      r.decode(body, (_count, _codes, metadata) => {
        detail = JSON.parse(JSON.stringify(metadata));
      }),
    /Facebook reported an error/,
  );
  assert.deepEqual(detail, {
    subcodes: [],
    fields: ["input", "data", "common", "description"],
    hints: ["variable type mismatch"],
  });
});
test("responses must be readable and contain no errors, including later parts", () => {
  assert.throws(() => r.decode('{"data":{}}\n{"error":190}'));
  assert.throws(() => r.decode('{"errors":[{}]}'));
  assert.throws(() => r.decode('{"errors":{"message":"failed"}}'));
  assert.throws(() => r.decode("[]"));
  const removed = { deleted_listing_id: "17", success: true };
  assert.equal(r.deleted({ marketplace_listing_delete: removed }, "17"), true);
  for (const patch of [
    { deleted_item_id: "18" },
    { errors: [{}] },
    { success: false },
    { success: "false" },
  ])
    assert.equal(
      r.deleted({ marketplace_listing_delete: { ...removed, ...patch } }, "17"),
      false,
    );
  assert.throws(() => r.decode(""));
  assert.equal(r.decode('for (;;);{"data":{"ok":true}}')[0].data.ok, true);
  assert.equal(r.deleted({}, "17"), false);
  assert.equal(
    r.deleted(
      { marketplace_listing_delete: { deleted_listing_id: "18" } },
      "17",
    ),
    false,
  );
});
test("pagination failure and repeated cursors never publish partial inventory", async () => {
  const first = {
    edges: [{ node: { first_listing: item() } }],
    info: { has_next_page: true, end_cursor: "p" },
  };
  await assert.rejects(
    r.inventory(async () => first, "4"),
    /repeated/,
  );
  await assert.rejects(
    r.inventory(async (cursor) => {
      if (cursor) throw Error("lost");
      return first;
    }, "4"),
    /lost/,
  );
  await assert.rejects(
    r.inventory(async () => ({ ...first, info: null }), "4"),
  );
  assert.equal(
    (
      await r.inventory(
        async (cursor) =>
          cursor ? { edges: [], info: { has_next_page: false } } : first,
        "4",
      )
    ).length,
    1,
  );
});
test("duplicate detection requires an explicit flag, valid duplicate ID or exact rejection reason", () => {
  for (const fields of [
    { is_duplicate: true },
    { is_duplicate_listing: true },
    { duplicate_listing_id: 18 },
    { duplicate_listing_id: "18" },
    { duplicate_listing_id: "987654321012345678" },
    { is_duplicate: false, is_duplicate_listing: true },
    { rejection_reason: "DUPLICATE_LISTING" },
  ])
    assert.equal(r.duplicate({ ...item(), ...fields }), true);
  for (const fields of [
    {},
    { is_duplicate: false, is_duplicate_listing: false },
    { is_duplicate: "true", is_duplicate_listing: 1 },
    { duplicate_listing_id: null },
    { duplicate_listing_id: "unknown" },
    { duplicate_listing_id: 0 },
    { duplicate_listing_id: Number.MAX_SAFE_INTEGER + 1 },
    { rejection_reason: "Not a DUPLICATE_LISTING" },
    { marketplace_listing_title: "Duplicate", status: "ACTIVE" },
  ])
    assert.equal(r.duplicate({ ...item(), ...fields }), false);
});

const relistSteps = [
  "authenticate",
  "backup",
  "recheck",
  "removal pending",
  "delete",
  "confirm removal",
  "reauthenticate",
  "create pending",
  "create",
  "replacement created",
  "verify",
  "confirm replacement",
  "complete",
];

function simulate(fail = "", omit = "") {
  const events = [];
  const listing = { price: "19", media: ["111", "112"] };
  let auth = 0;
  const service = {
    assertCurrent: async () => {
      events.push(++auth === 1 ? "authenticate" : "reauthenticate");
      if (auth === 2 && fail === "switch") throw Error("changed");
    },
    backup: async () => {
      events.push("backup");
      if (fail === "backup error") throw Error("storage");
      return fail === "incomplete backup" ? "true" : true;
    },
    recheck: async () => {
      events.push("recheck");
      if (fail === "changed original") throw Error("listing changed");
    },
    checkpoint: async (stage, replacement) => {
      events.push(stage);
      assert.equal(
        replacement,
        ["replacement created", "complete"].includes(stage) ? "18" : null,
      );
      if (fail === stage) throw Error("storage");
    },
    remove: async (original) => {
      events.push("delete");
      assert.equal(original, "17");
      if (fail === "lost deletion reply") throw Error("lost reply");
      return fail === "rejected deletion"
        ? { marketplace_listing_delete: { success: false } }
        : { marketplace_listing_delete: { deleted_listing_id: "17" } };
    },
    confirmRemoval: async (...ids) => {
      events.push("confirm removal");
      assert.deepEqual(ids, ["17"]);
      if (fail === "ambiguous removal") return "true";
      return fail !== "original present";
    },
    create: async (value) => {
      events.push("create");
      assert.deepEqual(value, listing);
      if (fail === "lost creation reply") throw Error("lost reply");
      if (fail === "missing ID") return null;
      return fail === "same ID" ? "17" : "18";
    },
    verify: async (replacement) => {
      events.push("verify");
      assert.equal(replacement, "18");
      return fail === "mismatch" ? { ...listing, price: "18" } : listing;
    },
    confirmReplacement: async (original, replacement) => {
      events.push("confirm replacement");
      assert.equal(original, "17");
      assert.equal(replacement, "18");
      if (fail === "ambiguous replacement") return 1;
      return fail !== "inactive replacement";
    },
  };
  if (omit) delete service[omit];
  return { events, work: r.replace("17", listing, service) };
}
test("recheck, delete once, confirm removal, create once and require an active verified replacement", async () => {
  const t = simulate();
  assert.equal(await t.work, "18");
  assert.deepEqual(t.events, relistSteps);
});
test("missing required operations prevent removal, even when the operation is only needed after removal", async () => {
  for (const missing of [
    "assertCurrent",
    "backup",
    "recheck",
    "checkpoint",
    "remove",
    "confirmRemoval",
    "create",
    "verify",
    "confirmReplacement",
  ]) {
    const t = simulate("", missing);
    await assert.rejects(t.work, /Missing inventory verification/);
    assert.deepEqual(t.events, [], missing);
  }
});
for (const [failure, lastStep] of [
  ["backup error", "backup"],
  ["incomplete backup", "backup"],
  ["changed original", "recheck"],
  ["removal pending", "removal pending"],
  ["rejected deletion", "delete"],
  ["lost deletion reply", "delete"],
  ["original present", "confirm removal"],
  ["ambiguous removal", "confirm removal"],
  ["switch", "reauthenticate"],
  ["create pending", "create pending"],
  ["lost creation reply", "create"],
  ["missing ID", "create"],
  ["same ID", "create"],
  ["replacement created", "replacement created"],
  ["mismatch", "verify"],
  ["inactive replacement", "confirm replacement"],
  ["ambiguous replacement", "confirm replacement"],
])
  test("stop without retry on " + failure, async () => {
    const t = simulate(failure);
    if (lastStep === "confirm replacement")
      await assert.rejects(t.work, { code: "REPLACEMENT_UNCONFIRMED" });
    else if (lastStep === "confirm removal" || failure === "rejected deletion")
      await assert.rejects(t.work, { code: "REMOVAL_UNCONFIRMED" });
    else await assert.rejects(t.work);
    assert.deepEqual(
      t.events,
      relistSteps.slice(0, relistSteps.indexOf(lastStep) + 1),
    );
  });
test("background rejects foreign senders, closes failed helpers and never reuses incomplete page reads", async () => {
  let listener,
    removed = 0,
    opened = 0,
    reads = 0;
  const tab = {
    id: 1,
    windowId: 22,
    cookieStoreId: "firefox-default",
    url: "https://www.facebook.com/marketplace/you/selling/",
  };
  const noop = { addListener() {} };
  const browser = {
    runtime: {
      id: "test",
      onInstalled: noop,
      onMessage: {
        addListener(fn) {
          listener = fn;
        },
      },
      onConnect: noop,
    },
    storage: { local: { remove: async () => {} } },
    permissions: { contains: async () => true },
    tabs: {
      onActivated: noop,
      onRemoved: noop,
      onUpdated: noop,
      get: async (id) => {
        if (id === 2)
          return {
            ...tab,
            id,
            status: "complete",
            url: "https://www.facebook.com/marketplace/create/item",
          };
        return tab;
      },
      create: async ({ url, cookieStoreId, windowId }) => {
        opened++;
        return { id: 2, url, cookieStoreId, windowId };
      },
      remove: async () => {
        removed++;
      },
    },
    scripting: {
      executeScript: async ({ target }) =>
        target.tabId === 2
          ? [{ result: null }]
          : [
              {
                result: {
                  user: "4",
                  value: ++reads === 1 ? {} : { lsd: "ready" },
                },
              },
            ],
    },
    action: { onClicked: noop },
  };
  const env = harness({ browser });
  vm.runInContext(read("background.js"), env);
  const sender = { id: "test", frameId: 0, tab, url: tab.url };
  assert.ok(
    (await listener({ kind: "create", actor: "4" }, { ...sender, id: "other" }))
      .error,
  );
  assert.ok((await listener({ kind: "other", actor: "4" }, sender)).error);
  assert.equal(opened, 0);
  assert.ok((await listener({ kind: "create", actor: "4" }, sender)).error);
  assert.equal(removed, 1);
  assert.ok((await listener({ kind: "params", actor: "4" }, sender)).error);
  assert.equal(
    (await listener({ kind: "params", actor: "4" }, sender)).value.lsd,
    "ready",
  );
  assert.equal(reads, 2);
});
test("unverified status and delivery cannot advance to creation", () => {
  const a = item();
  for (const key of ["is_draft", "is_pending", "is_sold"]) delete a[key];
  assert.throws(() => r.validateDetails(a, a, "17", "4"), /active listing/);
  const b = item();
  delete b.delivery_types;
  assert.throws(() => r.validateDetails(b, b, "17", "4"), /delivery/);
});
test("single seller lock rejects simultaneous tabs and releases on disconnect", () => {
  let connected;
  const noop = { addListener() {} };
  const env = harness({
    browser: {
      runtime: {
        id: "test",
        onInstalled: noop,
        onMessage: noop,
        onConnect: {
          addListener(fn) {
            connected = fn;
          },
        },
      },
      storage: { local: { remove: async () => {} } },
      tabs: { onActivated: noop, onRemoved: noop, onUpdated: noop },
      action: { onClicked: noop },
    },
  });
  vm.runInContext(read("background.js"), env);
  const makePort = (id) => {
    const url = "https://www.facebook.com/marketplace/you/selling/";
    let done;
    const port = {
      name: "renew/4",
      sender: { id: "test", frameId: 0, tab: { id, url }, url },
      onDisconnect: {
        addListener(fn) {
          done = fn;
        },
      },
      disconnect() {
        this.closed = true;
        done?.();
      },
      postMessage(value) {
        this.reply = value;
      },
    };
    connected(port);
    return port;
  };
  const first = makePort(1);
  assert.equal(first.reply, "locked");
  assert.equal(makePort(2).closed, true);
  first.disconnect();
  assert.equal(makePort(3).reply, "locked");
});

test("startup is restricted to Selling on direct loads and in-page navigation", async () => {
  const manifest = JSON.parse(read("manifest.json"));
  const [script] = manifest.content_scripts;
  assert.equal(manifest.content_scripts.length, 1);
  assert.equal(script.run_at, "document_idle");
  const noop = { addListener() {} };
  let navigate,
    installed,
    click,
    loaded = false;
  const injections = [];
  const browser = {
    runtime: {
      getManifest: () => manifest,
      onInstalled: {
        addListener(fn) {
          installed = fn;
        },
      },
      onConnect: noop,
      onMessage: noop,
    },
    storage: { local: { remove: async () => {} } },
    action: {
      onClicked: {
        addListener(fn) {
          click = fn;
        },
      },
    },
    tabs: {
      query: async () => [
        {
          id: 3,
          url: "https://www.facebook.com/marketplace/you/selling/",
          cookieStoreId: "same",
          status: "complete",
        },
        {
          id: 4,
          url: "https://www.facebook.com/",
          cookieStoreId: "same",
          status: "complete",
        },
        {
          id: 5,
          url: "https://www.facebook.com/marketplace/you/selling/#renew-helper",
          cookieStoreId: "same",
          status: "complete",
        },
      ],
      update: async (id) =>
        (await browser.tabs.query()).find((t) => t.id === id),
      onActivated: noop,
      onRemoved: noop,
      onUpdated: {
        addListener(fn, filter) {
          assert.deepEqual([...filter.properties], ["url", "status"]);
          navigate = fn;
        },
      },
    },
    scripting: {
      executeScript: async (request) => {
        if (request.func) {
          assert.equal(request.world, "ISOLATED");
          return [{ result: loaded }];
        }
        injections.push(request);
        return [{ result: undefined }];
      },
    },
  };
  vm.runInContext(read("background.js"), harness({ browser }));
  for (const host of ["www.facebook.com", "web.facebook.com"]) {
    const origin = "https://" + host;
    for (const path of [
      "/",
      "/groups/",
      "/messages/",
      "/marketplace/",
      "/marketplace/item/12/",
      "/marketplace/create/item",
    ]) {
      const url = origin + path;
      assert.equal(
        script.matches.some((pattern) =>
          url.startsWith(pattern.replace(/\*$/, "")),
        ),
        false,
      );
      await navigate(3, { url }, { url, status: "complete" });
      // A script queued just before navigating away must not touch any page APIs.
      vm.runInContext(
        read("contentScript.js"),
        harness({ location: { href: url } }),
      );
    }
    for (const path of [
      "/marketplace/you/selling/?sort=price",
      "/marketplace/seller/listings",
    ]) {
      const url = origin + path;
      const tab = { url, status: "complete" };
      assert.ok(
        script.matches.some((pattern) =>
          url.startsWith(pattern.replace(/\*$/, "")),
        ),
      );
      await navigate(3, { url }, { ...tab, status: "loading" });
      await navigate(3, { url }, { ...tab, incognito: true });
      await navigate(3, { url }, { ...tab, url: origin + "/" });
      assert.equal(injections.length, 0);
      await navigate(3, { status: "complete" }, tab);
      assert.equal(
        injections.length,
        1,
        "early history change must recover on completion",
      );
      loaded = true;
      await navigate(3, { status: "complete" }, tab);
      assert.equal(injections.length, 1, "existing controller is reused");
      injections.pop();
      loaded = false;
      await navigate(3, { url }, tab);
      assert.equal(injections.length, 1);
      const { target, files } = injections.pop();
      assert.equal(target.tabId, 3);
      assert.deepEqual(Array.from(target.frameIds), [0]);
      assert.deepEqual(files, script.js);
    }
  }
  await installed();
  assert.deepEqual(
    injections.map((i) => i.target.tabId),
    [3],
  );
  await click({ id: 3, windowId: 1, cookieStoreId: "same" });
  assert.deepEqual(
    injections.map((i) => i.target.tabId),
    [3, 3],
  );
  loaded = true;
  await click({ id: 3, windowId: 1, cookieStoreId: "same" });
  assert.equal(injections.length, 2);
});

test("toolbar reuses Selling in the current container or opens a new tab", async () => {
  const noop = { addListener() {} };
  let click;
  const events = [];
  const url = "https://www.facebook.com/marketplace/you/selling/";
  const browser = {
    runtime: { onInstalled: noop, onConnect: noop, onMessage: noop },
    storage: { local: { remove: async () => {} } },
    tabs: {
      onActivated: noop,
      onRemoved: noop,
      onUpdated: noop,
      query: async ({ windowId }) => [
        { id: windowId, url, cookieStoreId: "same" },
      ],
      update: async (id, options) => events.push([id, options.active]),
      create: async ({ url, cookieStoreId, windowId }) =>
        events.push([url, cookieStoreId, windowId]),
    },
    action: {
      onClicked: {
        addListener(fn) {
          click = fn;
        },
      },
    },
  };
  vm.runInContext(read("background.js"), harness({ browser }));
  await click({ windowId: 7, cookieStoreId: "same" });
  await click({ windowId: 7, cookieStoreId: "other" });
  assert.deepEqual(events, [
    [7, true],
    [url, "other", 7],
  ]);
});

test("background checks video host permissions, length and MIME type, and never passes cookies to the CDN", async () => {
  const noop = { addListener() {} };
  let route, connect;
  const requests = [],
    grants = [];
  const browser = {
    runtime: {
      id: "test",
      onInstalled: noop,
      onConnect: {
        addListener(fn) {
          connect = fn;
        },
      },
      onMessage: {
        addListener(fn) {
          route = fn;
        },
      },
    },
    storage: { local: { remove: async () => {} } },
    permissions: {
      contains: async ({ origins }) => {
        grants.push(...origins);
        return true;
      },
    },
    tabs: { onActivated: noop, onRemoved: noop, onUpdated: noop },
    action: { onClicked: noop },
  };
  const fetch = async (url, init) => {
    requests.push(init);
    const name = new URL(url).pathname;
    return new Response("abc", {
      headers: {
        "content-type": name === "/bad" ? "text/html" : "video/mp4",
        "content-length":
          name === "/short"
            ? "8"
            : name === "/large"
              ? String(129 * 1024 * 1024)
              : "3",
      },
    });
  };
  vm.runInContext(read("background.js"), harness({ browser, fetch }));
  const url = "https://www.facebook.com/marketplace/you/selling/";
  const sender = { id: "test", frameId: 0, tab: { id: 1, url }, url };
  connect({ sender, name: "renew/4", onDisconnect: noop, postMessage() {} });
  const send = (url) => route({ kind: "video", actor: "4", url }, sender);
  assert.ok((await send("https://example.invalid/film")).error);
  assert.equal(requests.length, 0);
  for (const name of ["bad", "short", "large"])
    assert.ok((await send("https://s.fbcdn.net/" + name)).error);
  const { value } = await send("https://s.fbcdn.net/movie");
  assert.equal(await value.text(), "abc");
  assert.equal(value.type, "video/mp4");
  await route({ kind: "videoDone", actor: "4" }, sender);
  assert.deepEqual(grants, Array(4).fill("https://s.fbcdn.net/*"));
  assert.equal(requests.length, 4);
  for (const request of requests) {
    assert.equal(request.credentials, "omit");
    assert.equal(request.redirect, "error");
    assert.equal(request.referrerPolicy, "no-referrer");
  }
});

test("delivery • preserve local and shipping modes with exact rates, independent of case and order", () => {
  const a = {
    delivery_types: ["IN_PERSON", "SHIPPING_WITHOUT_CHECKOUT"],
    shipping_price: "12.50",
    shipping_label_price: "0.00",
    shipping_cost_option: "BUYER_PAID_SHIPPING",
    shipping_service_type: "STANDARD",
    shipping_profile: {
      is_enabled: false,
      fixed_cost_shipping_options: { nodes: [] },
    },
  };
  const b = {
    ...a,
    delivery_types: ["shipping_without_checkout", "in_person"],
    shipping_price: 12.5,
    shipping_offered: true,
    shipping_profile: null,
  };
  const value = payload(a, b);
  assert.deepEqual(
    [...value.delivery_types],
    b.delivery_types.map((mode) => mode.toUpperCase()),
  );
  assert.equal(value.shipping_offered, true);
  assert.equal(value.shipping_price, "12.5");
  assert.equal(value.shipping_service_type, "STANDARD");
  // Shipping arranged outside Marketplace can have the explicit Facebook
  // shipping flag disabled. Preserve it exactly instead of assuming checkout.
  assert.equal(
    payload(
      { ...a, shipping_offered: false },
      { ...b, shipping_offered: false },
    ).shipping_offered,
    false,
  );
  assert.equal(
    payload({ delivery_types: ["IN_PERSON", "in_person"] }).shipping_offered,
    false,
  );
  r.verifyInventoryRow(b, value);
  assert.throws(
    () =>
      r.verifyInventoryRow({ ...item(), ...a, shipping_price: "13" }, value),
    (e) => e.code === "SHIPPING_FIELD_CONFLICT",
  );
});

test("delivery • conflicts and output-only shipping profiles stop before any mutation", () => {
  const both = { delivery_types: ["IN_PERSON", "SHIPPING_WITHOUT_CHECKOUT"] };
  for (const [a, b, code] of [
    [both, {}, "DELIVERY_CONFLICT"],
    [
      { ...both, shipping_offered: true },
      { ...both, is_shipping_offered: false },
      "SHIPPING_FLAG_CONFLICT",
    ],
    [
      { ...both, shipping_price: "12.50" },
      { ...both, shipping_price: "12.51" },
      "SHIPPING_FIELD_CONFLICT",
    ],
    [
      both,
      { ...both, shipping_price: { amount: "12.50" } },
      "SHIPPING_FIELD_FORMAT",
    ],
    [
      both,
      { ...both, shipping_options_data: [{ private: "data" }] },
      "SHIPPING_OPTIONS",
    ],
    [
      both,
      {
        ...both,
        shipping_profile: {
          fixed_cost_shipping_options: { edges: [{ node: { rate: "12.50" } }] },
        },
      },
      "SHIPPING_PROFILE_OPTIONS",
    ],
    [
      { delivery_types: ["IN_PERSON", "NOT A MODE"] },
      both,
      "DELIVERY_MODE_UNSUPPORTED",
    ],
  ]) {
    assert.throws(
      () => payload(a, b),
      (e) => e.code === code,
    );
  }
});

test("delivery • additional matching item records cannot hide conflicting shipping terms", async () => {
  const a = {
    ...item(),
    delivery_types: ["IN_PERSON", "SHIPPING_WITHOUT_CHECKOUT"],
    shipping_price: "12",
  };
  const b = { ...a, shipping_price: "24" };
  const page = (await readItem([itemBlock(a), itemBlock(b)])).value;
  assert.equal(page.otherShipping.length, 1);
  assert.throws(
    () => r.payload(page, a, "17", "4"),
    (e) => e.code === "SHIPPING_FIELD_CONFLICT",
  );
});

test("delivery • preserve server-defined local modes with explicit disabled shipping", () => {
  const modes = ["IN_PERSON", "DOOR_PICKUP", "PUBLIC_MEETUP"];
  const a = {
    delivery_types: modes,
    shipping_offered: false,
    is_shipping_offered: false,
    shipping_profile: null,
  };
  const b = { delivery_types: [...modes].reverse(), shipping_profile: null };
  const value = payload(a, b);
  assert.deepEqual([...value.delivery_types], b.delivery_types);
  assert.equal(value.shipping_offered, false);
  r.verifyInventoryRow(
    { is_shipping_offered: false, delivery_types: modes },
    value,
  );
  assert.equal(payload({ delivery_types: modes }, b).shipping_offered, false);
  const extra = { delivery_types: [...modes, "CURBSIDE_COLLECTION"] };
  assert.throws(
    () => payload(extra, extra),
    (error) => error.code === "DELIVERY_FLAG_MISSING",
  );
  assert.equal(
    payload({ ...extra, shipping_offered: false }, extra).shipping_offered,
    false,
  );
  assert.throws(
    () => payload(a, { delivery_types: ["IN_PERSON", "PUBLIC_MEETUP"] }),
    (error) => error.code === "DELIVERY_CONFLICT",
  );
});

test("compatibility • numeric IDs, display photo subsets and dynamic attribute IDs", async () => {
  const a = {
    ...item(),
    id: 17,
    seller: { id: 4 },
    listing_photos: [{ id: 111 }],
    location: { latitude: "0.0", longitude: "0" },
    attribute_data: [
      { attribute_type: "DYNAMIC", attribute_id: 20, attribute_value_id: 98 },
    ],
  };
  const b = {
    ...item(),
    id: 17,
    seller: { id: 4 },
    attribute_data: [
      {
        attribute_type: "DYNAMIC",
        attribute_id: "20",
        attribute_value_id: "98",
      },
    ],
  };
  const value = r.payload(
    { __typename: "MarketplaceForSaleItemProductDetailsPage", target: a },
    b,
    "17",
    "4",
  );
  assert.deepEqual([...value.photo_ids], ["111", "112"]);
  assert.equal(
    JSON.parse(value.attribute_data_json).vt_attributes_normalized["20"],
    "98",
  );
  assert.equal(
    (
      await r.inventory(
        async () => ({
          edges: [{ node: { first_listing: a } }],
          info: { has_next_page: false },
        }),
        "4",
      )
    )[0].id,
    "17",
  );
  const page = await readItem([itemBlock(a), itemBlock(b)]);
  assert.ok(page.value);
  assert.throws(
    () =>
      r.payload(
        {
          __typename: "MarketplaceForSaleItemProductDetailsPage",
          target: { ...a, listing_photos: [{ id: "113" }] },
        },
        b,
        "17",
        "4",
      ),
    /Media count or order differs/,
  );
});

test("compatibility • recognize explicit multipart results and reject contradictory response parts", () => {
  const parts = [
    { data: {} },
    { data: { listing: { id: "17" } } },
    { data: { listing: { sku: "12" } } },
  ];
  const data = r.operationData(parts, "listing");
  assert.equal(data.id, "17");
  assert.equal(data.sku, "12");
  assert.throws(
    () =>
      r.operationData(
        [...parts, { data: { listing: { id: "18" } } }],
        "listing",
      ),
    (error) => error.code === "GRAPHQL_RESULT_CONFLICT",
  );
  assert.equal(
    r.variables(
      { edit: { variables: { listingId: 17, is_edit: true } } },
      "edit",
      "17",
    ).listingId,
    "17",
  );
  assert.equal(
    r.deletionStatus({ marketplace_listing_delete: { success: true } }, "17"),
    "acknowledged",
  );
  assert.equal(
    r.deletionStatus(
      { marketplace_listing_delete: { success: true, for_sale_item_id: "18" } },
      "17",
    ),
    "unconfirmed",
  );
  assert.equal(
    r.deletionStatus(
      { marketplace_listing_delete: { deleted_listing_id: 17 } },
      "17",
    ),
    "confirmed",
  );
});

test("removal always needs independent Selling evidence, including matching IDs and opaque replies", async () => {
  for (const [data, expectedStatus] of [
    [{}, "inconclusive"],
    [null, "inconclusive"],
    [{ marketplace_listing_delete: null }, "inconclusive"],
    [
      { marketplace_listing_delete: { client_mutation_id: "-1" } },
      "inconclusive",
    ],
    [
      { marketplace_for_sale_item_delete: { for_sale_item_id: 17 } },
      "inconclusive",
    ],
    [{ for_sale_item_delete: true }, "acknowledged"],
    [{ renamed_response: { result: "done" } }, "inconclusive"],
    [{ marketplace_listing_delete: { success: true } }, "acknowledged"],
    [{ marketplace_listing_delete: { deleted_listing_id: "17" } }, "confirmed"],
  ]) {
    for (const confirmed of [true, false]) {
      const events = [];
      const op = r.replace(
        "17",
        { title: "Test" },
        {
          assertCurrent: async () => {},
          backup: async () => true,
          recheck: async () => events.push("recheck"),
          checkpoint: async (stage) => events.push(stage),
          remove: async () => {
            events.push("delete");
            return r.deletionData([{ data: {} }, { data }]);
          },
          reportRemoval: (status) => events.push(status),
          confirmRemoval: async (original) => {
            events.push("check " + original);
            return confirmed;
          },
          create: async () => {
            events.push("create");
            return "18";
          },
          verify: async () => ({ title: "Test" }),
          confirmReplacement: async (original, replacement) => {
            events.push("check " + original + " and " + replacement);
            return true;
          },
        },
      );
      if (confirmed) assert.equal(await op, "18");
      else
        await assert.rejects(
          op,
          (error) => error.code === "REMOVAL_UNCONFIRMED",
        );
      assert.deepEqual(events, [
        "recheck",
        "removal pending",
        "delete",
        expectedStatus,
        "check 17",
        ...(confirmed
          ? [
              "create pending",
              "create",
              "replacement created",
              "check 17 and 18",
              "complete",
            ]
          : []),
      ]);
    }
  }
});

test("removal cannot override explicit failures or contradictory deleted IDs", () => {
  for (const data of [
    { marketplace_listing_delete: false },
    { marketplace_listing_delete: { success: false } },
    { renamed_delete: { errors: [{ message: "rejected" }] } },
    { renamed_delete: { success: false } },
    { renamed_delete: { deleted_item_id: "18" } },
    { for_sale_item_delete: { success: true, deleted_listing_id: "18" } },
    { for_sale_item_delete: {}, marketplace_listing_delete: {} },
  ]) {
    assert.equal(
      r.deletionStatus(r.deletionData([{ data }]), "17"),
      "unconfirmed",
    );
  }
  assert.throws(
    () =>
      r.deletionData([
        { data: { for_sale_item_delete: { deleted_item_id: "17" } } },
        { data: { for_sale_item_delete: { deleted_item_id: "18" } } },
      ]),
    (error) => error.code === "GRAPHQL_RESULT_CONFLICT",
  );
});
