import { execFileSync } from "node:child_process";
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { firefox } from "playwright";
import { listing, marketplace } from "./marketplace.mjs";

let browser;
before(async () => {
  browser = await firefox.launch();
});
after(async () => {
  await browser?.close();
});

const pair = () => [listing("12", "Bicycle", 30), listing("14", "Table", 2)];
const checkpoint = (page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem("renew.pending.99")));
const dialog = (page) => page.locator("dialog.renew-modal");
const button = (page, name) =>
  dialog(page).getByRole("button", { name, exact: true });
async function confirm(page) {
  await page.locator("#mrf-select-all").click();
  await page.locator("#mrf-relist-btn").click();
  await button(page, "Relist Selected").click();
}
async function reloadStopped(page) {
  await checkStopped(page);
  const reload = button(page, "Reload Page");
  assert.equal(await button(page, "OK").count(), 0);
  await reload.evaluate((el) => el.click());
  assert.ok(await reload.isVisible());
  await Promise.all([page.waitForEvent("load"), reload.click()]);
}
async function result(page) {
  await button(page, "OK")
    .or(button(page, "Reload Page"))
    .waitFor({ timeout: 30000 });
  return dialog(page).innerText();
}
// A failed preflight should fail the test instead of leaving a request gate
// open indefinitely while Firefox waits for the next action.
async function waitForRequest(signal) {
  let timer;
  try {
    await Promise.race([
      signal.promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Error("Expected request was never sent")),
          15000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function checkOutside(page) {
  const point = await page.locator("#outside").boundingBox();
  await page.mouse.click(point.x + 5, point.y + 5);
  await page.keyboard.press("Tab");
  assert.deepEqual(
    await page.evaluate(() => [
      window.fixture.clicks,
      document.activeElement?.id === "outside",
      document.documentElement.style.overflow,
      document.querySelector("dialog").matches(":modal"),
    ]),
    [0, false, "hidden", true],
  );
}

test("Firefox • paginated inventory, age buttons, badges, bulk selection and recycled cards", async (t) => {
  const { page, writes } = await marketplace(t, browser, { items: pair() });
  const selected = () => page.textContent("#mrf-sel-count");
  assert.equal(
    await page.locator("#mrf-stale-days").evaluate((el) => el.tagName),
    "SPAN",
  );
  assert.equal(await page.locator("#mrf-stale-picker input").count(), 0);
  assert.equal(await page.textContent(".mrf-age.stale"), "30d");
  assert.equal(await page.evaluate(() => window.fixture.badge), "1");
  await page.click("#mrf-stale-inc");
  assert.equal(await page.textContent("#mrf-stale-days"), "31");
  assert.equal(await page.textContent("#mrf-stale-count"), "0");
  await page.click("#mrf-stale-dec");
  await page.click("#mrf-stale-btn");
  assert.equal(await selected(), "1");
  assert.equal(
    await page.getAttribute(".mrf-pick-btn", "aria-pressed"),
    "true",
  );
  await page.locator("main a").evaluate((a) => {
    a.href = "/marketplace/item/14/";
  });
  await page.locator('.mrf-pick-btn[aria-pressed="false"]').waitFor();
  assert.equal(await page.textContent(".mrf-age"), "2d");
  await page.click(".mrf-pick-btn");
  assert.equal(await selected(), "2");
  await page.click("#mrf-deselect-all");
  assert.equal(await selected(), "0");
  assert.ok(await page.isDisabled("#mrf-relist-btn"));
  await page.click("#mrf-select-all");
  assert.equal(await selected(), "2");
  assert.deepEqual(writes, []);
});

test("Firefox • theme changes and navigation remove inactive controls", async (t) => {
  const { page } = await marketplace(t, browser);
  await page.locator('html[data-mrf-theme="dark"]').waitFor();
  await page.evaluate(() => {
    document.documentElement.className = "__fb-light-mode";
  });
  await page.locator('html[data-mrf-theme="light"]').waitFor();
  await page.evaluate(() => {
    history.pushState({}, "", "/marketplace/");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  assert.equal(
    await page
      .locator(".mrf-panel, .mrf-pick-btn, .mrf-age, html[data-mrf-theme]")
      .count(),
    0,
  );
  await page.goBack();
  await page.locator(".mrf-pick-btn").waitFor();
  assert.equal(await page.locator(".mrf-panel").count(), 1);
});

test("Firefox • the entire toolbox header toggles without losing selection or refetching inventory", async (t) => {
  const site = await marketplace(t, browser, { items: pair() });
  const { page } = site;
  const header = page.locator(".mrf-panel-head");
  const body = page.locator("#mrf-panel-relist");
  await page.click("#mrf-select-all");
  await header.locator(".mrf-version").click();
  assert.equal(await header.getAttribute("aria-expanded"), "false");
  assert.ok(await body.isHidden());
  await header.press("Enter");
  assert.ok(await body.isVisible());
  await header.locator(".mrf-brand-name").click();
  assert.ok(await body.isHidden());
  await header.click({ position: { x: 162, y: 12 } });
  assert.equal(await page.textContent("#mrf-sel-count"), "2");
  assert.equal(site.inventoryPages, 2);
  assert.deepEqual(site.writes, []);
});

test("Firefox • a quick Selling revisit reuses the panel inventory but confirmation checks fresh inventory", async (t) => {
  const site = await marketplace(t, browser);
  const { page } = site;
  await page.evaluate(() => {
    history.pushState({}, "", "/marketplace/");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await page.goBack();
  await page.locator(".mrf-pick-btn").waitFor();
  assert.equal(site.inventoryPages, 1);
  site.items.delete("12");
  await confirm(page);
  assert.match(await result(page), /no longer active/);
  assert.equal(site.inventoryPages, 2);
  await page.keyboard.press("Escape");
  await page
    .locator(".mrf-pick-loading:has-text('No active listings')")
    .waitFor();
  assert.equal(site.inventoryPages, 2);
  assert.deepEqual(site.writes, []);
});

test("Firefox • setup supports content scripts without URLSearchParams keys", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: [withVideo()],
  });
  await page.evaluate(() => {
    Object.defineProperty(URLSearchParams.prototype, "keys", {
      value: undefined,
    });
  });
  await confirm(page);
  await checkCompleted(page, 1);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
});

test("Firefox • replacing the panel and listings does not restart the inventory scan", async (t) => {
  const site = await marketplace(t, browser);
  const { page } = site;
  await page.click(".mrf-pick-btn");
  await page.evaluate(() => {
    document.querySelector(".mrf-panel").remove();
    document.querySelector("main").remove();
  });
  await page.locator(".mrf-panel").waitFor();
  assert.equal(await page.textContent("#mrf-sel-count"), "1");
  await page.evaluate(() => {
    const main = document.createElement("main");
    const link = document.createElement("a");
    link.href = "/marketplace/item/12/";
    link.append(document.createElement("img"));
    main.append(link);
    document.body.append(main);
  });
  await page.locator(".mrf-pick-btn").waitFor();
  assert.equal(
    await page.getAttribute(".mrf-pick-btn", "aria-pressed"),
    "true",
  );
  assert.equal(site.inventoryPages, 1);
  assert.deepEqual(site.writes, []);
});

test("Firefox • a URL-only transition to the feed removes the Selling UI", async (t) => {
  const site = await marketplace(t, browser);
  const { page } = site;
  await page.evaluate(() => history.pushState({}, "", "/"));
  await page.locator(".mrf-panel").waitFor({ state: "detached" });
  assert.equal(
    await page
      .locator(
        '.mrf-pick-btn, .mrf-age, html[data-mrf-theme], link[href*="overlay.css"]',
      )
      .count(),
    0,
  );
  await page.click("#outside");
  assert.equal(await page.evaluate(() => window.fixture.clicks), 1);
  assert.equal(site.inventoryPages, 1);
  assert.deepEqual(site.writes, []);
});

test("Firefox • cancellation, synthetic click rejection, pointer isolation and scroll restoration", async (t) => {
  const { page, writes } = await marketplace(t, browser);
  await page.click(".mrf-pick-btn");
  await page.locator("#mrf-relist-btn").evaluate((btn) => btn.click());
  assert.equal(await dialog(page).count(), 0);
  await page.click("#mrf-relist-btn");
  await button(page, "Cancel").waitFor();
  assert.equal(
    await dialog(page).locator("h2").textContent(),
    "Relist 1 Listing?",
  );
  assert.equal(
    await dialog(page).getByRole("listitem").textContent(),
    "Bicycle",
  );
  await button(page, "Relist Selected").evaluate((btn) => btn.click());
  await checkOutside(page);
  await page.keyboard.press("Escape");
  await dialog(page).waitFor({ state: "detached" });
  assert.equal(
    await page.evaluate(() => document.documentElement.style.overflow),
    "",
  );
  await page.click("#outside");
  assert.equal(await page.evaluate(() => window.fixture.clicks), 1);
  assert.deepEqual(writes, []);
});

test("Firefox • confirmation numbers smaller single-line titles without listing IDs", async (t) => {
  const items = Array.from({ length: 9 }, (_, i) =>
    listing(
      "181115855046256" + i,
      "Vintage <Model> Sailboat & Stand\n" + "Fully assembled ".repeat(6) + i,
      30,
    ),
  );
  const { page, writes } = await marketplace(t, browser, { items });
  await page.addStyleTag({
    content:
      "ol, li { list-style: none; font-size: 16px } li span { white-space: normal }",
  });
  await page.click("#mrf-select-all");
  await page.click("#mrf-relist-btn");
  const list = dialog(page).getByRole("list", { name: "Selected Listings" });
  await list.waitFor();
  assert.equal(
    await dialog(page).locator("h2").textContent(),
    "Relist 9 Listings?",
  );
  const rows = list.getByRole("listitem");
  assert.deepEqual(
    await rows.allTextContents(),
    items.map((item) => item.marketplace_listing_title),
  );
  assert.doesNotMatch(await dialog(page).innerText(), /181115855046256\d/);
  assert.equal(await list.evaluate((el) => el.tagName), "OL");
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 640 });
    assert.ok(
      await list.evaluate(
        (el) =>
          el.scrollHeight > el.clientHeight &&
          el.scrollWidth === el.clientWidth,
      ),
    );
    assert.ok(
      await rows.evaluateAll((entries) =>
        entries.every((row) => {
          const title = row.querySelector(".renew-confirm-title");
          const style = getComputedStyle(title);
          return (
            getComputedStyle(row).display === "list-item" &&
            getComputedStyle(row).listStyleType === "decimal" &&
            title.title === title.textContent &&
            style.fontSize === "13px" &&
            style.whiteSpace === "nowrap" &&
            style.textOverflow === "ellipsis" &&
            title.scrollWidth > title.clientWidth &&
            title.clientWidth > 0 &&
            title.clientHeight <= Math.ceil(parseFloat(style.lineHeight))
          );
        }),
      ),
    );
  }
  await button(page, "Cancel").click();
  await dialog(page).waitFor({ state: "detached" });
  assert.deepEqual(writes, []);
});

async function checkFinalLayout(page) {
  const modal = dialog(page);
  const layout = await modal.evaluate((el) => {
    const actions = el.querySelector(".renew-actions");
    return [
      getComputedStyle(el).rowGap,
      getComputedStyle(actions).display,
      actions === el.lastElementChild,
      new Set(
        Array.from(actions.children, (btn) =>
          Math.round(btn.getBoundingClientRect().width),
        ),
      ).size,
    ];
  });
  assert.deepEqual(layout, ["16px", "grid", true, 1]);
  assert.ok(await modal.locator(".renew-tracker").isHidden());
}

async function checkStopped(page) {
  await checkFinalLayout(page);
  const modal = dialog(page);
  assert.ok(await modal.locator(".renew-tracker").isHidden());
  assert.equal(await modal.getByRole("progressbar").count(), 0);
  assert.doesNotMatch(
    await modal.innerText(),
    /Step \d+ of \d+|Listing \d+ of \d+/,
  );
  assert.ok(await modal.locator(".renew-diagnostics summary").isVisible());
}

async function trackerValues(page) {
  const progress = dialog(page).getByRole("progressbar");
  const label = dialog(page).locator(".renew-listing-counter");
  assert.match(await label.innerText(), /^Listing [1-9]\d* of [1-9]\d*$/);
  assert.equal(
    await label.evaluate((el) =>
      el.nextElementSibling?.matches(".renew-batch-progress"),
    ),
    true,
  );
  assert.doesNotMatch(
    await dialog(page).innerText(),
    /\b\d+ of \d+ (?:completed|verified|listings?)\b/i,
  );
  assert.equal(await progress.count(), 2);
  assert.ok(await progress.first().isVisible());
  assert.ok(await progress.last().isVisible());
  const geometry = await dialog(page).evaluate((modal) => {
    const style = getComputedStyle(modal);
    const width =
      modal.clientWidth -
      parseFloat(style.paddingLeft) -
      parseFloat(style.paddingRight);
    return Array.from(modal.querySelectorAll(".renew-track-row")).map(
      (row) => ({
        width,
        barWidth: row.querySelector("progress").getBoundingClientRect().width,
        labelAlign: getComputedStyle(row.querySelector(".renew-track-labels"))
          .textAlign,
      }),
    );
  });
  assert.equal(geometry.length, 2);
  for (const row of geometry) {
    assert.ok(
      Math.abs(row.width - row.barWidth) <= 2,
      "Progress bar must fill the dialog content width",
    );
    assert.equal(row.labelAlign, "left");
  }
  return progress.evaluateAll((bars) =>
    bars.map((bar) => [bar.value, bar.max]),
  );
}

test("Firefox • successful batch locks the page, removes each original before creating, verifies price and media", async (t) => {
  const first = Promise.withResolvers(),
    second = Promise.withResolvers();
  const firstCreate = Promise.withResolvers(),
    secondCreate = Promise.withResolvers();
  let requests = 0;
  const { page, writes, reads, creates, items } = await marketplace(
    t,
    browser,
    {
      items: pair(),
      beforeCreate: () => {
        if (++requests === 1) {
          firstCreate.resolve();
          return first.promise;
        }
        secondCreate.resolve();
        return second.promise;
      },
    },
  );
  try {
    await page.locator("#mrf-select-all").click();
    await page.locator("#mrf-relist-btn").click();
    assert.equal(await dialog(page).getByRole("progressbar").count(), 0);
    await button(page, "Relist Selected").click();
    await waitForRequest(firstCreate);
    assert.deepEqual(writes, ["delete 14", "create 14"]);
    assert.equal(items.has("14"), false);
    assert.equal(items.has("12"), true);
    assert.equal((await checkpoint(page)).stage, "create pending");
    await dialog(page)
      .getByText("Step 4 of 5: Creating the refreshed listing…", {
        exact: true,
      })
      .waitFor();
    assert.deepEqual(await trackerValues(page), [
      [0, 2],
      [3, 5],
    ]);
    assert.match(
      await dialog(page).innerText(),
      /Step 4 of 5: Creating the refreshed listing/,
    );
    const title = dialog(page).locator(".renew-current-title");
    const bar = dialog(page).locator(".renew-batch-progress");
    assert.equal(
      await dialog(page).locator("h2").textContent(),
      "Relisting in Progress:",
    );
    assert.equal(await title.textContent(), "Table");
    assert.equal(
      await dialog(page).locator(".renew-listing-counter").textContent(),
      "Listing 1 of 2",
    );
    assert.equal(await dialog(page).locator("p").isVisible(), false);
    assert.equal(await bar.getAttribute("aria-valuetext"), "0 of 2 completed");
    await checkOutside(page);
    await page.keyboard.press("Escape");
    assert.ok(await dialog(page).isVisible());
    first.resolve();
    await waitForRequest(secondCreate);
    assert.deepEqual(await trackerValues(page), [
      [1, 2],
      [3, 5],
    ]);
    assert.equal(await title.textContent(), "Bicycle");
    assert.equal(
      await dialog(page).locator(".renew-listing-counter").textContent(),
      "Listing 2 of 2",
    );
    assert.equal(await bar.getAttribute("aria-valuetext"), "1 of 2 completed");
  } finally {
    first.resolve();
    second.resolve();
  }
  await checkCompleted(page, 2);
  await checkResults(page, [
    ["Table", true],
    ["Bicycle", true],
  ]);
  assert.equal(
    await dialog(page).locator("h2").textContent(),
    "Relisting Completed:",
  );
  assert.deepEqual(writes, [
    "delete 14",
    "create 14",
    "delete 12",
    "create 12",
  ]);
  assert.deepEqual(reads, ["14", "14", "100", "12", "12", "101"]);
  assert.deepEqual([...items.keys()], ["100", "101"]);
  assert.deepEqual(
    creates.map((row) => row.title),
    ["Table", "Bicycle"],
  );
  for (const row of creates) {
    assert.deepEqual(row.item_price, { currency: "USD", price: "95" });
    assert.deepEqual(row.photo_ids, ["45", "46"]);
  }
  assert.equal(await checkpoint(page), null);
  assert.equal(await page.evaluate(() => window.fixture.helpers.length), 0);
  await Promise.all([
    page.waitForEvent("load"),
    button(page, "Reload Page").click(),
  ]);
  assert.equal(
    await page.evaluate(() => document.documentElement.style.overflow),
    "",
  );
});

test("Firefox • a two-item 1.0.3 batch preserves editor-only fields and rechecks each copy", async (t) => {
  const items = pair().map((row, i) => ({
    ...row,
    sku: String(i + 1),
    marketplace_listing_virtual_taxonomy_category: { id: "84" + i },
    marketplace_hashtags: { nodes: [{ tag_name: "Local" }] },
    redacted_description: "Pickup only\r\nSize " + i,
    shipping_offered: false,
  }));
  const site = await marketplace(t, browser, {
    items,
    // Item and editor responses come from separate reads. Reproduce a
    // display placeholder and a string-wrapped, differently formatted value.
    itemPage: ({ __typename, target }) => ({
      marketplace_product_details_page: {
        __typename,
        target: {
          ...target,
          marketplace_listing_title: {
            text: target.marketplace_listing_title + " ",
          },
          redacted_description: {
            text: target.redacted_description.replaceAll("\r\n", "\n"),
          },
          sku: "",
          marketplace_listing_category_id: Number(
            target.marketplace_listing_category_id,
          ),
          marketplace_listing_virtual_taxonomy_category: null,
          marketplace_hashtags: { nodes: [] },
          delivery_types: [],
        },
      },
    }),
  });
  await confirm(site.page);
  await checkCompleted(site.page, 2);
  assert.deepEqual(site.writes, [
    "delete 14",
    "create 14",
    "delete 12",
    "create 12",
  ]);
  assert.deepEqual(site.reads, ["14", "14", "100", "12", "12", "101"]);
  assert.equal(site.composerReads, 6);
  assert.deepEqual(site.rendered, []);
  for (const [i, row] of items.entries()) {
    const submitted = site.creates.find(
      (value) => value.title === row.marketplace_listing_title,
    );
    assert.equal(submitted.sku, row.sku);
    assert.equal(submitted.description, row.redacted_description);
    assert.equal(submitted.category_id, "84" + i);
    assert.deepEqual(submitted.product_hashtag_names, ["Local"]);
    assert.deepEqual(submitted.photo_ids, ["45", "46"]);
    assert.equal(
      submitted.hidden_from_friends_visibility,
      "HIDDEN_FROM_FRIENDS",
    );
  }
  assert.equal(await checkpoint(site.page), null);
});

async function checkCompleted(page, count) {
  const text = await result(page);
  assert.match(text, /Relisting Completed:/);
  await checkFinalLayout(page);
  assert.doesNotMatch(text, /listings? verified|Selling will refresh/i);
  assert.equal(await dialog(page).getByRole("progressbar").count(), 0);
  assert.ok(await dialog(page).locator(".renew-tracker").isHidden());
  assert.equal(await dialog(page).getByRole("button").count(), 1);
  assert.ok(await button(page, "Reload Page").isVisible());
  assert.equal(await button(page, "OK").count(), 0);
  assert.equal(
    await dialog(page).getByRole("img", { name: "Verified" }).count(),
    count,
  );
}
async function checkResults(page, expected) {
  const modal = dialog(page);
  const list = modal.getByRole("list", { name: "Listing Results" });
  assert.deepEqual(
    await list.getByRole("listitem").evaluateAll((rows) =>
      rows.map((row) => {
        const icon = row.firstElementChild;
        return [
          row.querySelector(".renew-confirm-title").textContent,
          icon.getAttribute("aria-label"),
          getComputedStyle(icon).color,
        ];
      }),
    ),
    expected.map(([name, verified]) => [
      name,
      verified ? "Verified" : "Failed",
      verified ? "rgb(114, 182, 255)" : "rgb(255, 135, 128)",
    ]),
  );
  if (expected.every(([, verified]) => verified)) {
    assert.ok(await modal.locator("h2 .renew-check").isVisible());
    assert.equal(
      await modal.evaluate((el) => getComputedStyle(el).borderTopColor),
      "rgb(114, 182, 255)",
    );
  }
}

async function failureSummary(page) {
  await dialog(page)
    .getByRole("heading", {
      name: "Relisting Completed with Errors:",
      exact: true,
    })
    .waitFor({ timeout: 30000 });
  const modal = dialog(page);
  assert.equal(await modal.locator("h2 .renew-check").count(), 0);
  assert.ok(await modal.locator("h2 .renew-stopped-icon").isVisible());
  assert.deepEqual(
    await modal.evaluate((el) => [
      getComputedStyle(el).borderTopColor,
      getComputedStyle(el.querySelector("h2")).color,
      getComputedStyle(el.querySelector("h2 svg path")).fill,
    ]),
    Array(3).fill("rgb(255, 153, 61)"),
  );
  await checkFinalLayout(page);
  assert.ok(await dialog(page).locator("p").isHidden());
  assert.ok(
    await dialog(page)
      .getByRole("list", { name: "Listing Results" })
      .isVisible(),
  );
  assert.ok(
    await dialog(page).locator(".renew-diagnostics summary").isVisible(),
  );
  assert.doesNotMatch(
    await dialog(page).innerText(),
    /skipped before deletion|Review the failed listings below|of \d+ verified/i,
  );
  assert.ok(await button(page, "Reload Page").isVisible());
  assert.ok(await button(page, "Retry Failed").isVisible());
  assert.equal(await button(page, "Cancel").count(), 0);
  return dialog(page).innerText();
}

async function confirmFailedOnly(page, names) {
  const retry = button(page, "Retry Failed");
  // A synthetic page event cannot approve any retry.
  await retry.evaluate((button) => button.click());
  assert.ok(await retry.isVisible());
  await retry.click();
  await button(page, "Relist Selected").waitFor({ timeout: 15000 });
  assert.deepEqual(
    await dialog(page)
      .getByRole("list", { name: "Selected Listings" })
      .getByRole("listitem")
      .allTextContents(),
    names,
  );
}

test("Firefox • all failed originals and their field conflicts are reported again on explicit retry", async (t) => {
  const edit = {};
  const { page, writes, reads } = await marketplace(t, browser, {
    items: pair().map((item) => ({ ...item, sku: "007" })),
    edit,
  });
  for (const [key, badValue, field] of [
    ["sku", "7", "SKU"],
    ["marketplace_listing_title", "Different item", "title"],
    ["redacted_description", "Different condition", "description"],
    ["marketplace_listing_category_id", "19", "category"],
  ]) {
    edit[key] = badValue;
    const offset = reads.length;
    if (key === "sku") await confirm(page);
    else await button(page, "Relist Selected").click();
    const message = await failureSummary(page);
    assert.ok(message.includes("disagree on the " + field + "."), message);
    assert.match(message, /Table/);
    assert.match(message, /Bicycle/);
    assert.deepEqual(reads.slice(offset), ["14", "12"]);
    assert.deepEqual(writes, []);
    assert.equal(await checkpoint(page), null);
    delete edit[key];
    await confirmFailedOnly(page, ["Table", "Bicycle"]);
    assert.deepEqual(writes, []);
  }
  await button(page, "Cancel").click();
  await dialog(page).waitFor({ state: "detached" });
  assert.deepEqual(writes, []);
});

test("Firefox • skip photo and detail failures around a verified listing and retry only those failures", async (t) => {
  let conflicting = true;
  const { page, writes, items, creates } = await marketplace(t, browser, {
    items: [...pair(), listing("16", "Chair", 10)],
    photoFailure: 1,
    editor: (row) =>
      conflicting && row.id === "12"
        ? { ...row, redacted_description: "private editor change" }
        : row,
  });
  await confirm(page);
  const summary = await failureSummary(page);
  assert.match(summary, /Table/);
  await checkResults(page, [
    ["Table", false],
    ["Chair", true],
    ["Bicycle", false],
  ]);
  assert.match(summary, /backup photo/i);
  assert.match(summary, /Bicycle/);
  assert.match(summary, /disagree on the description/);
  assert.doesNotMatch(summary, /private editor change/);
  const log = await diagnosticLog(page);
  assert.match(log, /1 of 3 verified. 2 skipped before deletion/);
  assert.match(log, /Listing 1 — Backing up listing details and media/);
  assert.match(log, /Listing 3 — Checking listing details/);
  assert.doesNotMatch(log, /Table|Bicycle|Chair|private editor change/);
  assert.equal(await checkpoint(page), null);
  assert.equal(await savedListing(page), null);
  assert.ok(items.has("14") && items.has("12") && !items.has("16"));
  assert.deepEqual(writes, ["delete 16", "create 16"]);
  conflicting = false;
  await confirmFailedOnly(page, ["Table", "Bicycle"]);
  assert.deepEqual(writes, ["delete 16", "create 16"]);
  await button(page, "Relist Selected").click();
  await checkCompleted(page, 2);
  assert.deepEqual(writes, [
    "delete 16",
    "create 16",
    "delete 14",
    "create 14",
    "delete 12",
    "create 12",
  ]);
  assert.deepEqual(
    creates.map((data) => data.title),
    ["Chair", "Table", "Bicycle"],
  );
  assert.equal(await checkpoint(page), null);
  assert.equal(await savedListing(page), null);
});

const uploaderRoutes = {
  source: "MARKETPLACE",
  start_uri: "https://upload.facebook.com/start",
  receive_uri: "https://upload.facebook.com/receive",
};
const badVideoRoute = "https://untrusted.invalid/receive?lsd=private-value";

test("Firefox • a video setup failure leaves just the skipped original selected after dismissing the summary", async (t) => {
  const badConfig = { ...uploaderRoutes, receive_uri: badVideoRoute };
  const { page, writes, items } = await marketplace(t, browser, {
    items: [
      ...pair(),
      {
        ...withVideo(),
        id: "16",
        creation_time: listing("16", "Video", 10).creation_time,
      },
    ],
    videoConfig: badConfig,
    liveVideoConfig: badConfig,
  });
  await confirm(page);
  const summary = await failureSummary(page);
  assert.match(summary, /Video/);
  assert.match(summary, /upload host/);
  assert.deepEqual(writes, [
    "delete 14",
    "create 14",
    "delete 12",
    "create 12",
  ]);
  assert.ok(items.has("16"));
  assert.equal(await checkpoint(page), null);
  assert.equal(await savedListing(page), null);
  await page.keyboard.press("Escape");
  await dialog(page).waitFor({ state: "detached" });
  await page.locator("#mrf-relist-btn:enabled").waitFor();
  assert.equal(await page.textContent("#mrf-sel-count"), "1");
  await page.click("#mrf-relist-btn");
  await button(page, "Relist Selected").waitFor();
  assert.deepEqual(await dialog(page).getByRole("listitem").allTextContents(), [
    "Video",
  ]);
  await button(page, "Cancel").click();
  assert.deepEqual(writes, [
    "delete 14",
    "create 14",
    "delete 12",
    "create 12",
  ]);
});

test("Firefox • an unused backup after a failed original recheck does not block the next listing", async (t) => {
  let checks = 0;
  const { page, items, writes } = await marketplace(t, browser, {
    items: pair(),
    editor: (row) =>
      row.id === "14" && ++checks === 2 ? { ...row, sku: "changed" } : row,
  });
  await confirm(page);
  const summary = await failureSummary(page);
  assert.match(summary, /Table/);
  assert.match(summary, /Original changed during relisting/);
  assert.equal(checks, 2);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.ok(items.has("14") && !items.has("12"));
  assert.equal(await savedListing(page), null);
  assert.equal(await checkpoint(page), null);
  await confirmFailedOnly(page, ["Table"]);
  await button(page, "Cancel").click();
  await dialog(page).waitFor({ state: "detached" });
  assert.deepEqual(writes, ["delete 12", "create 12"]);
});

test("Firefox • a failed checkpoint acknowledgment before deletion releases only the unused backup", async (t) => {
  const { page, writes, items } = await marketplace(t, browser, {
    items: pair(),
  });
  await page.evaluate(() => {
    const local = window.browser.storage.local;
    const set = local.set;
    local.set = async (data) => {
      await set(data);
      const record = data["renew.pending.99"];
      if (record?.stage === "removal pending" && record.original === "14")
        throw Error("Lost checkpoint acknowledgment.");
    };
  });
  await confirm(page);
  const summary = await failureSummary(page);
  assert.match(summary, /Table/);
  assert.match(summary, /Lost checkpoint acknowledgment/);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.ok(items.has("14") && !items.has("12"));
  assert.equal(await checkpoint(page), null);
  assert.equal(await savedListing(page), null);
});

test("Firefox • a later create failure preserves the earlier skip and blocks a batch retry", async (t) => {
  const { page, writes, items } = await marketplace(t, browser, {
    items: [...pair(), listing("16", "Chair", 10)],
    editor: (row) =>
      row.id === "14" ? { ...row, redacted_description: "changed" } : row,
    createStatus: 500,
  });
  await confirm(page);
  const message = await result(page);
  assert.match(message, /HTTP 500/);
  assert.match(message, /Table/);
  assert.match(message, /disagree on the description/);
  assert.equal(await button(page, "Retry Failed").count(), 0);
  assert.equal(await button(page, "Retry Creation").count(), 1);
  assert.deepEqual(writes, ["delete 16", "create 16"]);
  assert.equal((await checkpoint(page)).original, "16");
  assert.ok(items.has("14") && items.has("12"));
});

test("Firefox • a changed SKU on the new listing keeps the recovery checkpoint", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: [{ ...listing("12", "Bicycle", 30), sku: "001" }],
    replacement: { sku: "1" },
  });
  await confirm(page);
  assert.match(await result(page), /Replacement fields or media differ/);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.equal((await checkpoint(page)).stage, "replacement created");
});

test("Firefox • the last original recheck detects edits before any removal or creation", async (t) => {
  let reads = 0;
  const { page, writes, items } = await marketplace(t, browser, {
    editor(row) {
      return ++reads === 1 ? row : { ...row, sku: "updated-by-seller" };
    },
  });
  await confirm(page);
  assert.match(await result(page), /Original changed during relisting/);
  await confirmFailedOnly(page, ["Bicycle"]);
  await button(page, "Cancel").click();
  await dialog(page).waitFor({ state: "detached" });
  assert.equal(reads, 2);
  assert.deepEqual(writes, []);
  assert.equal(items.has("12"), true);
  assert.equal(await checkpoint(page), null);
});

test("Firefox • rendered item details recover a shell before confirmation and verify the replacement", async (t) => {
  const site = await marketplace(t, browser, {
    omitTitle: true,
    itemPage: () => ({ USER_ID: "99", marketplace_product_details_page: null }),
    renderItem: (record) => ({
      data: { viewer: { marketplace_product_details_page: record } },
    }),
  });
  // This scenario renders four helper documents and rechecks inventory.
  site.page.setDefaultTimeout(20000);
  await confirm(site.page);
  assert.match(await result(site.page), /Relisting Completed:/);
  assert.deepEqual(site.writes, ["delete 12", "create 12"]);
  assert.deepEqual(site.rendered.sort(), ["100", "12", "12", "12"]);
  assert.equal(site.composerReads, 3);
  assert.deepEqual(await site.page.evaluate(() => window.fixture.helpers), []);
  assert.equal(await checkpoint(site.page), null);
});

test("Firefox • aliased item details with numeric IDs ignore a partial media response", async (t) => {
  const site = await marketplace(t, browser, {
    itemPage: ({ __typename, target }) => ({
      data: {
        details: { __typename, target: { ...target, id: Number(target.id) } },
      },
      viewer: {
        marketplace_product_details_page: {
          target: { id: target.id, listing_photos: [] },
        },
      },
    }),
  });
  await confirm(site.page);
  assert.match(await result(site.page), /Relisting Completed:/);
  assert.deepEqual(site.writes, ["delete 12", "create 12"]);
  assert.deepEqual(site.rendered, []);
});

test("Firefox • incorrect item ID, account and conflicting details block creation", async (t) => {
  const options = {};
  const { page, writes, rendered } = await marketplace(t, browser, options);
  for (const [change, error] of [
    [
      (record) => ({ ...record, target: { ...record.target, id: "84" } }),
      /conflict/,
    ],
    [(record) => ({ ...record, listing_id: "84" }), /conflict/],
    [(record) => ({ ...record, USER_ID: "888" }), /Account mismatch/],
    [
      (record) => ({
        ...record,
        target: { ...record.target, marketplace_listing_seller: { id: "888" } },
      }),
      /owner changed/,
    ],
  ]) {
    options.itemPage = (record) => ({
      marketplace_product_details_page: change(record),
    });
    await confirm(page);
    assert.match(await result(page), error);
    assert.deepEqual(writes, []);
    assert.deepEqual(rendered, []);
    assert.equal(await checkpoint(page), null);
    await page.keyboard.press("Escape");
    await page.locator("#mrf-select-all").waitFor();
  }
});

test("Firefox • a rendered replacement with the wrong owner stops verification", async (t) => {
  const site = await marketplace(t, browser, {
    itemPage: (record) =>
      record.target.id === "100"
        ? {}
        : { marketplace_product_details_page: record },
    renderItem: (record) => ({
      marketplace_product_details_page: {
        ...record,
        target: { ...record.target, marketplace_listing_seller: { id: "84" } },
      },
    }),
  });
  await confirm(site.page);
  assert.match(await result(site.page), /owner changed/);
  assert.deepEqual(site.writes, ["delete 12", "create 12"]);
  assert.deepEqual(site.rendered, ["100"]);
  assert.equal((await checkpoint(site.page)).replacement, "100");
});

test("Firefox • numeric and display-only records preserve the two whole USD prices throughout relisting", async (t) => {
  const site = await marketplace(t, browser, {
    items: pair().map((item, i) => ({
      ...item,
      listing_price: { currency: "USD", formatted_amount: i ? "$260" : "$250" },
    })),
    itemPage: ({ __typename, target }) => ({
      marketplace_product_details_page: {
        __typename,
        target: {
          ...target,
          listing_price: {
            currency: "USD",
            amount:
              target.id === "12"
                ? 250
                : target.id === "14"
                  ? 260
                  : Number(target.listing_price.amount),
          },
        },
      },
    }),
  });
  await confirm(site.page);
  await checkCompleted(site.page, 2);
  assert.deepEqual(
    site.creates.map((data) => data.item_price),
    [
      { currency: "USD", price: "260" },
      { currency: "USD", price: "250" },
    ],
  );
  assert.deepEqual(site.writes, [
    "delete 14",
    "create 14",
    "delete 12",
    "create 12",
  ]);
  assert.equal(await checkpoint(site.page), null);
  assert.equal(
    await dialog(site.page).locator(".renew-diagnostics").count(),
    0,
  );
});

async function diagnosticLog(page) {
  const details = dialog(page).locator("details.renew-diagnostics");
  assert.equal(await details.getAttribute("open"), null);
  await details.locator("summary").click();
  const area = details.getByRole("textbox", { name: "Diagnostic Log" });
  await area.waitFor();
  assert.equal(await area.evaluate((el) => el.readOnly), true);
  return area.inputValue();
}

test("Firefox • price failure gives an in-depth redacted, copyable log and no listing writes", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: [
      {
        ...listing("9876543210123456", "Private listing title", 10),
        redacted_description: "Sensitive private description",
        sku: "SELLER-SKU-INDIVIDUAL",
        listing_price: { amount: 250, currency: "USD" },
      },
    ],
    edit: {
      listing_price: {
        amount: "untrusted text https://example.org/secret?token=opaque",
        currency: "USD",
      },
    },
  });
  await page.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.fixture.copied = text;
        },
      },
    }),
  );
  await confirm(page);
  assert.match(await result(page), /Editor price uses an unsupported format/);
  await checkStopped(page);
  assert.equal(
    await dialog(page).locator(".renew-stopped-listing").innerText(),
    "Private listing title",
  );
  assert.doesNotMatch(await dialog(page).innerText(), /9876543210123456/);
  const log = await diagnosticLog(page);
  for (const pattern of [
    /RE:new \d/,
    /PRICE_FORMAT/,
    /Phase — Checking listing details/,
    /Original item.listing_price — amount=number\/whole/,
    /Original editor.listing_price — amount=string\/other/,
    /Original removal — not attempted/,
    /creation — not attempted/,
    /Recovery checkpoint — none/,
    /Event timeline/,
    /Phase totals/,
    /GET item page HTTP 200/,
    /CometMarketplaceComposerRootComponentQuery HTTP 200/,
  ])
    assert.match(log, pattern);
  assert.doesNotMatch(
    log,
    /9876543210123456|Private listing title|Sensitive private description|SELLER-SKU|untrusted text|https?:|opaque|fixture-session|moz-extension|fb_dtsg|cookie|access_token|latitude|longitude/i,
  );
  await button(page, "Copy Log").click();
  await page.getByText("Log copied.", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.fixture.copied), log);
  await page.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", { value: undefined }),
  );
  await button(page, "Copy Log").click();
  await page.getByText(/Log selected/).waitFor();
  assert.equal(
    await page
      .locator(".renew-log")
      .evaluate((el) => el.selectionEnd - el.selectionStart),
    log.length,
  );
  assert.deepEqual(writes, []);
  assert.equal(await checkpoint(page), null);
  await reloadStopped(page);
  await dialog(page).waitFor({ state: "detached" });
  assert.equal(await page.locator(".renew-log").count(), 0);
  assert.equal(
    await page.evaluate(() =>
      JSON.stringify(localStorage).includes("PRICE_FORMAT"),
    ),
    false,
  );
});

test("Firefox • diagnostic timeline shows GraphQL error codes without raw messages or URLs", async (t) => {
  const { page, writes } = await marketplace(t, browser);
  await page.route("**/api/graphql/", (route) => {
    const op = new URLSearchParams(route.request().postData()).get(
      "fb_api_req_friendly_name",
    );
    if (op !== "CometMarketplaceComposerRootComponentQuery")
      return route.fallback();
    return route.fulfill({
      json: {
        errors: [
          {
            code: 123456,
            message: "private response text",
            path: ["personal"],
          },
          { code: "SECRET_CODE" },
        ],
      },
    });
  });
  await confirm(page);
  assert.match(await result(page), /Facebook reported an error/);
  const log = await diagnosticLog(page);
  assert.match(log, /GRAPHQL_ERROR/);
  assert.match(log, /errors 2, numeric codes 123456/);
  assert.doesNotMatch(
    log,
    /private response text|personal|SECRET_CODE|https?:/,
  );
  assert.deepEqual(writes, []);
});

test("Firefox • signed 1.0.2 create request preserves a six-photo structured description and checks the replacement", async (t) => {
  const text = "Pickup only.\r\n\r\nSolid & clean + chair = 1.";
  const photoIds = Array.from({ length: 6 }, (_, index) =>
    String(4500 + index),
  );
  const original = {
    ...listing("12", "Chair", 23),
    sku: "1",
    redacted_description: text,
    listing_photos: photoIds.map((id) => ({ id })),
    delivery_types: ["IN_PERSON", "DOOR_PICKUP"],
    shipping_offered: false,
    is_shipping_offered: false,
    shipping_profile: null,
    hidden_from_friends: "VISIBLE_TO_EVERYONE",
    marketplace_listing_virtual_taxonomy_category: null,
    attribute_data: [
      { attribute_name: "Condition", value: "Used" },
      {
        attribute_type: "DYNAMIC",
        attribute_id: "28",
        attribute_value_id: "81",
      },
    ],
  };
  const site = await marketplace(t, browser, {
    items: [original],
    omitInventorySeller: true,
    itemPage: ({ __typename, target }) => ({
      marketplace_product_details_page: {
        __typename,
        target: {
          ...target,
          redacted_description: {
            text: target.redacted_description.replaceAll("\r\n", "\n"),
          },
          listing_photos: undefined,
          pre_recorded_videos: undefined,
          sku: undefined,
        },
      },
    }),
    editor: (row) => ({
      ...row,
      redacted_description: {
        text: row.redacted_description,
        __typename: "TextWithEntities",
        private_field: "discard me",
      },
      listing_price: { formatted_amount: "$95" },
      shipping_offered: undefined,
      is_shipping_offered: undefined,
      is_sold: undefined,
      is_pending: undefined,
      is_draft: undefined,
    }),
    // Assert the decoded POST before the mock builds its replacement row.
    beforeCreate: (input, request) => {
      const common = input.data.common;
      assert.deepEqual(common.description, { text });
      assert.deepEqual(common.photo_ids, photoIds);
      assert.deepEqual(common.item_price, { currency: "USD", price: "95" });
      assert.deepEqual(common.delivery_types, original.delivery_types);
      assert.equal(
        common.hidden_from_friends_visibility,
        "VISIBLE_TO_EVERYONE",
      );
      assert.equal(common.category_id, "120");
      assert.equal(common.sku, "1");
      assert.deepEqual(JSON.parse(common.attribute_data_json), {
        vt_attributes_free_form: {},
        vt_attributes_normalized: { 28: "81" },
        condition: "Used",
      });
      assert.equal(input.client_mutation_id, "-1");
      assert.equal(input.actor_id, "99");
      assert.deepEqual(input.audience, {
        marketplace: { marketplace_id: "111" },
      });
      assert.equal(
        request.headers().referer,
        "https://www.facebook.com/marketplace/create/item",
      );
    },
  });
  await confirm(site.page);
  await checkCompleted(site.page, 1);
  assert.deepEqual(site.writes, ["delete 12", "create 12"]);
  assert.equal(site.items.get("100").redacted_description, text);
  assert.equal(await checkpoint(site.page), null);
});

test("Firefox • missing editor description preserves a structured empty item description and rejects a changed replacement", async (t) => {
  const site = await marketplace(t, browser, {
    items: [{ ...listing("12", "Chair", 23), redacted_description: "" }],
    itemPage: ({ __typename, target }) => ({
      marketplace_product_details_page: {
        __typename,
        target: {
          ...target,
          redacted_description: { text: target.redacted_description },
        },
      },
    }),
    edit: { redacted_description: null },
    replacement: { redacted_description: "Changed after creation" },
  });
  await confirm(site.page);
  assert.match(await result(site.page), /Replacement fields or media differ/);
  assert.deepEqual(site.creates[0].description, { text: "" });
  assert.deepEqual(site.writes, ["delete 12", "create 12"]);
  assert.equal(site.items.has("12"), false);
  assert.equal((await checkpoint(site.page)).stage, "replacement created");
});

test("Firefox • creation rejection hides the tracker and reports only safe metadata", async (t) => {
  const { page, writes, items } = await marketplace(t, browser, {
    items: [
      {
        ...listing("12", "Chair", 23),
        redacted_description: { text: "description kept private" },
      },
    ],
  });
  let sent = 0;
  await page.route("**/api/graphql/", (route) => {
    const op = new URLSearchParams(route.request().postData()).get(
      "fb_api_req_friendly_name",
    );
    if (op !== "useCometMarketplaceListingCreateMutation")
      return route.fallback();
    sent++;
    return route.fulfill({
      json: {
        errors: [
          {
            code: 1675012,
            error_subcode: 28,
            message:
              "Invalid parameter: private response text https://example.invalid",
            path: ["input", "data", "common", "photo_ids", "private_field"],
          },
        ],
      },
    });
  });
  await confirm(page);
  assert.match(await result(page), /Facebook reported an error/);
  await checkStopped(page);
  const log = await diagnosticLog(page);
  assert.match(log, /numeric codes 1675012/);
  assert.match(
    log,
    /subcodes 28; recognized fields input, data, common, photo_ids; reported hints invalid input/,
  );
  assert.match(
    log,
    /Create payload fields — .*description=object.*photo_ids=array\(2\)/,
  );
  assert.match(log, /Create payload description.text — string/);
  assert.doesNotMatch(log, /description kept private/);
  assert.match(log, /Original removal — confirmed/);
  assert.doesNotMatch(log, /private response text|private_field|https?:/);
  // The page-level handler intercepts the create before the fixture sees it.
  assert.equal(sent, 1);
  assert.deepEqual(writes, ["delete 12"]);
  assert.equal(items.size, 0);
  assert.equal((await checkpoint(page)).stage, "create pending");
});

test("Firefox • a lost create response stops the batch and requires explicit review after reload", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: pair(),
    createStatus: 500,
  });
  await confirm(page);
  assert.match(await result(page), /HTTP 500/);
  assert.equal(await button(page, "Retry Failed").count(), 0);
  assert.equal((await checkpoint(page)).stage, "create pending");
  await page.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.fixture.manual = text;
        },
      },
    }),
  );
  const manual = button(page, "Copy Listing Details");
  await manual.evaluate((element) => element.click());
  assert.equal(await page.evaluate(() => window.fixture.manual), undefined);
  await manual.click();
  assert.equal(
    await page.evaluate(() => window.fixture.manual),
    "Table\nUSD 95\n\nGood condition",
  );
  assert.doesNotMatch(
    JSON.stringify(await checkpoint(page)),
    /Table|Good condition|fixture-session/,
  );
  const details = await diagnosticLog(page);
  assert.doesNotMatch(details, /Table|Good condition|fixture-session/);
  assert.match(details, /creation — sent, outcome unconfirmed/);
  assert.match(details, /Recovery checkpoint — create pending/);
  assert.match(details, /useCometMarketplaceListingCreateMutation HTTP 500/);
  assert.match(details, /Original removal — confirmed/);
  const contrast = await dialog(page).evaluate((d) => {
    function luminance(rgb) {
      const [red, green, blue] = rgb.match(/\d+/g).map((value) => {
        const c = Number(value) / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    }
    const bg = luminance(getComputedStyle(d).backgroundColor);
    const fg = luminance(getComputedStyle(d.querySelector("p")).color);
    return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
  });
  assert.ok(contrast >= 4.5);
  await page.reload();
  await page.locator("#mrf-select-all").click();
  assert.equal(
    await page.getByRole("button", { name: "Review previous relist" }).count(),
    0,
  );
  await page.locator("#mrf-relist-btn").click();
  await button(page, "I Reviewed Marketplace").click();
  await dialog(page).waitFor({ state: "detached" });
  assert.equal(await checkpoint(page), null);
  assert.deepEqual(writes, ["delete 14", "create 14"]);
});

test("Firefox • changed replacement and a reappearing original require manual review without repeating either write", async (t) => {
  const { page, writes, items } = await marketplace(t, browser, {
    replacement: { redacted_description: "Changed" },
  });
  const original = items.get("12");
  await confirm(page);
  assert.match(await result(page), /Replacement fields or media differ/);
  assert.equal((await checkpoint(page)).replacement, "100");
  assert.equal(items.has("12"), false);
  // Selling may show an older projection when the user returns to the page.
  items.set("12", original);
  await page.keyboard.press("Escape");
  await page.locator("#mrf-select-all").click();
  assert.equal(
    await page.getByRole("button", { name: "Review previous relist" }).count(),
    0,
  );
  await page.locator("#mrf-relist-btn").click();
  assert.match(await result(page), /Two Listings Need Review:/);
  assert.equal(await button(page, "I Reviewed Marketplace").count(), 0);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
});

test("Firefox • uncertain deletion is never repeated and the next item stays untouched", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: pair(),
    unconfirmedDelete: true,
  });
  await confirm(page);
  assert.match(await result(page), /Removal was not confirmed/);
  assert.equal(await button(page, "Retry Failed").count(), 0);
  await checkStopped(page);
  const pending = await checkpoint(page);
  assert.equal(pending.stage, "removal pending");
  assert.equal(pending.replacement, null);
  assert.deepEqual(writes, ["delete 14"]);
});

test("Firefox • switching the account after confirmation opens prevents writes", async (t) => {
  const { page, writes } = await marketplace(t, browser);
  await page.click(".mrf-pick-btn");
  await page.click("#mrf-relist-btn");
  await button(page, "Relist Selected").waitFor();
  await page.evaluate(() => {
    window.fixture.seller = "55";
  });
  await button(page, "Relist Selected").click();
  assert.match(await result(page), /session changed/);
  assert.equal(await button(page, "Retry Failed").count(), 0);
  assert.equal(await checkpoint(page), null);
  assert.deepEqual(writes, []);
});

test("Firefox • inventory without seller IDs scans and relists using verified detail records", async (t) => {
  const site = await marketplace(t, browser, {
    items: pair(),
    omitInventorySeller: true,
    edit: { marketplace_listing_seller: null },
  });
  const { page, reads, writes } = site;
  assert.equal(await page.locator(".renew-feedback").count(), 0);
  assert.equal(site.inventoryPages, 2);
  assert.deepEqual(reads, []);
  assert.equal(site.composerReads, 0);
  assert.equal(await page.textContent(".mrf-age"), "30d");
  await page.click("#mrf-select-all");
  assert.equal(await page.textContent("#mrf-sel-count"), "2");
  await page.click("#mrf-deselect-all");
  await page.click(".mrf-pick-btn");
  await page.click("#mrf-relist-btn");
  await button(page, "Relist Selected").click();
  await checkCompleted(page, 1);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.equal(await checkpoint(page), null);
});

test("Firefox • missing seller evidence in both details stops before video upload or writes", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: [{ ...withVideo(), marketplace_listing_seller: null }],
    omitInventorySeller: true,
  });
  await confirm(page);
  assert.match(await result(page), /Cannot verify the seller/);
  assert.deepEqual(await page.evaluate(() => window.fixture.chunks), []);
  assert.deepEqual(writes, []);
  assert.equal(await checkpoint(page), null);
});

test("Firefox • unverified replacement ownership blocks completion", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    omitInventorySeller: true,
    replacement: { marketplace_listing_seller: null },
  });
  await confirm(page);
  assert.match(await result(page), /Cannot verify the seller/);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.equal((await checkpoint(page)).replacement, "100");
});

test("Firefox • failed second page disables all selection until a complete rescan", async (t) => {
  const settings = { items: pair(), brokenPage: true };
  const { page } = await marketplace(t, browser, settings);
  assert.match(await page.textContent(".renew-feedback"), /Scan incomplete/);
  assert.equal(await page.locator("#mrf-select-all,.mrf-pick-btn").count(), 0);
  settings.brokenPage = false;
  await page.getByRole("button", { name: "Rescan" }).click();
  await page.click("#mrf-select-all");
  assert.equal(await page.textContent("#mrf-sel-count"), "2");
});

test("Firefox • host access denial is actionable and recovery works without a reload", async (t) => {
  const { page, writes } = await marketplace(t, browser, { allowed: false });
  assert.match(await page.textContent(".renew-feedback"), /site access/);
  await page.evaluate(() => {
    window.fixture.allowed = true;
  });
  await page.getByRole("button", { name: "Rescan" }).click();
  await page.locator(".mrf-pick-btn").waitFor();
  assert.deepEqual(writes, []);
});

test("Firefox • empty inventory has no relist action", async (t) => {
  const { page, writes } = await marketplace(t, browser, { items: [] });
  assert.match(
    await page.textContent(".mrf-pick-loading"),
    /No active listings/,
  );
  assert.equal(await page.locator("#mrf-relist-btn,.mrf-pick-btn").count(), 0);
  assert.deepEqual(writes, []);
});

test("Firefox • throttling pauses further scans without repeating the request", async (t) => {
  const { page, writes } = await marketplace(t, browser, { createStatus: 429 });
  await confirm(page);
  assert.match(await result(page), /requested a pause/);
  await page.keyboard.press("Escape");
  assert.match(await page.textContent(".renew-feedback"), /requested a pause/);
  await page.getByRole("button", { name: "Rescan" }).click();
  assert.match(await page.textContent(".renew-feedback"), /requested a pause/);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
});

test("Firefox • a selected listing removed before confirmation is skipped without blocking active originals", async (t) => {
  const { page, items, writes } = await marketplace(t, browser, {
    items: pair(),
  });
  await page.click("#mrf-select-all");
  await page.click("#mrf-relist-btn");
  await button(page, "Relist Selected").waitFor();
  items.delete("12");
  await button(page, "Relist Selected").click();
  const summary = await failureSummary(page);
  assert.match(summary, /no longer active/);
  assert.match(summary, /Bicycle/);
  assert.deepEqual(writes, ["delete 14", "create 14"]);
  assert.equal(await checkpoint(page), null);
  await Promise.all([
    page.waitForEvent("load"),
    button(page, "Reload Page").click(),
  ]);
  await page.locator("#mrf-select-all").waitFor();
  assert.equal(await page.textContent("#mrf-sel-count"), "0");
  assert.deepEqual(writes, ["delete 14", "create 14"]);
});

test("Firefox • ambiguous audience stops before creation in both directions", async (t) => {
  const edit = { hidden_from_friends: false };
  const { page, items, writes } = await marketplace(t, browser, { edit });
  for (const [actual, editor] of [
    [true, false],
    [false, true],
    [null, null],
    ["UNKNOWN", true],
  ]) {
    items.get("12").hidden_from_friends = actual;
    edit.hidden_from_friends = editor;
    await confirm(page);
    assert.match(await result(page), /visibility/);
    assert.equal(await checkpoint(page), null);
    assert.deepEqual(writes, []);
    await page.keyboard.press("Escape");
    await page.locator(".mrf-pick-btn").waitFor();
  }
});

test("Firefox • missing replacement audience retains the recovery record", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    replacement: { hidden_from_friends_visibility: null },
  });
  await confirm(page);
  assert.match(await result(page), /visibility/);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.equal((await checkpoint(page)).replacement, "100");
});

test("Firefox • visibility aliases round trip while genuine replacement visibility changes stop completion", async (t) => {
  const options = {
    items: [
      {
        ...listing("12", "Bike", 30),
        hidden_from_friends: "NOT_HIDDEN_FROM_FRIENDS",
      },
    ],
    replacement: { hidden_from_friends_visibility: "HIDDEN_FROM_FRIENDS" },
  };
  const site = await marketplace(t, browser, options);
  await confirm(site.page);
  assert.match(await result(site.page), /Replacement fields or media differ/);
  assert.equal(
    site.creates[0].hidden_from_friends_visibility,
    "NOT_HIDDEN_FROM_FRIENDS",
  );
  assert.deepEqual(site.writes, ["delete 12", "create 12"]);
  assert.equal(site.items.has("12"), false);
  assert.ok(site.items.has("100"));
  const log = await diagnosticLog(site.page);
  assert.match(
    log,
    /Original item.visibility — hidden_from_friends=NOT_HIDDEN_FROM_FRIENDS/,
  );
  assert.match(
    log,
    /Replacement editor.visibility — hidden_from_friends=absent, hidden_from_friends_visibility=HIDDEN_FROM_FRIENDS/,
  );
  assert.match(log, /Replacement differs in — hidden_from_friends_visibility/);
});

test("Firefox • unknown visibility placeholders are reported without leaking free-form values", async (t) => {
  const site = await marketplace(t, browser, {
    items: [
      {
        ...listing("12", "Bike", 30),
        hidden_from_friends: "UNKNOWN_ENUM_VALUE",
      },
    ],
    edit: {
      hidden_from_friends:
        "secret value https://example.org/PRIVATE?token=hidden",
    },
  });
  await confirm(site.page);
  assert.match(await result(site.page), /cannot verify listing visibility/);
  const log = await diagnosticLog(site.page);
  assert.match(log, /VISIBILITY_UNSUPPORTED/);
  assert.match(
    log,
    /Original item.visibility — hidden_from_friends=UNKNOWN_ENUM_VALUE/,
  );
  assert.match(log, /Original editor.visibility — hidden_from_friends=string/);
  assert.doesNotMatch(log, /secret value|example.org|token=hidden/);
  assert.deepEqual(site.writes, []);
  assert.equal(await checkpoint(site.page), null);
});

function withVideo() {
  return {
    ...listing("12", "Video", 60),
    sku: "SKU-12",
    marketplace_hashtags: { edges: [{ node: { tag_name: "Bike" } }] },
    pre_recorded_videos: [
      { id: "77", playable_url: "https://video.fbcdn.net/clip.mp4" },
    ],
  };
}

test("Firefox • video, audience, tags and SKU round-trip through the submitted payload", async (t) => {
  const site = await marketplace(t, browser, {
    items: [withVideo()],
    omitTitle: true,
  });
  await confirm(site.page);
  await checkCompleted(site.page, 1);
  assert.deepEqual(await site.page.evaluate(() => window.fixture.chunks), [
    "abc",
    "def",
  ]);
  assert.deepEqual(site.writes, ["delete 12", "create 12"]);
  const [submitted] = site.creates;
  assert.equal(submitted.hidden_from_friends_visibility, "HIDDEN_FROM_FRIENDS");
  assert.deepEqual(submitted.video_ids, ["888"]);
  assert.deepEqual(submitted.product_hashtag_names, ["Bike"]);
  assert.equal(submitted.sku, "SKU-12");
  assert.equal(
    site.composerReads,
    3,
    "a missing inventory title only needs the item page",
  );
});

test("Firefox • expired video source is refreshed once before uploading", async (t) => {
  const site = await marketplace(t, browser, {
    items: [withVideo()],
    expireVideo: true,
    editor: (row) => ({
      ...row,
      pre_recorded_videos: row.pre_recorded_videos.map(({ id }) => ({ id })),
    }),
  });
  await confirm(site.page);
  await checkCompleted(site.page, 1);
  assert.equal(await site.page.evaluate(() => window.fixture.videoFetches), 2);
  assert.deepEqual(await site.page.evaluate(() => window.fixture.chunks), [
    "abc",
    "def",
  ]);
  assert.deepEqual(site.writes, ["delete 12", "create 12"]);
});

for (const interrupt of ["lock", "seller", "route"]) {
  test(`Firefox • changing ${interrupt} during upload prevents further chunks and listing writes`, async (t) => {
    const { page, writes } = await marketplace(t, browser, {
      items: [withVideo()],
      interrupt,
    });
    await confirm(page);
    if (interrupt === "route") await page.waitForURL("**/marketplace/");
    else assert.match(await result(page), /Relisting Stopped:/);
    assert.deepEqual(await page.evaluate(() => window.fixture.chunks), ["abc"]);
    assert.deepEqual(writes, []);
    assert.equal(await checkpoint(page), null);
  });
}

test("Firefox • pagehide releases the seller lock and waits for pageshow to rescan", async (t) => {
  const site = await marketplace(t, browser, { items: pair() });
  const { page, writes } = site;
  await page.click("#mrf-select-all");
  await page.click("#mrf-relist-btn");
  await button(page, "Relist Selected").waitFor();
  const scans = site.inventoryPages;
  assert.equal(
    await page.evaluate(() => {
      window.dispatchEvent(
        new PageTransitionEvent("pagehide", { persisted: true }),
      );
      window.dispatchEvent(new PopStateEvent("popstate"));
      return window.fixture.disconnected;
    }),
    true,
  );
  await page.waitForFunction(
    () => !document.querySelector("#mrf-select-btn, dialog.renew-modal"),
  );
  assert.equal(site.inventoryPages, scans);
  await page.evaluate(() =>
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    ),
  );
  await page.locator("#mrf-select-all").waitFor();
  assert.ok(site.inventoryPages > scans);
  assert.deepEqual(writes, []);
});

function photographedPair() {
  return pair().map((item) => ({
    ...item,
    primary_listing_photo: {
      image: {
        uri:
          "https://scontent.xx.fbcdn.net/v/t45/" +
          item.id +
          "_cover.jpg?size=full",
      },
    },
  }));
}

test("Firefox • linkless Selling rows put both controls over the matching thumbnail", async (t) => {
  const site = await marketplace(t, browser, {
    items: photographedPair(),
    cards: `
      <section style="padding:24px;margin-left:360px">
        <div id="first" style="border:2px solid black;padding:14px">
          <div role="button" aria-label="Open listing" onclick="fixture.clicks++">
            <img width="16" height="16" alt="icon">
            <img class="thumb" width="150" height="150" src="https://scontent.zz.fbcdn.net/v/t45/12_cover.jpg?size=small">
            <span>Bicycle</span><span>$95</span>
          </div>
          <button>Mark as sold</button>
        </div>
        <div id="second">
          <div role="button" aria-label="Open listing">
            <img width="150" height="150" src="https://scontent.aa.fbcdn.net/cache/14_cover.jpg?size=small">
            <span>Table</span>
          </div>
        </div>
      </section>`,
  });
  const { page } = site;
  await page.locator("#first .mrf-pick-btn").waitFor();
  assert.equal(await page.locator(".mrf-pick-btn").count(), 2);
  assert.deepEqual(await page.locator(".mrf-age").allTextContents(), [
    "30d",
    "2d",
  ]);
  const aligned = () =>
    page.waitForFunction(() => {
      const rect = (selector) =>
        document.querySelector("#first " + selector).getBoundingClientRect();
      const thumb = rect(".thumb"),
        pick = rect(".mrf-pick-btn"),
        age = rect(".mrf-age");
      return (
        Math.abs(pick.left - thumb.left - 8) < 1 &&
        Math.abs(thumb.right - age.right - 8) < 1 &&
        Math.abs(pick.top - thumb.top - 8) < 1 &&
        pick.top === age.top
      );
    });
  await aligned();
  await page.locator(".thumb").evaluate((el) => {
    el.width = 204;
  });
  await aligned();
  await page.locator("#second img").evaluate((img) => {
    img.src = "https://scontent.xx.fbcdn.net/thumb/14_cover.jpg?size=large";
    img.dispatchEvent(new Event("load"));
  });
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
      ),
  );
  assert.equal(await page.locator("#second .mrf-pick-btn").count(), 1);
  await page.click("#second .mrf-pick-btn");
  await page.click("#mrf-relist-btn");
  await button(page, "Relist Selected").waitFor();
  assert.equal(await dialog(page).getByRole("listitem").textContent(), "Table");
  await button(page, "Cancel").click();
  await page.click("#first .mrf-pick-btn");
  assert.equal(await page.textContent("#mrf-sel-count"), "2");
  assert.equal(await page.evaluate(() => window.fixture.clicks), 0);
  await page.click("#mrf-deselect-all");
  await page.click("#mrf-stale-btn");
  assert.equal(
    await page.getAttribute("#first .mrf-pick-btn", "aria-pressed"),
    "true",
  );
  assert.equal(
    await page.getAttribute("#second .mrf-pick-btn", "aria-pressed"),
    "false",
  );
  assert.equal(site.inventoryPages, 2);
  assert.deepEqual(site.reads, []);
  assert.deepEqual(site.writes, []);
});

test("Firefox • lazy and recycled grid thumbnails track selection without rescanning", async (t) => {
  const site = await marketplace(t, browser, {
    items: photographedPair(),
    cards:
      '<div role="grid"><div role="row"><div role="gridcell" id="lazy"><img width="120" height="120"></div><div role="gridcell" id="fixed"><a href="/marketplace/item/14/"><img width="120" height="120"></a></div></div></div>',
  });
  const { page } = site;
  await page.locator("#fixed .mrf-pick-btn").waitFor();
  assert.equal(await page.locator("#lazy .mrf-pick-btn").count(), 0);
  const image = page.locator("#lazy img");
  await image.evaluate((img) => {
    img.src = "https://scontent.xx.fbcdn.net/12_cover.jpg?abc";
  });
  await page.locator("#lazy .mrf-age.stale").waitFor();
  await page.click("#lazy .mrf-pick-btn");
  await image.evaluate((img) => {
    img.srcset = "https://scontent.xx.fbcdn.net/14_cover.jpg 1x";
  });
  await page.locator('#lazy .mrf-pick-btn[aria-pressed="false"]').waitFor();
  assert.equal(await page.textContent("#lazy .mrf-age"), "2d");
  await image.evaluate((img) => {
    img.removeAttribute("srcset");
  });
  await page.locator('#lazy .mrf-pick-btn[aria-pressed="true"]').waitFor();
  await page.locator("#lazy .mrf-age").evaluate((el) => el.remove());
  await page.locator("#lazy .mrf-age").waitFor();
  assert.equal(await page.locator("#lazy .mrf-pick-btn").count(), 1);
  await image.evaluate((img) => img.remove());
  await page.locator("#lazy .mrf-pick-btn").waitFor({ state: "detached" });
  assert.equal(await page.locator("#lazy .mrf-age").count(), 0);
  assert.equal(site.inventoryPages, 2);
  assert.deepEqual(site.writes, []);
});

test("Firefox • duplicate photos, partial filenames and conflicting IDs never select a guessed listing", async (t) => {
  const items = photographedPair();
  items.push({ ...items[0], id: "15" });
  const { page, writes } = await marketplace(t, browser, {
    items,
    cards: `
      <article><img width="120" src="https://scontent.xx.fbcdn.net/12_cover.jpg"></article>
      <article><img width="120" src="https://scontent.xx.fbcdn.net/prefix14_cover.jpg"></article>
      <article><a href="/marketplace/item/12/"><img width="120" src="https://scontent.xx.fbcdn.net/14_cover.jpg"></a></article>
      <article><a href="/marketplace/item/15/"></a><a href="/marketplace/item/14/"></a><img width="120" src="https://scontent.xx.fbcdn.net/14_cover.jpg"></article>
      <article><a href="/marketplace/item/77/"><img width="120" src="https://scontent.xx.fbcdn.net/14_cover.jpg"></a></article>
      <article id="known"><a href="/marketplace/item/12/"><img width="120" src="https://scontent.xx.fbcdn.net/12_cover.jpg"></a></article>`,
  });
  await page.locator("#known .mrf-pick-btn").waitFor();
  assert.equal(await page.locator(".mrf-pick-btn").count(), 1);
  assert.equal(await page.locator(".mrf-age").count(), 1);
  assert.deepEqual(writes, []);
});

test("Firefox • a row recycled during a real click cannot select its previous listing", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: photographedPair(),
    cards:
      '<div role="button" style="width:150px"><img width="150" height="150" src="https://scontent.xx.fbcdn.net/12_cover.jpg"></div>',
  });
  await page.locator(".mrf-pick-btn").waitFor();
  await page.evaluate(() => {
    document.addEventListener(
      "click",
      () => {
        document.querySelector("main img").src =
          "https://scontent.xx.fbcdn.net/14_cover.jpg";
      },
      { capture: true, once: true },
    );
  });
  await page.click(".mrf-pick-btn");
  assert.equal(await page.textContent(".mrf-age"), "2d");
  assert.equal(await page.textContent("#mrf-sel-count"), "0");
  assert.equal(
    await page.getAttribute(".mrf-pick-btn", "aria-pressed"),
    "false",
  );
  assert.deepEqual(writes, []);
});

test("Firefox • only Your listings receives controls when shipping and profile repeat the same items", async (t) => {
  const cover =
    '<img width="140" src="https://scontent.xx.fbcdn.net/12_cover.jpg">';
  const link =
    '<a href="/marketplace/item/14/"><img width="140" src="https://scontent.xx.fbcdn.net/14_cover.jpg"></a>';
  const site = await marketplace(t, browser, {
    items: photographedPair(),
    cards: `
      <div role="navigation"><h2>Your listings</h2>${link}</div>
      <div id="seller">
        <div id="notice">${link}</div>
        <div><h2>Your listings</h2><img width="20" alt="View layout"><input placeholder="Search your listings"></div>
        <div id="own"><div role="button">${cover}Bicycle</div><article>${link}Table</article></div>
        <aside>${link}</aside>
        <div role="dialog">${link}</div>
        <div role="complementary">${cover}</div>
      </div>
      <div id="rail">
        <div role="row">${link}</div>
        <div><h3>Marketplace profile</h3>${cover}</div>
        <div><h3>Reach buyers nationwide</h3><div role="button">${cover}</div>${link}<button>Add shipping</button></div>
        <div><h3>Promote your listings to reach more buyers</h3><article>${link}</article></div>
      </div>`,
  });
  const { page } = site;
  await page.locator("#own .mrf-pick-btn").nth(1).waitFor();
  assert.equal(await page.locator("#own .mrf-age").count(), 2);
  assert.equal(await page.locator(".mrf-age,.mrf-pick-btn").count(), 4);
  await page.click("#mrf-select-all");
  assert.equal(await page.locator('#own [aria-pressed="true"]').count(), 2);
  // Facebook moves and reuses nodes when changing layouts.
  await page.evaluate(() =>
    document
      .querySelector("#rail")
      .append(document.querySelector("#own article")),
  );
  await page.locator("#rail .mrf-pick-btn").waitFor({ state: "detached" });
  assert.equal(await page.locator("#rail .mrf-age").count(), 0);
  await page.evaluate(() =>
    document
      .querySelector("#own")
      .append(document.querySelector("#rail > article")),
  );
  await page.locator('#own article [aria-pressed="true"]').waitFor();
  assert.equal(await page.locator(".mrf-age,.mrf-pick-btn").count(), 4);
  assert.equal(site.inventoryPages, 2);
  assert.deepEqual(site.writes, []);
});

test("Firefox • a late My listings section and same-column promotion bound card matching", async (t) => {
  const link =
    '<a href="/marketplace/item/12/"><img width="130" src="https://scontent.xx.fbcdn.net/12_cover.jpg"></a>';
  const { page } = await marketplace(t, browser, {
    items: photographedPair(),
    cards: `<div id="old">${link}</div><div id="results">${link}</div><div id="extra">${link}</div>`,
  });
  await page.locator("#results .mrf-pick-btn").waitFor();
  await page.evaluate(() => {
    const heading = document.createElement("div");
    heading.setAttribute("role", "heading");
    heading.textContent = "My listings";
    document.querySelector("#results").before(heading);
    const promo = document.createElement("h2");
    promo.textContent = "Reach buyers nationwide";
    document.querySelector("#extra").prepend(promo);
  });
  await page.locator("#old .mrf-pick-btn").waitFor({ state: "detached" });
  assert.equal(
    await page.locator("#extra .mrf-age,#extra .mrf-pick-btn").count(),
    0,
  );
  assert.equal(
    await page.locator("#results .mrf-age,#results .mrf-pick-btn").count(),
    2,
  );
  await page.evaluate(() => {
    const region = document.createElement("section");
    region.setAttribute("aria-label", "My listings");
    region.append(document.querySelector("#results"));
    const main = document.querySelector("main");
    main.replaceChildren(region, document.querySelector("#old"));
  });
  await page.locator("#results .mrf-pick-btn").waitFor();
  await page.waitForFunction(
    () => !document.querySelector("#old .mrf-pick-btn"),
  );
  assert.equal(await page.locator(".mrf-age,.mrf-pick-btn").count(), 2);
});

test("Firefox • shipping thumbnails loaded before Your listings stay unmarked", async (t) => {
  const { page } = await marketplace(t, browser, {
    items: photographedPair(),
    cards: `
      <div id="column"><div><span>Your listings</span></div><div id="results"></div></div>
      <div id="promo"><span>Reach buyers nationwide</span>
        <div role="button"><img width="140" src="https://scontent.xx.fbcdn.net/12_cover.jpg"></div>
        <a href="/marketplace/item/14/"><img width="40" src="https://scontent.xx.fbcdn.net/14_cover.jpg"></a>
      </div>`,
  });
  await page.locator("#mrf-select-all").waitFor();
  assert.equal(await page.locator(".mrf-pick-btn,.mrf-age").count(), 0);
  await page.evaluate(() => {
    const row = document.querySelector("#promo div").cloneNode(true);
    document.querySelector("#results").append(row);
  });
  await page.locator("#results .mrf-pick-btn").waitFor();
  assert.equal(await page.locator(".mrf-pick-btn,.mrf-age").count(), 2);
});

test("Firefox • a labeled search wrapper does not hide its sibling listings", async (t) => {
  const row =
    '<article><a href="/marketplace/item/12/"><img width="120" src="https://scontent.xx.fbcdn.net/12_cover.jpg"></a></article>';
  const { page } = await marketplace(t, browser, {
    items: photographedPair(),
    cards: `<div><div aria-label="Search your listings"></div><div id="results">${row}</div></div><div id="shipping"><h3>Reach buyers nationwide</h3>${row}</div>`,
  });
  await page.locator("#results .mrf-pick-btn").waitFor();
  assert.equal(await page.locator("#results .mrf-age").count(), 1);
  assert.equal(
    await page.locator("#shipping .mrf-age, #shipping .mrf-pick-btn").count(),
    0,
  );
});

test("Firefox • two delivery modes and formatted prices survive a two-item relist", async (t) => {
  const modes = ["IN_PERSON", "SHIPPING_WITHOUT_CHECKOUT"];
  const site = await marketplace(t, browser, {
    items: pair().map((row, index) => ({
      ...row,
      delivery_types: modes,
      listing_price: { formatted_amount: index ? "$260" : "$250" },
      shipping_price: "12.50",
      shipping_service_type: "STANDARD",
    })),
    itemPage: ({ __typename, target }) => ({
      marketplace_product_details_page: {
        __typename,
        target: {
          ...target,
          delivery_types: [...target.delivery_types]
            .reverse()
            .map((mode) => mode.toLowerCase()),
          listing_price: {
            amount:
              target.id === "12"
                ? "250.00"
                : target.id === "14"
                  ? "260.00"
                  : target.listing_price.amount,
            currency: "USD",
          },
        },
      },
    }),
  });
  await confirm(site.page);
  await checkCompleted(site.page, 2);
  assert.deepEqual(site.writes, [
    "delete 14",
    "create 14",
    "delete 12",
    "create 12",
  ]);
  for (const value of site.creates) {
    assert.deepEqual(value.delivery_types, modes);
    assert.equal(value.shipping_offered, true);
    assert.equal(value.shipping_price, "12.5");
    assert.equal(value.shipping_service_type, "STANDARD");
  }
  assert.equal(await checkpoint(site.page), null);
});

test("Firefox • shipping terms report the exact blocked field without exposing profile data", async (t) => {
  const modes = ["IN_PERSON", "SHIPPING_WITHOUT_CHECKOUT"];
  const site = await marketplace(t, browser, {
    items: [{ ...listing("12", "Bike", 30), delivery_types: modes }],
    edit: {
      shipping_profile: {
        is_enabled: true,
        fixed_cost_shipping_options: {
          nodes: [{ id: "987654321012345", secret: "PRIVATE PROFILE" }],
        },
      },
    },
  });
  await confirm(site.page);
  assert.match(
    await result(site.page),
    /shipping_profile.fixed_cost_shipping_options cannot be safely reproduced/,
  );
  const log = await diagnosticLog(site.page);
  assert.match(log, /SHIPPING_PROFILE_OPTIONS/);
  assert.match(log, /delivery_types=\[IN_PERSON, SHIPPING_WITHOUT_CHECKOUT\]/);
  assert.match(log, /shipping_profile.is_enabled=true/);
  assert.match(log, /fixed_cost_shipping_options.nodes=array\(1\)/);
  assert.doesNotMatch(log, /987654321012345|PRIVATE PROFILE/);
  assert.deepEqual(site.writes, []);
  assert.equal(await checkpoint(site.page), null);
});

test("Firefox • changed shipping after creation retains the checkpoint and identifies the field", async (t) => {
  const { page, writes, items } = await marketplace(t, browser, {
    items: [
      {
        ...listing("12", "Bike", 30),
        delivery_types: ["IN_PERSON", "SHIPPING_WITHOUT_CHECKOUT"],
        shipping_price: "12.50",
      },
    ],
    replacement: { shipping_price: "25" },
  });
  await confirm(page);
  assert.match(await result(page), /Replacement fields or media differ/);
  const log = await diagnosticLog(page);
  assert.match(log, /Replacement differs in — shipping_price/);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.equal(items.has("12"), false);
  assert.ok(items.has("100"));
  assert.equal((await checkpoint(page)).stage, "replacement created");
});

test("Firefox • reported Selling response shapes preserve three local modes, ten photos, attributes, price and visibility through a two-item batch", async (t) => {
  // Exercise all three local modes and two additional visibility spellings.
  const modes = ["IN_PERSON", "DOOR_PICKUP", "PUBLIC_MEETUP"];
  const items = pair().map((row, index) => ({
    ...row,
    sku: "SKU-" + index,
    delivery_types: modes,
    shipping_offered: false,
    is_shipping_offered: false,
    shipping_profile: null,
    listing_price: { amount: index ? "260.00" : "250.00", currency: "USD" },
    listing_photos: Array.from({ length: index ? 6 : 10 }, (_, i) => ({
      id: String(83 + i),
    })),
    attribute_data: [
      { attribute_name: "Condition", value: "Used" },
      {
        attribute_type: "DYNAMIC",
        attribute_id: "20",
        attribute_value_id: "98",
      },
    ],
    hidden_from_friends: index
      ? "NOT_HIDDEN_FROM_FRIENDS"
      : "FRIENDS_VISIBILITY_CUSTOM",
    marketplace_listing_virtual_taxonomy_category: { id: "84" + index },
  }));
  // Isolate this media-heavy batch from previous browser contexts.
  const isolated = await firefox.launch();
  t.after(() => isolated.close());
  const site = await marketplace(t, isolated, {
    items,
    multipart: true,
    ackDelete: true,
    delayReplacement: true,
    omitInventorySeller: true,
    inventoryRow: (row) => ({
      ...row,
      listing_price: {
        formatted_amount: "$" + Number(row.listing_price.amount),
      },
      delivery_types: undefined,
      is_shipping_offered: false,
      shipping_offered: undefined,
      attribute_data: undefined,
      listing_photos: undefined,
    }),
    itemPage: ({ __typename, target }) => ({
      marketplace_product_details_page: {
        __typename,
        target: {
          ...target,
          redacted_description: { text: target.redacted_description },
          marketplace_listing_virtual_taxonomy_category: undefined,
          sku: undefined,
          listing_photos: undefined,
          pre_recorded_videos: undefined,
          shipping_profile: null,
          shipping_offered: false,
          is_shipping_offered: false,
          attribute_data: target.attribute_data.map((entry) =>
            entry.attribute_type === "DYNAMIC"
              ? {
                  ...entry,
                  attribute_id: Number(entry.attribute_id),
                  attribute_value_id: Number(entry.attribute_value_id),
                }
              : entry,
          ),
        },
      },
    }),
    editor: (row) => ({
      ...row,
      redacted_description: { text: row.redacted_description },
      listing_price: {
        formatted_amount: "$" + Number(row.listing_price.amount),
      },
      shipping_profile: null,
      shipping_offered: undefined,
      is_shipping_offered: undefined,
      delivery_types: [...row.delivery_types],
      is_sold: undefined,
      is_pending: undefined,
      is_draft: undefined,
    }),
  });
  site.page.setDefaultTimeout(20000);
  await confirm(site.page);
  // Allow one completion window per listing. A terminal error also ends
  // the wait immediately so the real result is reported by checkCompleted.
  try {
    await site.page
      .locator(
        "dialog.renew-final, dialog.renew-modal .renew-batch-progress[value='1']",
      )
      .first()
      .waitFor({ timeout: 30000 });
    await checkCompleted(site.page, 2);
  } catch (error) {
    t.diagnostic(
      JSON.stringify({
        writes: site.writes,
        inventoryPages: site.inventoryPages,
        composerReads: site.composerReads,
        recentReads: site.reads.slice(-5),
      }),
    );
    throw error;
  }
  assert.deepEqual(site.writes, [
    "delete 14",
    "create 14",
    "delete 12",
    "create 12",
  ]);
  for (const [index, value] of site.creates.entries()) {
    assert.deepEqual(value.delivery_types, modes);
    assert.equal(value.shipping_offered, false);
    assert.deepEqual(value.description, { text: "Good condition" });
    assert.equal(value.item_price.price, index ? "250" : "260");
    assert.equal(value.photo_ids.length, index ? 10 : 6);
    assert.equal(JSON.parse(value.attribute_data_json).condition, "Used");
    assert.equal(
      JSON.parse(value.attribute_data_json).vt_attributes_normalized["20"],
      "98",
    );
    assert.equal(
      value.hidden_from_friends_visibility,
      index ? "FRIENDS_VISIBILITY_CUSTOM" : "NOT_HIDDEN_FROM_FRIENDS",
    );
  }
  assert.equal(await checkpoint(site.page), null);
});

test("Firefox • valid remaining projection differences and exact decimal costs survive the complete relist", async (t) => {
  const original = {
    ...listing("12", "Vintage wooden chair", 30),
    listing_price: { amount: "19.95", currency: "USD" },
    redacted_description: "",
    marketplace_listing_virtual_taxonomy_category: { id: "84" },
    location: { latitude: 39.73924, longitude: -104.99025 },
    marketplace_hashtags: {
      nodes: [{ tag_name: "Furniture" }, { tag_name: "Chair" }],
    },
    attribute_data: [
      { attribute_name: "Condition", value: "USED_GOOD" },
      { attribute_name: "Width", value: "20" },
    ],
    delivery_types: ["IN_PERSON", "DOOR_PICKUP", "PUBLIC_MEETUP"],
    hidden_from_friends: "NOT_HIDDEN_FROM_FRIENDS",
  };
  const site = await marketplace(t, browser, {
    items: [original],
    inventoryRow: (row) => ({
      ...row,
      marketplace_listing_title: "Vintage wooden…",
      listing_price: { formatted_amount: "$19.95" },
      delivery_types: [],
    }),
    itemPage: ({ __typename, target }) => ({
      marketplace_product_details_page: {
        __typename,
        target: {
          ...target,
          marketplace_listing_title: "Vintage wooden…",
          marketplace_listing_category_id: "18",
          marketplace_listing_virtual_taxonomy_category:
            target.marketplace_listing_virtual_taxonomy_category ?? {
              id: "84",
            },
          redacted_description: { text: "" },
          location: {
            ...target.location,
            latitude: target.location.latitude - 0.000004,
          },
          listing_photos: [],
          delivery_types: [],
          shipping_offered: undefined,
          marketplace_hashtags: { nodes: [{ tag_name: "Chair" }] },
          attribute_data: [
            { attribute_name: "Condition", value: "Used - Good" },
            { attribute_name: "Width", value: 20 },
          ],
        },
      },
    }),
    editor: (row) => ({
      ...row,
      marketplace_listing_virtual_taxonomy_category: { id: "84" },
      listing_price: { formatted_amount: "$19.95" },
      attribute_data: [...row.attribute_data, row.attribute_data[0]],
      shipping_offered: undefined,
      is_shipping_offered: undefined,
    }),
  });
  site.page.setDefaultTimeout(15000);
  await confirm(site.page);
  await checkCompleted(site.page, 1);
  assert.deepEqual(site.writes, ["delete 12", "create 12"]);
  const [value] = site.creates;
  assert.equal(value.item_price.price, "19.95");
  assert.equal(value.description, "");
  assert.equal(value.title, original.marketplace_listing_title);
  assert.equal(value.category_id, "84");
  assert.equal(value.latitude, original.location.latitude);
  assert.deepEqual(
    value.photo_ids,
    original.listing_photos.map(({ id }) => id),
  );
  assert.deepEqual(value.product_hashtag_names, ["Furniture", "Chair"]);
  assert.equal(JSON.parse(value.attribute_data_json).condition, "USED_GOOD");
  assert.equal(JSON.parse(value.attribute_data_json).width, "20");
  assert.equal(await checkpoint(site.page), null);
});

test("Firefox • success without a deletion ID cannot advance if Selling still contains the original", async (t) => {
  const site = await marketplace(t, browser, {
    ackDelete: true,
    keepOriginal: true,
  });
  await confirm(site.page);
  assert.match(await result(site.page), /Removal was not confirmed/);
  assert.equal((await checkpoint(site.page)).stage, "removal pending");
  assert.deepEqual(site.writes, ["delete 12"]);
  assert.ok(site.items.has("12"));
  assert.equal(site.items.has("100"), false);
});

test("Firefox • same-seller token refresh is used before subsequent requests", async (t) => {
  const site = await marketplace(t, browser, { rotatedToken: true });
  await site.page.click("#mrf-select-all");
  await site.page.click("#mrf-relist-btn");
  await button(site.page, "Relist Selected").waitFor();
  await site.page.evaluate(() => {
    window.fixture.token = "rotated-fixture-session";
  });
  await button(site.page, "Relist Selected").click();
  await checkCompleted(site.page, 1);
  assert.deepEqual(site.writes, ["delete 12", "create 12"]);
});

test("Firefox • a clean unfamiliar removal reply waits for two complete Selling scans before creation", async (t) => {
  const scans = [];
  const reading = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const site = await marketplace(t, browser, {
    // Three rows leave two paginated rows while one original is absent.
    items: [...pair(), listing("16", "Chair", 14)],
    deleteResponse: () => ({ renamed_mutation: { client_mutation_id: "-1" } }),
    beforeInventory: async (current, cursor) => {
      if (!current.writes.length) return;
      scans.push([current.writes.length, cursor ?? "first"]);
      if (current.writes.length === 1 && cursor) {
        reading.resolve();
        await gate.promise;
      }
    },
  });
  site.page.setDefaultTimeout(15000);
  try {
    // Keep the visible bicycle unselected as a pagination guard.
    await site.page.click("#mrf-select-all");
    await site.page.click(".mrf-pick-btn");
    await site.page.click("#mrf-relist-btn");
    await button(site.page, "Relist Selected").click();
    await dialog(site.page)
      .getByText(/confirming removal/)
      .waitFor();
    await waitForRequest(reading);
    assert.deepEqual(site.writes, ["delete 14"]);
    assert.equal((await checkpoint(site.page)).stage, "removal pending");
    assert.deepEqual(await trackerValues(site.page), [
      [0, 2],
      [2, 5],
    ]);
  } finally {
    gate.resolve();
  }
  await checkCompleted(site.page, 2);
  assert.deepEqual(scans, [
    [1, "first"],
    [1, "1"],
    [1, "first"],
    [1, "1"],
    [2, "first"],
    [2, "1"],
    [2, "2"],
    [3, "first"],
    [3, "1"],
    [3, "first"],
    [3, "1"],
    [4, "first"],
    [4, "1"],
    [4, "2"],
  ]);
  assert.deepEqual(site.writes, [
    "delete 14",
    "create 14",
    "delete 16",
    "create 16",
  ]);
  assert.equal(site.items.has("12"), true);
  assert.equal(await checkpoint(site.page), null);
});

test("Firefox • matching deletion ID cannot hide a pending original or advance the batch", async (t) => {
  const site = await marketplace(t, browser, {
    items: pair(),
    keepOriginal: true,
    deleteResponse: ({ items }, id) => {
      items.get(id).is_pending = true;
      return { marketplace_listing_delete: { deleted_listing_id: id } };
    },
  });
  site.page.setDefaultTimeout(15000);
  await confirm(site.page);
  assert.match(await result(site.page), /Removal was not confirmed/);
  assert.match(await diagnosticLog(site.page), /original present/i);
  assert.equal((await checkpoint(site.page)).stage, "removal pending");
  assert.deepEqual(site.writes, ["delete 14"]);
});

test("Firefox • an opaque removal response requires consecutive scans with the original absent", async (t) => {
  const original = listing("12", "Bicycle", 30);
  let checks = 0;
  const site = await marketplace(t, browser, {
    items: [original],
    deleteResponse: () => ({ renamed_mutation: { client_mutation_id: "-1" } }),
    beforeInventory: ({ writes, items }, cursor) => {
      if (writes.length !== 1 || cursor) return;
      if (++checks === 2) items.set("12", original);
      else items.delete("12");
    },
  });
  await confirm(site.page);
  assert.match(await result(site.page), /Removal was not confirmed/);
  assert.equal(checks, 3);
  assert.deepEqual(site.writes, ["delete 12"]);
  assert.equal((await checkpoint(site.page)).stage, "removal pending");
});

test("Firefox • absent original and missing replacement never count as a completed listing", async (t) => {
  const site = await marketplace(t, browser, {
    items: pair(),
    beforeInventory: ({ items, writes }) => {
      if (writes.length === 2) items.delete("100");
    },
  });
  site.page.setDefaultTimeout(15000);
  await confirm(site.page);
  assert.match(await result(site.page), /Replacement was not confirmed/);
  const log = await diagnosticLog(site.page);
  assert.match(log, /replacement absent/i);
  assert.equal((await checkpoint(site.page)).replacement, "100");
  assert.deepEqual(site.writes, ["delete 14", "create 14"]);
});

test("Firefox • delayed publication is resolved by fresh reads and never repeats the write", async (t) => {
  let scans = 0;
  const site = await marketplace(t, browser, {
    beforeInventory: (current, cursor) => {
      if (current.writes.length !== 2 || cursor) return;
      current.items.get("100").is_pending = ++scans === 1;
    },
  });
  await confirm(site.page);
  await checkCompleted(site.page, 1);
  assert.equal(scans, 2);
  assert.deepEqual(site.writes, ["delete 12", "create 12"]);
  assert.equal(await checkpoint(site.page), null);
});

test("Firefox • an incomplete post-removal scan keeps the checkpoint and blocks the next listing", async (t) => {
  const options = {
    items: [...pair(), listing("16", "Chair", 14)],
    beforeInventory: ({ writes }) => {
      if (writes.length) options.brokenPage = true;
    },
  };
  const site = await marketplace(t, browser, options);
  await confirm(site.page);
  assert.match(await result(site.page), /HTTP 500/);
  assert.equal((await checkpoint(site.page)).stage, "removal pending");
  assert.deepEqual(site.writes, ["delete 14"]);
  assert.match(
    await diagnosticLog(site.page),
    /Phase — Confirming removal in Selling/,
  );
});

test("Firefox • newly pending replacement is reread after removal without repeating either write", async (t) => {
  let replacementReads = 0;
  const site = await marketplace(t, browser, {
    editor: (item) =>
      item.id === "100"
        ? { ...item, is_pending: ++replacementReads === 1 }
        : item,
    deleteResponse: ({ items }, id) => {
      assert.equal(replacementReads, 0);
      assert.equal(items.has("100"), false);
      return { marketplace_for_sale_item_delete: { for_sale_item_id: id } };
    },
  });
  site.page.setDefaultTimeout(15000);
  await confirm(site.page);
  await checkCompleted(site.page, 1);
  assert.deepEqual(site.writes, ["delete 12", "create 12"]);
  assert.equal(replacementReads, 2);
  assert.deepEqual(site.reads, ["12", "12", "100", "100"]);
});

test("Firefox • blocked stylesheets cannot push the panel below a long Selling page", async (t) => {
  const { page } = await marketplace(t, browser, {
    cards: '<div style="height:1900px">Selling</div>',
  });
  const styles = [];
  await page.route("**/assets/overlay.css*", (route) => {
    styles.push(new URL(route.request().url()).search);
    return route.abort();
  });
  await page.reload();
  await page.locator("#mrf-select-all").waitFor();
  const position = await page.locator("#mrf-select-btn").evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return {
      fixed: getComputedStyle(el).position,
      inside: rect.top >= 0 && rect.bottom <= innerHeight,
    };
  });
  assert.deepEqual(position, { fixed: "fixed", inside: true });
  assert.equal(styles.length, 2);
  assert.equal(styles.at(-1), "");
});

const duplicateNotice =
  "This looks like a duplicate so we didn’t post it. Delete it and try again.";
const repairLabel = "Delete & Relist";
const repairAction = (page) =>
  page
    .locator("#flagged")
    .getByRole("button", { name: repairLabel, exact: true });

function attentionRow(id, title, warning, key) {
  return `<article id="${key}">
    <a href="/marketplace/item/${id}/"><img width="140" height="140" alt="${title}"></a>
    <span class="notice">${warning}</span><span>${title}</span><span>$95</span>
    <span>Active · Listed on 12/29</span>
    <span>Listed on Marketplace · 0 clicks on listing</span>
    <button>Mark as sold</button><button>Offer shipping</button><button>Share</button><button>…</button>
  </article>`;
}

async function duplicateSite(t, options = {}) {
  const site = await marketplace(t, browser, {
    items: pair(),
    cards: `<section style="margin-left:360px">
      <h2>Your listings</h2>
      <h3>Needs attention</h3><button>Hide</button>
      ${attentionRow("12", "Bicycle", duplicateNotice, "flagged")}
      <h3>All listings</h3><button>Hide</button>
      <article id="ordinary"><a href="/marketplace/item/14/"><img width="140" height="140" alt="Table"></a><span>Table</span></article>
    </section>`,
    ...options,
  });
  site.page.setDefaultTimeout(20000);
  await repairAction(site.page).waitFor();
  return site;
}

async function approveRepair(page) {
  await repairAction(page).click();
  await button(page, repairLabel).click();
}

test("Firefox • duplicate repair deletes only the approved original, then creates and verifies one replacement", async (t) => {
  const site = await duplicateSite(t);
  const { page, items, writes, reads, creates } = site;
  const untouched = structuredClone(items.get("14"));
  await repairAction(page).click();
  await button(page, repairLabel).waitFor();
  assert.match(await dialog(page).innerText(), /Bicycle/);
  assert.doesNotMatch(await dialog(page).innerText(), /Table/);
  assert.deepEqual(writes, []);
  await button(page, repairLabel).click();
  assert.match(await result(page), /Relisting Completed:/);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.equal(items.has("12"), false);
  assert.deepEqual(items.get("14"), untouched);
  assert.equal(items.get("100").marketplace_listing_title, "Bicycle");
  assert.ok(reads.includes("100"));
  assert.deepEqual(creates[0].photo_ids, ["45", "46"]);
  assert.equal(creates[0].item_price.price, "95");
  assert.equal(await checkpoint(page), null);
  await button(page, "Reload Page").click();
  await dialog(page).waitFor({ state: "detached" });
});

test("Firefox • duplicate repair rejects synthetic approvals and cancellation leaves the listing intact", async (t) => {
  const { page, writes, items } = await duplicateSite(t);
  await repairAction(page).evaluate((el) => el.click());
  assert.equal(await dialog(page).count(), 0);
  await repairAction(page).click();
  await button(page, repairLabel).evaluate((el) => el.click());
  await button(page, "Cancel").click();
  await dialog(page).waitFor({ state: "detached" });
  assert.deepEqual(writes, []);
  assert.equal(items.has("12"), true);
  assert.equal(await checkpoint(page), null);
});

test("Firefox • duplicate repair rechecks the warning before acting on confirmation", async (t) => {
  const { page, writes, items } = await duplicateSite(t);
  await repairAction(page).click();
  await button(page, repairLabel).waitFor();
  await page.locator("#flagged .notice").evaluate((el) => {
    el.textContent = "This listing is active.";
  });
  await button(page, repairLabel).click();
  assert.match(await result(page), /Relisting Stopped:/);
  assert.deepEqual(writes, []);
  assert.equal(items.has("12"), true);
  assert.equal(await checkpoint(page), null);
});

test("Firefox • duplicate repair stops before creation if removal fails", async (t) => {
  const { page, writes, items } = await duplicateSite(t, {
    unconfirmedDelete: true,
  });
  await approveRepair(page);
  assert.match(await result(page), /Relisting Stopped:/);
  assert.deepEqual(writes, ["delete 12"]);
  assert.equal(items.has("12"), true);
  assert.equal((await checkpoint(page)).original, "12");
});

test("Firefox • duplicate repair never counts a newly flagged replacement as a success", async (t) => {
  const { page, writes, items } = await duplicateSite(t, {
    replacement: { is_duplicate: true },
  });
  await approveRepair(page);
  assert.match(await result(page), /Relisting Stopped:/);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.equal(items.get("100").is_duplicate, true);
  assert.equal((await checkpoint(page)).replacement, "100");
});

test("Firefox • duplicate repair preserves the recovery checkpoint across reload after a failed create", async (t) => {
  const { page, writes, items } = await duplicateSite(t, { createStatus: 500 });
  await approveRepair(page);
  assert.match(await result(page), /Relisting Stopped:/);
  assert.equal(items.has("12"), false);
  const pending = await checkpoint(page);
  assert.equal(pending.original, "12");
  assert.equal(pending.stage, "create pending");
  assert.equal(pending.replacement, null);
  await page.reload();
  await page.locator("#mrf-select-all").waitFor();
  assert.deepEqual(await checkpoint(page), pending);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
});

test("Firefox • duplicate repair excludes unrelated notices, mismatched links and warnings outside Needs attention", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: [...pair(), listing("16", "Chair", 14)],
    cards: `<section style="margin-left:360px">
    <h2>Your listings</h2><h3>Needs attention</h3><button>Hide</button>
    ${attentionRow("12", "Bicycle", "Your listing needs a new photo.", "photo")}
    ${attentionRow("14", "Bicycle", duplicateNotice, "wrong-title")}
    ${attentionRow("333", "Bicycle", duplicateNotice, "unknown-id").replace("Active ·", "Pending ·")}
    <h3>All listings</h3><button>Hide</button>
    ${attentionRow("12", "Bicycle", duplicateNotice, "outside-section")}
    <article id="ordinary"><a href="/marketplace/item/16/"><img width="140" height="140" alt="Chair"></a><span>Chair</span></article>
  </section>`,
  });
  await page.locator("#ordinary .mrf-pick-btn").waitFor();
  assert.equal(
    await page.getByRole("button", { name: repairLabel, exact: true }).count(),
    0,
  );
  assert.deepEqual(writes, []);
});

test("Firefox • duplicate repair is excluded from normal bulk and age selection", async (t) => {
  const { page, writes } = await duplicateSite(t);
  await page.click("#mrf-stale-btn");
  assert.ok(await page.isDisabled("#mrf-relist-btn"));
  await page.click("#mrf-select-all");
  await page.click("#mrf-relist-btn");
  await button(page, "Relist Selected").waitFor();
  assert.deepEqual(await dialog(page).getByRole("listitem").allTextContents(), [
    "Table",
  ]);
  await button(page, "Relist Selected").click();
  assert.match(await result(page), /Relisting Completed:/);
  assert.deepEqual(writes, ["delete 14", "create 14"]);
});

test("Firefox • a stale linkless warning cannot condemn a new listing that reuses its cover", async (t) => {
  const uri = "https://scontent.fbcdn.net/listing/cover-12.jpg";
  const photo = { image: { uri } };
  const site = await duplicateSite(t, {
    items: [{ ...listing("12", "Bicycle", 30), primary_listing_photo: photo }],
    cards: `<section style="margin-left:360px"><h2>Your listings</h2>
      <h3>Needs attention</h3>
      <article id="flagged"><img width="120" src="${uri}" alt="Listing photo">
        <div><span>This looks like a duplicate so we didn't post it.</span> <span>Delete it and try again.</span></div>
        <span>Bicycle</span>
      </article><h3>All listings</h3></section>`,
    replacement: { primary_listing_photo: photo },
  });
  await approveRepair(site.page);
  await checkCompleted(site.page, 1);
  assert.deepEqual(site.writes, ["delete 12", "create 12"]);
  assert.equal(await checkpoint(site.page), null);
});

test("Firefox • a changed account during the removal scan cannot create a replacement", async (t) => {
  const site = await marketplace(t, browser, {
    items: pair(),
    async beforeInventory({ page, writes }) {
      if (writes.length === 1)
        await page.evaluate(() => {
          window.fixture.seller = "55";
        });
    },
  });
  await confirm(site.page);
  assert.match(await result(site.page), /session changed/);
  assert.deepEqual(site.writes, ["delete 14"]);
  assert.equal((await checkpoint(site.page)).stage, "removal pending");
  assert.equal(await button(site.page, "Copy Listing Details").count(), 0);
});

test("Firefox • a previously seen ID in a create response never counts as a new listing", async (t) => {
  const site = await marketplace(t, browser, { items: pair() });
  await site.page.route("**/api/graphql/", (route) => {
    const op = new URLSearchParams(route.request().postData()).get(
      "fb_api_req_friendly_name",
    );
    if (op !== "useCometMarketplaceListingCreateMutation")
      return route.fallback();
    return route.fulfill({
      json: { data: { marketplace_listing_create: { listing: { id: "12" } } } },
    });
  });
  await confirm(site.page);
  assert.match(await result(site.page), /already present/);
  assert.deepEqual(site.writes, ["delete 14"]);
  assert.equal((await checkpoint(site.page)).stage, "create pending");
  assert.ok(site.items.has("12"));
});

test("Firefox • Needs Attention supports individual selection on a split link warning with only title and price", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: pair(),
    inventoryRow(row) {
      return { ...row, listing_price: { formatted_amount: "$95" } };
    },
    cards: `<section style="margin-left:360px"><h3>Needs attention</h3><button>Hide</button>
      <div id="flagged">
        <div role="button"><img width="140" height="140" alt="Cover"></div>
        <div><a href="/help"><span>This looks like a duplicate so we didn’t post it.</span> <strong>Delete it and try again.</strong></a>
        <span>Bicycle</span><span>$95</span><span>Active · Listed on 12/29</span>
        <button>Mark as sold</button></div>
      </div>
      <h3>All listings</h3><button>Hide</button>
      <article id="other"><a href="/marketplace/item/14/"><img width="140" height="140" alt="Table"></a></article>
    </section>`,
  });
  await repairAction(page).waitFor();
  const pick = page.locator("#flagged .mrf-pick-btn");
  assert.equal(await page.textContent("#flagged .mrf-age"), "30d");
  await page.click("#mrf-stale-btn");
  assert.equal(await pick.getAttribute("aria-pressed"), "false");
  await page.click("#mrf-select-all");
  assert.equal(await pick.getAttribute("aria-pressed"), "false");
  assert.equal(await page.textContent("#mrf-sel-count"), "1");
  await page.click("#mrf-deselect-all");
  await pick.click();
  assert.equal(await pick.getAttribute("aria-pressed"), "true");
  assert.equal(await page.textContent("#mrf-sel-count"), "1");
  await page.click("#mrf-relist-btn");
  await button(page, "Cancel").waitFor();
  assert.deepEqual(await dialog(page).getByRole("listitem").allTextContents(), [
    "Bicycle",
  ]);
  await button(page, "Cancel").click();
  assert.deepEqual(writes, []);
});

test("Firefox • Needs Attention recognizes explicit IDs with sparse titles and unique covers without warnings", async (t) => {
  const uri = "https://scontent.fbcdn.net/cover-table.jpg";
  const [bicycle, table] = pair();
  const { page, writes } = await marketplace(t, browser, {
    items: [bicycle, { ...table, primary_listing_photo: { image: { uri } } }],
    inventoryRow(row) {
      if (row.id === "12") delete row.marketplace_listing_title;
      return row;
    },
    cards: `<section style="margin-left:360px"><h2>Your listings</h2><h3>Needs Attention</h3>
      ${attentionRow("12", "Bicycle", duplicateNotice, "flagged")}
      <article id="other"><div role="button"><img width="140" height="140" src="${uri}"></div>
        <span>Review this listing.</span><span>Table</span><span>Active · Listed on 12/29</span>
      </article>
      <h3>All listings</h3></section>`,
  });
  await repairAction(page).waitFor();
  await page.locator("#flagged .mrf-pick-btn").click();
  await page.locator("#other .mrf-pick-btn").click();
  assert.equal(await page.textContent("#mrf-sel-count"), "2");
  assert.equal(await page.textContent("#other .mrf-age"), "2d");
  assert.equal(await page.locator("#other .renew-repair").count(), 0);
  assert.deepEqual(writes, []);
});

test("Firefox • Needs Attention refuses ambiguous labels, conflicting IDs, recycled rows, pending items and sidebars", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: [...pair(), listing("16", "Bicycle", 20)],
    cards: `<section style="margin-left:360px"><h2>Your listings</h2><h3>Needs attention</h3>
      <article id="ambiguous"><img width="140" height="140"><span>${duplicateNotice}</span><span>Bicycle</span><span>$95</span></article>
      ${attentionRow("14", "Bicycle", duplicateNotice, "wrong")}
      ${attentionRow("12", "Bicycle", duplicateNotice, "pending").replace("Active ·", "Pending ·")}
      <aside>${attentionRow("12", "Bicycle", duplicateNotice, "aside")}</aside>
      ${attentionRow("14", "Table", duplicateNotice, "flagged")}
      <h3>All listings</h3></section>`,
  });
  await repairAction(page).waitFor();
  assert.equal(await page.locator(".mrf-pick-btn").count(), 1);
  assert.equal(await page.locator(".renew-repair").count(), 1);
  await page
    .locator("#flagged a")
    .evaluate((link) => (link.href = "/marketplace/item/12/"));
  await page.locator("#flagged .mrf-pick-btn").waitFor({ state: "detached" });
  assert.equal(await page.locator(".renew-repair").count(), 0);
  assert.deepEqual(writes, []);
});

test("Firefox • an explicit Active Needs Attention row omitted from Selling is manual only, even with zero active inventory", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: [],
    cards: `<section style="margin-left:360px"><h3>Needs attention</h3>
      ${attentionRow("12", "Bicycle", duplicateNotice, "flagged")}
      ${attentionRow("14", "Table", duplicateNotice, "pending").replace("Active ·", "Pending ·")}
      <h3>All listings</h3></section>`,
  });
  await repairAction(page).waitFor();
  assert.equal(await page.locator(".mrf-pick-btn").count(), 1);
  await page.click("#mrf-select-all");
  assert.equal(await page.textContent("#mrf-sel-count"), "0");
  await page.locator("#flagged .mrf-pick-btn").click();
  assert.equal(await page.textContent("#mrf-sel-count"), "1");
  assert.equal(await page.isDisabled("#mrf-relist-btn"), false);
  await page.locator("#flagged").evaluate((card) => card.remove());
  await page.locator("#mrf-select-all").waitFor({ state: "detached" });
  assert.deepEqual(writes, []);
});
async function selectAttentionRow(page) {
  const pick = page.locator("#flagged .mrf-pick-btn");
  await pick.click();
  assert.equal(await pick.getAttribute("aria-pressed"), "true");
  assert.equal(await page.textContent("#mrf-sel-count"), "1");
  await page.click("#mrf-relist-btn");
}

function omittedAttentionOptions() {
  const items = pair();
  // The inventory endpoint can repeat an active row across pages while
  // omitting the duplicate. Item and editor reads still resolve both IDs.
  return {
    items,
    inventoryRow: (row) => (row.id === "12" ? { ...items[1] } : row),
    deleteResponse(_site, id) {
      assert.equal(id, "12");
      return { marketplace_listing_delete: { deleted_listing_id: id } };
    },
  };
}

for (const omitted of [false, true]) {
  test(`Firefox • manual Needs Attention selection verifies the replacement with the original ${omitted ? "omitted from" : "present in"} active inventory`, async (t) => {
    const { page, writes, reads, items, creates } = await duplicateSite(
      t,
      omitted ? omittedAttentionOptions() : {},
    );
    const untouched = structuredClone(items.get("14"));
    await selectAttentionRow(page);
    await button(page, "Relist Selected").waitFor();
    assert.deepEqual(
      await dialog(page).getByRole("listitem").allTextContents(),
      ["Bicycle"],
    );
    assert.deepEqual(writes, []);
    await button(page, "Relist Selected").click();
    assert.match(await result(page), /Relisting Completed:/);
    assert.deepEqual(writes, ["delete 12", "create 12"]);
    assert.equal(creates.length, 1);
    assert.equal(items.has("12"), false);
    assert.deepEqual(items.get("14"), untouched);
    assert.equal(items.get("100").marketplace_listing_title, "Bicycle");
    assert.ok(reads.includes("100"));
    assert.equal(await checkpoint(page), null);
  });
}

test("Firefox • manual Needs Attention selection stops before deletion if an omitted listing has a different verified title", async (t) => {
  const options = omittedAttentionOptions();
  options.items[0].marketplace_listing_title = "Unrelated desk";
  const { page, writes, reads, items, creates } = await duplicateSite(
    t,
    options,
  );
  await selectAttentionRow(page);
  const approve = button(page, "Relist Selected");
  await approve.or(button(page, "Reload Page")).waitFor();
  if (await approve.isVisible()) await approve.click();
  assert.match(await result(page), /Relisting Stopped:/);
  assert.ok(reads.includes("12"));
  assert.deepEqual(writes, []);
  assert.deepEqual(creates, []);
  assert.equal(items.get("12").marketplace_listing_title, "Unrelated desk");
  assert.equal(await checkpoint(page), null);
});

// Read the fixture's isolated extension database without opening a real profile.
async function savedListing(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("renew-recovery", 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      if (!db.objectStoreNames.contains("listings")) return null;
      const record = await new Promise((resolve, reject) => {
        const request = db
          .transaction("listings")
          .objectStore("listings")
          .get("99");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      if (!record) return null;
      const { value, photos, video } = record.payload;
      return {
        original: record.listing,
        value,
        photos: photos.map((p) => [p.type, p.size]),
        video: video ? await video.text() : null,
      };
    } finally {
      db.close();
    }
  });
}

async function retryCreation(page, fromPanel = false) {
  const trigger = fromPanel
    ? page
        .locator(".renew-backup-actions")
        .getByRole("button", { name: "Retry Creation" })
    : button(page, "Retry Creation");
  await trigger.click();
  await dialog(page)
    .getByRole("heading", { name: "Retry Creation?" })
    .waitFor();
  await button(page, "Retry Creation").click();
}

test("Firefox • backup survives reload and recreates the only listing using stored photo and video bytes", async (t) => {
  const options = { items: [withVideo()], createStatus: 500, viewerOnly: true };
  const site = await marketplace(t, browser, options);
  const { page, writes, creates } = site;
  page.setDefaultTimeout(20000);
  await confirm(page);
  assert.match(await result(page), /backup is saved/i);
  assert.deepEqual(site.viewerReads, ["12"]);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.equal((await checkpoint(page)).backup, true);
  const before = await savedListing(page);
  assert.equal(before.original, "12");
  assert.equal(before.value.description, "Good condition");
  assert.equal(before.value.sku, "SKU-12");
  assert.deepEqual(before.photos, [
    ["image/png", 68],
    ["image/png", 68],
  ]);
  assert.equal(before.video, "abcdef");
  assert.doesNotMatch(JSON.stringify(before), /fbcdn|fixture-session|fb_dtsg/);
  await reloadStopped(page);
  assert.deepEqual(await savedListing(page), before);
  options.createStatus = 0;
  await retryCreation(page, true);
  await checkCompleted(page, 1);
  assert.deepEqual(writes, ["delete 12", "create 12", "create 12"]);
  assert.deepEqual(creates[1], {
    ...creates[0],
    photo_ids: ["910001", "910002"],
    video_ids: ["888"],
  });
  assert.deepEqual(
    await page.evaluate(() => [
      window.fixture.photoFetches,
      window.fixture.videoFetches,
      window.fixture.chunks,
    ]),
    [0, 0, ["abc", "def"]],
  );
  assert.equal(await checkpoint(page), null);
  assert.equal(await savedListing(page), null);
});

test("Firefox • backup error dialog retry can be cancelled and never repeats the deletion", async (t) => {
  const options = { createStatus: 500 };
  const { page, writes } = await marketplace(t, browser, options);
  await confirm(page);
  await result(page);
  await button(page, "Retry Creation").evaluate((b) => b.click());
  assert.equal(
    await dialog(page).locator("h2").textContent(),
    "Relisting Stopped:",
  );
  const heading = dialog(page).getByRole("heading", {
    name: "Relisting Stopped:",
    exact: true,
  });
  const icon = heading.locator("svg.renew-stopped-icon");
  assert.equal(await icon.getAttribute("aria-hidden"), "true");
  assert.ok(await icon.isVisible());
  assert.deepEqual(
    await icon.evaluate((el) => [
      getComputedStyle(el.querySelector("path")).fill,
      getComputedStyle(el.closest("dialog")).borderTopColor,
    ]),
    ["rgb(255, 135, 128)", "rgb(255, 135, 128)"],
  );
  assert.ok(await icon.evaluate((el) => el === el.parentNode.firstChild));
  await button(page, "Retry Creation").click();
  await button(page, "Cancel").waitFor();
  assert.equal(await dialog(page).locator(".renew-stopped-icon").count(), 0);
  await button(page, "Cancel").click();
  await dialog(page).waitFor({ state: "detached" });
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.ok(await savedListing(page));
  options.createStatus = 0;
  await retryCreation(page, true);
  await checkCompleted(page, 1);
  assert.deepEqual(writes, ["delete 12", "create 12", "create 12"]);
  assert.equal(await savedListing(page), null);
});

test("Firefox • backup media failure or storage failure prevents any deletion", async (t) => {
  for (const opt of [
    { photoFailure: 2 },
    { viewerOnly: true, viewer: (target) => ({ ...target, id: "555" }) },
    {},
  ]) {
    const { page, writes, items } = await marketplace(t, browser, opt);
    if (!Object.keys(opt).length)
      await page.evaluate(() => {
        IDBFactory.prototype.open = () => {
          throw new DOMException("full", "QuotaExceededError");
        };
      });
    await confirm(page);
    assert.match(await result(page), /Relisting Stopped:/);
    assert.deepEqual(writes, []);
    assert.equal(items.has("12"), true);
    assert.equal(await checkpoint(page), null);
    assert.equal(await button(page, "Retry Creation").count(), 0);
  }
});

test("Firefox • backup retry blocks a returned original and a matching title even if inactive", async (t) => {
  for (const id of ["12", "77"]) {
    const { page, items, writes } = await marketplace(t, browser, {
      createStatus: 500,
    });
    await confirm(page);
    await result(page);
    items.set(id, { ...listing(id, "Bicycle", 2), is_pending: true });
    await retryCreation(page);
    assert.match(await result(page), /original is still|title is already/);
    assert.deepEqual(writes, ["delete 12", "create 12"]);
    assert.equal(await page.evaluate(() => window.fixture.photoUploads), 0);
    assert.ok(await savedListing(page));
  }
});

test("Firefox • backup retry keeps the backup if a photo re-upload fails and requires explicit discard", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    createStatus: 500,
    photoUploadFailure: 2,
  });
  await confirm(page);
  await result(page);
  await retryCreation(page);
  assert.match(await result(page), /Relisting Stopped:/);
  assert.equal(await page.evaluate(() => window.fixture.photoUploads), 2);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.ok(await savedListing(page));
  await page.keyboard.press("Escape");
  const discard = page.getByRole("button", { name: "Discard Backup" });
  await discard.click();
  await button(page, "Cancel").click();
  await discard.waitFor();
  assert.ok(await savedListing(page));
  await discard.click();
  await button(page, "I Reviewed Marketplace").click();
  await dialog(page).waitFor({ state: "detached" });
  assert.equal(await savedListing(page), null);
  assert.equal(await checkpoint(page), null);
});

test("Firefox • backup retry stops if an existing copy appears during media upload", async (t) => {
  let checked = 0;
  const options = {
    createStatus: 500,
    beforeInventory(site) {
      if (site.writes.length === 2 && ++checked === 2)
        site.items.set("832", listing("832", "Bicycle", 0));
    },
  };
  const { page, writes } = await marketplace(t, browser, options);
  await confirm(page);
  await result(page);
  options.createStatus = 0;
  await retryCreation(page);
  assert.match(await result(page), /title is already/);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.equal(await page.evaluate(() => window.fixture.photoUploads), 2);
  assert.ok(await savedListing(page));
});

test("Firefox • backup retry observes a server pause before media or listing writes", async (t) => {
  const { page, writes } = await marketplace(t, browser, { createStatus: 503 });
  await confirm(page);
  assert.match(await result(page), /requested a pause/);
  await retryCreation(page);
  assert.match(await result(page), /requested a pause/);
  assert.equal(await page.evaluate(() => window.fixture.photoUploads), 0);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.ok(await savedListing(page));
});

function omittedRemovalFixture() {
  const options = omittedAttentionOptions();
  options.items[0].listing_photos = Array.from({ length: 10 }, (_, i) => ({
    id: String(500 + i),
  }));
  // Neither inventory absence nor a stale card proves that this item was
  // removed. Keep two full pages after deletion so a first-page check fails.
  options.items.push(listing("16", "Chair", 4));
  const evidence = { pages: [], viewer: [], editor: [], ambiguous: false };
  return {
    evidence,
    options: {
      ...options,
      deleteResponse: () => ({
        marketplace_listing_delete: { client_mutation_id: "-1" },
      }),
      beforeInventory({ writes }, cursor) {
        if (writes.length === 1) evidence.pages.push(cursor ?? "first");
      },
      deletedViewer(id) {
        evidence.viewer.push(id);
        return evidence.ambiguous ? {} : { target: null };
      },
      deletedEditor(id) {
        evidence.editor.push(id);
        return evidence.ambiguous ? {} : { listing: null };
      },
    },
  };
}

test("Firefox • an inconclusive removal of an omitted Needs Attention card requires direct absence and repeated complete scans", async (t) => {
  const { options, evidence } = omittedRemovalFixture();
  const { page, writes, creates, reads, items } = await duplicateSite(
    t,
    options,
  );
  await selectAttentionRow(page);
  await button(page, "Relist Selected").click();
  await checkCompleted(page, 1);
  assert.deepEqual(evidence.pages.slice(0, 4), ["first", "1", "first", "1"]);
  assert.ok(evidence.viewer.includes("12"));
  assert.ok(evidence.editor.includes("12"));
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.equal(creates.length, 1);
  assert.deepEqual(
    creates[0].photo_ids,
    options.items[0].listing_photos.map(({ id }) => id),
  );
  assert.equal(items.has("12"), false);
  assert.ok(reads.includes("100"));
  assert.equal(await checkpoint(page), null);
  assert.equal(await savedListing(page), null);
});

for (const [response, value] of [
  ["a conflicting deletion ID", { deleted_listing_id: "14" }],
  ["an explicit failure", { success: false }],
]) {
  test(`Firefox • ${response} for an omitted Needs Attention card blocks creation even when reads would return null`, async (t) => {
    const { options } = omittedRemovalFixture();
    const { page, writes, creates, items } = await duplicateSite(t, {
      ...options,
      deleteResponse: () => ({ marketplace_listing_delete: value }),
    });
    await approveRepair(page);
    assert.match(await result(page), /Relisting Stopped:/);
    assert.deepEqual(writes, ["delete 12"]);
    assert.equal(items.has("14"), true);
    assert.deepEqual(creates, []);
    assert.equal((await checkpoint(page)).stage, "removal pending");
    assert.equal((await savedListing(page)).photos.length, 10);
    assert.equal(await button(page, "Retry Creation").count(), 0);
  });
}

test("Firefox • inconclusive removal cannot advance while the omitted Needs Attention item still resolves", async (t) => {
  const { options } = omittedRemovalFixture();
  const { page, writes, creates, items } = await duplicateSite(t, {
    ...options,
    keepOriginal: true,
  });
  await approveRepair(page);
  assert.match(await result(page), /Relisting Stopped:/);
  assert.equal(items.has("12"), true);
  assert.deepEqual(writes, ["delete 12"]);
  assert.deepEqual(creates, []);
  assert.equal((await checkpoint(page)).stage, "removal pending");
  assert.equal((await savedListing(page)).original, "12");
  assert.equal(await button(page, "Retry Creation").count(), 0);
});

test("Firefox • Verify Removal after ambiguous Needs Attention reads recovers the ten-photo backup without another deletion", async (t) => {
  const { options, evidence } = omittedRemovalFixture();
  // The editor can assign fresh IDs to all ten uploaded photos.
  options.replacement = {
    listing_photos: Array.from({ length: 10 }, (_, i) => ({
      id: String(800 + i),
    })),
  };
  evidence.ambiguous = true;
  const { page, writes, creates, reads, items } = await duplicateSite(
    t,
    options,
  );
  await approveRepair(page);
  assert.match(await result(page), /Relisting Stopped:/);
  assert.match(await diagnosticLog(page), /Removal response — inconclusive/);
  assert.deepEqual(writes, ["delete 12"]);
  assert.equal(items.has("12"), false);
  assert.equal((await checkpoint(page)).stage, "removal pending");
  assert.equal((await savedListing(page)).photos.length, 10);
  assert.equal(await button(page, "Retry Creation").count(), 0);
  await reloadStopped(page);
  await dialog(page).waitFor({ state: "detached" });
  await page.locator(".renew-backup-actions").waitFor();
  const panel = page.locator(".renew-backup-actions");
  const verify = panel.getByRole("button", {
    name: "Verify Removal",
    exact: true,
  });
  await verify.waitFor();
  await panel.getByRole("button", { name: "Download Backup" }).waitFor();
  assert.equal(
    await panel.getByRole("button", { name: "Retry Creation" }).count(),
    0,
  );
  assert.deepEqual(writes, ["delete 12"]);
  evidence.viewer.length = 0;
  evidence.editor.length = 0;
  evidence.ambiguous = false;
  await verify.click();
  await button(page, "Retry Creation").waitFor({ timeout: 30000 });
  assert.deepEqual(writes, ["delete 12"]);
  assert.equal(await page.evaluate(() => window.fixture.photoUploads), 0);
  await button(page, "Retry Creation").click();
  await checkCompleted(page, 1);
  assert.ok(evidence.viewer.includes("12"));
  assert.ok(evidence.editor.includes("12"));
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  assert.equal(creates.length, 1);
  assert.deepEqual(
    creates[0].photo_ids,
    Array.from({ length: 10 }, (_, i) => String(910001 + i)),
  );
  assert.equal(items.get("100").marketplace_listing_title, "Bicycle");
  assert.deepEqual(
    items.get("100").listing_photos,
    options.replacement.listing_photos,
  );
  assert.equal(await page.evaluate(() => window.fixture.photoFetches), 10);
  assert.ok(reads.includes("100"));
  assert.equal(await checkpoint(page), null);
  assert.equal(await savedListing(page), null);
});

test("Firefox • Download Backup saves every file locally and preserves the retry checkpoint", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: [withVideo()],
    createStatus: 500,
  });
  page.setDefaultTimeout(15000);
  await confirm(page);
  assert.match(await result(page), /backup is saved/i);
  await reloadStopped(page);
  const actions = page.locator(".renew-backup-actions");
  const download = actions.getByRole("button", {
    name: "Download Backup",
    exact: true,
  });
  await download.waitFor();
  const boxes = await actions.locator("button").evaluateAll((buttons) =>
    buttons.map((el) => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return {
        x,
        y,
        width,
        height,
        fits:
          el.scrollWidth <= el.clientWidth &&
          el.scrollHeight <= el.clientHeight,
      };
    }),
  );
  assert.equal(boxes.length, 3);
  for (const [i, box] of boxes.entries()) {
    assert.ok(box.fits && Math.abs(box.width - boxes[0].width) < 1);
    assert.equal(box.y, boxes[0].y);
    if (i) assert.ok(box.x >= boxes[i - 1].x + boxes[i - 1].width + 4);
  }
  const saved = await savedListing(page);
  const pending = await checkpoint(page);
  const counters = () =>
    page.evaluate(() => [
      window.fixture.photoFetches,
      window.fixture.videoFetches,
      window.fixture.photoUploads,
    ]);
  const before = await counters();
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    download.click(),
  ]);
  assert.equal(file.suggestedFilename(), "RE-new-listing-12.zip");
  const zip = await file.path();
  const listing = JSON.parse(
    execFileSync(
      process.env.PYTHON ||
        (process.platform === "win32" ? "python" : "python3"),
      [
        "-c",
        [
          "import sys, zipfile, json",
          "with zipfile.ZipFile(sys.argv[1]) as archive:",
          "    assert archive.testzip() is None",
          "    assert len(archive.namelist()) == 5",
          "    assert b'Good condition' in archive.read('listing.txt')",
          "    for n in ('01', '02'):",
          "        data = archive.read('photos/' + n + '.png')",
          "        assert len(data) == 68 and data[1:4] == b'PNG'",
          "    assert archive.read('video/01.mp4') == b'abcdef'",
          "    print(json.dumps(json.loads(archive.read('listing.json'))))",
        ].join("\n"),
        zip,
      ],
      { encoding: "utf8" },
    ),
  );
  assert.equal(listing.original_id, "12");
  assert.deepEqual(listing.listing, saved.value);
  assert.equal(listing.media.length, 3);
  assert.deepEqual(await counters(), before);
  assert.deepEqual(await savedListing(page), saved);
  assert.deepEqual(await checkpoint(page), pending);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
  await actions.getByRole("button", { name: "Retry Creation" }).waitFor();
});

test("Firefox • changed photo IDs after JPEG re-encoding verify in order", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    photoPatterns: { 45: 1, 46: 2, 145: 1, 146: 2 },
    photoJPEGIds: ["145", "146"],
    replacement: { listing_photos: [{ id: "145" }, { id: "146" }] },
  });
  await confirm(page);
  await checkCompleted(page, 1);
  assert.equal(await savedListing(page), null);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
});

test("Firefox • Verify Listing rejects swapped photos and rechecks an existing replacement without another write", async (t) => {
  const { page, writes, items } = await marketplace(t, browser, {
    photoPatterns: { 45: 1, 46: 2, 145: 2, 146: 1, 245: 1, 246: 2 },
    replacement: { listing_photos: [{ id: "145" }, { id: "146" }] },
  });
  page.setDefaultTimeout(15000);
  await confirm(page);
  assert.match(await result(page), /Relisting Stopped:/);
  assert.match(await diagnosticLog(page), /PHOTO_COMPARISON_FAILED/);
  const pending = await checkpoint(page);
  assert.equal(pending.stage, "replacement created");
  const saved = await savedListing(page);
  assert.ok(saved);
  items.get("100").listing_photos = [{ id: "245" }, { id: "246" }];
  await page.reload();
  const panel = page.locator(".renew-backup-actions");
  const verify = panel.getByRole("button", { name: "Verify Listing" });
  await verify.waitFor();
  assert.equal(
    await panel.getByRole("button", { name: "Retry Creation" }).count(),
    0,
  );
  await verify.click();
  await button(page, "Clear Backup").waitFor();
  assert.match(await dialog(page).innerText(), /Listing Verified:/);
  await button(page, "Cancel").click();
  await verify.waitFor();
  assert.deepEqual(await savedListing(page), saved);
  assert.deepEqual(await checkpoint(page), pending);
  await verify.click();
  await button(page, "Clear Backup").click();
  await dialog(page).waitFor({ state: "detached" });
  assert.equal(await savedListing(page), null);
  assert.equal(await checkpoint(page), null);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
});

test("Firefox • Download Backup remains available when inventory fails and rejects a stale checkpoint", async (t) => {
  const options = { createStatus: 500 };
  const { page, items, writes } = await marketplace(t, browser, options);
  page.setDefaultTimeout(12000);
  await confirm(page);
  assert.match(await result(page), /backup is saved/i);
  const saved = await savedListing(page);
  items.set("14", listing("14", "Table", 3));
  items.set("16", listing("16", "Chair", 7));
  options.brokenPage = true;
  await page.reload();
  const panel = page.locator(".renew-backup-actions");
  const download = panel.getByRole("button", { name: "Download Backup" });
  await download.waitFor();
  assert.match(await page.textContent(".renew-feedback"), /Scan incomplete/);
  assert.equal(await panel.locator("button").count(), 1);
  let downloads = 0;
  page.on("download", () => downloads++);
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    download.click(),
  ]);
  assert.equal(await file.failure(), null);
  await page.evaluate(() => {
    const key = "renew.pending.99";
    const meta = JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key, JSON.stringify({ ...meta, time: meta.time + 1 }));
  });
  await download.click();
  assert.match(await result(page), /Backup Download Failed:/);
  assert.equal(downloads, 1);
  assert.deepEqual(await savedListing(page), saved);
  assert.deepEqual(writes, ["delete 12", "create 12"]);
});

test("Firefox • an unused video upload host no longer stops the listing", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: [withVideo()],
    videoConfig: {
      video_upload_config: JSON.stringify(uploaderRoutes),
      chunk_receive_uri: badVideoRoute,
      other: { start_uri: "invalid" },
    },
  });
  await confirm(page);
  await checkCompleted(page, 1);
  assert.deepEqual(
    await page.evaluate(() => [
      window.fixture.videoConfigReads,
      window.fixture.videoFetches,
      window.fixture.videoUploads,
      window.fixture.chunks,
    ]),
    [0, 1, 1, ["abc", "def"]],
  );
  assert.deepEqual(writes, ["delete 12", "create 12"]);
});

test("Firefox • video upload host fallback reads the live composer once before a single upload", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: [withVideo()],
    videoConfig: { ...uploaderRoutes, receive_uri: badVideoRoute },
    liveVideoConfig: JSON.stringify({ video_upload_config: uploaderRoutes }),
  });
  await confirm(page);
  await checkCompleted(page, 1);
  assert.deepEqual(
    await page.evaluate(() => [
      window.fixture.videoConfigReads,
      window.fixture.videoFetches,
      window.fixture.videoUploads,
      window.fixture.chunks,
    ]),
    [1, 1, 1, ["abc", "def"]],
  );
  assert.deepEqual(writes, ["delete 12", "create 12"]);
});

test("Firefox • invalid video upload hosts in both configurations stop before transfer and deletion", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: [withVideo()],
    videoConfig: { ...uploaderRoutes, receive_uri: badVideoRoute },
    liveVideoConfig: { ...uploaderRoutes, start_uri: badVideoRoute },
  });
  await confirm(page);
  assert.match(await result(page), /No approved video upload host for start/);
  const log = await diagnosticLog(page);
  assert.match(log, /VIDEO_UPLOAD_ENDPOINT/);
  assert.match(log, /Video routes — start upload, receive missing, rejected 1/);
  assert.match(log, /Video routes — start missing, receive upload, rejected 1/);
  assert.doesNotMatch(log, /untrusted|private-value|https?:\/\//);
  assert.deepEqual(
    await page.evaluate(() => [
      window.fixture.videoConfigReads,
      window.fixture.videoFetches,
      window.fixture.videoUploads,
      window.fixture.chunks,
    ]),
    [1, 0, 0, []],
  );
  assert.deepEqual(writes, []);
  assert.equal(await checkpoint(page), null);
});

test("Firefox • the toolbox restores both collapsed and expanded states on reload", async (t) => {
  const { page, writes } = await marketplace(t, browser);
  const header = page.locator(".mrf-panel-head");
  const body = page.locator("#mrf-panel-relist");
  for (const expanded of [false, true]) {
    await header.click();
    await page.reload();
    await page.locator(".mrf-refresh:enabled").waitFor();
    assert.equal(await header.getAttribute("aria-expanded"), String(expanded));
    assert.equal(await body.isVisible(), expanded);
  }
  assert.deepEqual(writes, []);
});

test("Firefox • manual refresh bypasses cache while collapsed and keeps only eligible selections", async (t) => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const site = await marketplace(t, browser, {
    items: pair(),
    beforeInventory: async (site) => {
      if (site.inventoryPages === 3) {
        started.resolve();
        await finish.promise;
      }
    },
  });
  const { page, items, writes } = site;
  await page.click("#mrf-select-all");
  const refresh = page.getByRole("button", { name: "Refresh listings" });
  await page.click(".mrf-panel-head");
  items.delete("14");
  items.set("16", listing("16", "Desk", 20));
  try {
    await refresh.click();
    await waitForRequest(started);
    assert.ok(await refresh.isDisabled());
    assert.equal(await refresh.getAttribute("aria-busy"), "true");
  } finally {
    finish.resolve();
  }
  await page.locator(".mrf-refresh:enabled").waitFor();
  assert.equal(site.inventoryPages, 4);
  assert.equal(
    await page.getAttribute(".mrf-panel-head", "aria-expanded"),
    "false",
  );
  await page.click(".mrf-panel-head");
  assert.equal(await page.textContent("#mrf-sel-count"), "1");
  await page.click("#mrf-relist-btn");
  await button(page, "Relist Selected").waitFor();
  assert.deepEqual(await dialog(page).getByRole("listitem").allTextContents(), [
    "Bicycle",
  ]);
  await button(page, "Cancel").click();
  await refresh.press("Enter");
  await page.locator(".mrf-refresh:enabled").waitFor();
  assert.equal(site.inventoryPages, 6);
  assert.equal(
    await page.getAttribute(".mrf-panel-head", "aria-expanded"),
    "true",
  );
  assert.deepEqual(writes, []);
});

// Inject the Firefox timeout at the fetch boundary after one delete. The
// Marketplace fixture still observes and counts every real mutation.
async function timeoutRemovalRead(page, attempts) {
  await page.evaluate((failAt) => {
    const send = window.fetch.bind(window);
    let deletes = 0,
      creates = 0;
    const cursors = (window.fixture.removalCursors = []);
    window.fetch = async (url, init) => {
      const form = init?.body;
      const op =
        form instanceof URLSearchParams && form.get("fb_api_req_friendly_name");
      if (op === "useCometMarketplaceForSaleItemDeleteMutation") deletes++;
      if (op === "useCometMarketplaceListingCreateMutation") creates++;
      if (
        deletes === 1 &&
        !creates &&
        op === "MarketplaceYouSellingFastActiveSectionPaginationQuery"
      ) {
        cursors.push(JSON.parse(form.get("variables")).cursor ?? "first");
        if (failAt.includes(cursors.length))
          throw new DOMException("Timed out", "TimeoutError");
      }
      return send(url, init);
    };
  }, attempts);
}

test("Firefox • a fifth-page removal timeout restarts both absence checks and completes the next listing", async (t) => {
  const { page, writes } = await marketplace(t, browser, {
    items: [
      listing("12", "Bicycle", 30),
      listing("14", "Table", 35),
      ...["16", "18", "20", "22"].map((id, i) => listing(id, "Other " + i, 2)),
    ],
    deleteResponse: () => ({ renamed_mutation: { client_mutation_id: "-1" } }),
  });
  page.setDefaultTimeout(20000);
  // One complete absence scan, then a timeout at the last cursor.
  await timeoutRemovalRead(page, [10]);
  await page.click("#mrf-stale-btn");
  await page.click("#mrf-relist-btn");
  await button(page, "Relist Selected").click();
  await dialog(page)
    .getByText(/Retrying removal verification 1 of 2/)
    .waitFor();
  assert.deepEqual(writes, ["delete 14"]);
  assert.equal((await checkpoint(page)).stage, "removal pending");
  await checkCompleted(page, 2);
  const scan = ["first", "1", "2", "3", "4"];
  assert.deepEqual(await page.evaluate(() => window.fixture.removalCursors), [
    ...scan,
    ...scan,
    ...scan,
    ...scan,
  ]);
  assert.deepEqual(writes, [
    "delete 14",
    "create 14",
    "delete 12",
    "create 12",
  ]);
  assert.equal(await checkpoint(page), null);
});

test("Firefox • persistent removal timeout retains the backup after two read retries", async (t) => {
  const { page, writes } = await marketplace(t, browser, { items: pair() });
  await timeoutRemovalRead(page, [1, 2, 3, 4]);
  await confirm(page);
  assert.match(await result(page), /timed out after two retries/);
  assert.deepEqual(await page.evaluate(() => window.fixture.removalCursors), [
    "first",
    "first",
    "first",
  ]);
  assert.deepEqual(writes, ["delete 14"]);
  assert.equal((await checkpoint(page)).stage, "removal pending");
  assert.equal((await savedListing(page)).original, "14");
  assert.match(await diagnosticLog(page), /REMOVAL_TIMEOUT/);
});

test("Firefox • a checkpoint change during removal timeout backoff blocks creation", async (t) => {
  const { page, writes } = await marketplace(t, browser, { items: pair() });
  await timeoutRemovalRead(page, [1]);
  await confirm(page);
  await dialog(page)
    .getByText(/Retrying removal verification 1 of 2/)
    .waitFor({ timeout: 15000 });
  await page.evaluate(() => {
    const key = "renew.pending.99";
    const record = JSON.parse(localStorage.getItem(key));
    localStorage.setItem(
      key,
      JSON.stringify({ ...record, time: record.time + 1 }),
    );
  });
  assert.match(await result(page), /saved operation has changed/);
  assert.deepEqual(writes, ["delete 14"]);
  assert.equal((await checkpoint(page)).stage, "removal pending");
});
