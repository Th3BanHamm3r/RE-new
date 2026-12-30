/* global Renew, RenewMedia */
(() => {
  "use strict";
  // A queued injection can arrive after navigation. Never start outside
  // Selling, and reuse the controller if Firefox injects twice in a document.
  if (!Renew.selling(location.href) || location.hash === "#renew-helper")
    return;
  const controllerKey = "__renewSellingController";
  if (globalThis[controllerKey]) {
    globalThis[controllerKey]();
    return;
  }
  const { check, operations } = Renew;

  // Use the signed 1.0.2 order with a Selling check after each write.
  const RELIST_STAGES = Object.freeze([
    "Reading listing details…",
    "Preparing listing media…",
    "Removing the original listing…",
    "Creating the refreshed listing…",
    "Finishing refreshed listing…",
  ]);
  const RELIST_STAGE_COUNT = RELIST_STAGES.length;
  const STOPPED_TITLE = "Relisting Stopped:";
  const COMPLETE_TITLE = "Relisting Completed:";
  const PARTIAL_TITLE = "Relisting Completed with Errors:";
  const RETRY_FAILED = "Retry Failed";
  const svgNamespace = "http://www.w3.org/2000/svg";
  const PANEL_ID = "mrf-select-btn",
    RELIST_BUTTON_ID = "mrf-relist-btn";
  const marketplaceState = { active_listings: [], sync_done: false };
  // A short-lived, tab-local copy is only for drawing the toolbox.
  // Every relist and every removal/replacement check still reads Selling.
  let panelInventory = null,
    collapsed = false;
  function rememberInventory(session, listings) {
    panelInventory = {
      seller: session.user,
      listings,
      expires: performance.now() + 60000,
    };
  }
  let staleDaysThreshold = 30,
    panelInitialized = false,
    selectedListingIds = [];
  let current = null,
    running = false,
    suspended = false,
    epoch = 0,
    pendingScan = null,
    panelNode = null,
    styleNode = null;
  let stoppedUntil = 0,
    currentDialog = null;
  const delays = new Map(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const checkpointKey = (actor) => "renew.pending." + actor;
  const pageActive = () =>
    !suspended &&
    location.hash !== "#renew-helper" &&
    Renew.selling(location.href);
  const cards = new Map();
  const boundCard = new WeakMap();
  const photoIds = new Map();
  let selection = new Set();
  let rows = new Map();
  const node = (tag, cls = "", text = "") => {
    const element = document.createElement(tag);
    element.className = cls;
    element.textContent = text;
    return element;
  };
  // Reports are visible to the page and may be copied. Describe only known
  // fields and their shapes. Never serialize records, requests or exceptions.
  function fieldType(value) {
    if (value === undefined) return "absent";
    if (value === null) return "null";
    if (Array.isArray(value)) return "array(" + value.length + ")";
    if (typeof value === "string" && !value.trim()) return "blank";
    return typeof value;
  }
  function amountType(value) {
    if (typeof value === "number")
      return Number.isSafeInteger(value) && value >= 0
        ? "number/whole"
        : Number.isFinite(value) && value >= 0
          ? "number/fractional or out of range"
          : "number/invalid";
    if (typeof value !== "string" || !value.trim()) return fieldType(value);
    const text = value.trim();
    if (/^\d+$/.test(text)) return "string/whole";
    if (/^\d+\.0+$/.test(text)) return "string/zero decimal";
    if (/^\d+\.\d+$/.test(text)) return "string/fractional";
    if (/^(?:US)?\$|^USD\s/i.test(text)) return "string/currency label";
    return "string/other";
  }
  function priceShape(record) {
    if (!record || typeof record !== "object") return amountType(record);
    return [
      "amount",
      "amount_in_hundredths",
      "formatted_amount",
      "currency",
      "currency_code",
    ]
      .map(
        (key) =>
          key +
          "=" +
          (key.startsWith("currency")
            ? fieldType(record[key])
            : amountType(record[key])),
      )
      .join(", ");
  }
  function shippingShape(data) {
    const modes = data?.delivery_types;
    const list = Array.isArray(modes)
      ? "[" +
        modes
          .slice(0, 12)
          .map(
            (mode) =>
              Renew.deliveryMode(mode) ?? "unsupported/" + fieldType(mode),
          )
          .join(", ") +
        (modes.length > 12 ? ", …]" : "]")
      : fieldType(modes);
    const flag = (value) =>
      typeof value === "boolean" ? String(value) : fieldType(value);
    return [
      "delivery_types=" + list,
      "shipping_offered=" + flag(data?.shipping_offered),
      "is_shipping_offered=" + flag(data?.is_shipping_offered),
      "shipping_profile=" + fieldType(data?.shipping_profile),
      "shipping_profile.is_enabled=" + flag(data?.shipping_profile?.is_enabled),
      "fixed_cost_shipping_options.nodes=" +
        fieldType(data?.shipping_profile?.fixed_cost_shipping_options?.nodes),
      "fixed_cost_shipping_options.edges=" +
        fieldType(data?.shipping_profile?.fixed_cost_shipping_options?.edges),
      ...[
        "shipping_price",
        "shipping_label_price",
        "shipping_cost_range_lower_cost",
        "shipping_cost_range_upper_cost",
      ].map((key) => key + "=" + amountType(data?.[key])),
      ...[
        "shipping_cost_option",
        "shipping_service_type",
        "shipping_options_data",
        "shipping_label_rate_code",
        "shipping_label_rate_type",
        "shipping_package_weight",
        "shipping_calculation_logic_version",
        "commerce_shipping_carrier",
        "commerce_shipping_carriers",
      ].map((key) => key + "=" + fieldType(data?.[key])),
    ].join(", ");
  }
  function visibilityShape(data) {
    return ["hidden_from_friends", "hidden_from_friends_visibility"]
      .map((field) => {
        const value = data?.[field];
        const token = Renew.visibilityEnum(value);
        // Only bounded enum-like strings and boolean values are reported.
        // Never include a free-form value from a Facebook response.
        const summary =
          typeof value === "boolean"
            ? String(value)
            : token &&
                (token === token.toUpperCase() ||
                  (token === token.toLowerCase() && token.includes("_")) ||
                  /^(true|false)$/i.test(token) ||
                  /^(hidden_from_friends|not_hidden_from_friends|visible_to_friends)$/i.test(
                    token,
                  ))
              ? token
              : fieldType(value);
        return field + "=" + summary;
      })
      .join(", ");
  }

  function batchReport(total) {
    const origin = performance.now(),
      utc = new Date().toISOString();
    const entries = [];
    let omitted = 0,
      requests = 0,
      index = 0,
      stage = "Starting";
    let creation = "not attempted",
      removal = "not attempted";
    const elapsed = () => Math.round(performance.now() - origin);
    function event(text) {
      if (entries.length === 160) {
        entries.shift();
        omitted++;
      }
      entries.push("+" + elapsed() + " ms  " + text);
    }
    return {
      event,
      phase(label) {
        stage = label;
        event("Phase — " + label);
      },
      item(number) {
        index = number;
        creation = removal = "not attempted";
        if (number) event("Listing " + number + " of " + total);
      },
      request(label) {
        const name = "#" + ++requests + " " + label;
        const start = elapsed();
        if (label === operations.create) creation = "sent, outcome unconfirmed";
        if (label === operations.remove) removal = "sent, outcome unconfirmed";
        event(name + " started");
        return (status) =>
          event(
            name + " HTTP " + status + " in " + (elapsed() - start) + " ms",
          );
      },
      checkpoint(step) {
        if (step === "replacement created")
          creation = "replacement ID received";
        if (step === "create pending") removal = "confirmed";
        if (step === "complete") creation = "replacement verified";
        event("Checkpoint — " + step);
      },
      record(label, data, expected) {
        const owner = [
          data?.seller_id,
          data?.seller?.id,
          data?.owner?.id,
          data?.marketplace_listing_seller?.id,
        ].some((id) => id != null);
        event(
          label +
            " — ID " +
            (Renew.exactId(data?.id) === expected
              ? "matches"
              : "missing or mismatched") +
            ", seller evidence " +
            (owner ? "present" : "absent") +
            ", active status " +
            (Renew.active(data) ? "confirmed" : "partial or inactive"),
        );
        event(label + ".listing_price — " + priceShape(data?.listing_price));
        event(label + ".delivery — " + shippingShape(data));
        event(label + ".visibility — " + visibilityShape(data));
        event(
          label +
            " fields — " +
            [
              "marketplace_listing_title",
              "redacted_description",
              "marketplace_listing_category_id",
              "marketplace_listing_virtual_taxonomy_category",
              "sku",
              "delivery_types",
              "listing_photos",
              "pre_recorded_videos",
              "attribute_data",
            ]
              .map((field) => field + "=" + fieldType(data?.[field]))
              .join(", "),
        );
      },
      createPayload(data) {
        event(
          "Create payload price — amount=" +
            amountType(data?.item_price?.price) +
            ", currency=" +
            fieldType(data?.item_price?.currency),
        );
        event(
          "Create payload fields — " +
            [
              "title",
              "description",
              "category_id",
              "sku",
              "latitude",
              "longitude",
              "photo_ids",
              "video_ids",
              "attribute_data_json",
              "serialized_verticals_data",
              "product_hashtag_names",
              "xpost_target_ids",
              "surface",
              "quantity",
              "variants",
              "is_preview",
            ]
              .map((key) => key + "=" + fieldType(data?.[key]))
              .join(", "),
        );
        if (data?.description && typeof data.description === "object")
          event(
            "Create payload description.text — " +
              fieldType(data.description.text),
          );
        event("Create payload delivery — " + shippingShape(data));
        event("Create payload visibility — " + visibilityShape(data));
      },
      render(error, completed, pending, timings) {
        const validation = error instanceof Renew.ValidationError;
        const type = [
          "TypeError",
          "Error",
          "AbortError",
          "TimeoutError",
          "NetworkError",
          "SyntaxError",
          "VideoPreservationError",
        ].includes(error?.name)
          ? error.name
          : "Unexpected error";
        const checkpoint = [
          "create pending",
          "replacement created",
          "removal pending",
          "recovery status unavailable",
        ].includes(pending?.stage)
          ? pending.stage
          : pending
            ? "unknown"
            : "none";
        const frames =
          typeof error?.stack === "string"
            ? error.stack
                .match(/\b(?:contentScript|renew|media)\.js:\d{1,6}:\d{1,6}\b/g)
                ?.slice(0, 8)
            : null;
        const firefox =
          navigator.userAgent.match(/Firefox\/\d{1,4}/)?.[0] ?? "Firefox";
        if (type === "VideoPreservationError") {
          const step = ["start", "receive"].includes(error.stage)
            ? error.stage
            : "transfer";
          event(
            "Video failure — " +
              step +
              (Number.isInteger(error.status) ? " HTTP " + error.status : ""),
          );
        }
        return [
          "RE:new " +
            EXTENSION_VERSION +
            " | " +
            firefox +
            " | " +
            STOPPED_TITLE,
          "Started (UTC) " + utc + " | elapsed " + elapsed() + " ms",
          "Phase — " + stage,
          "Failure — " +
            (validation ? error.code + " | " + userSafe(error) : type),
          "Selected " +
            total +
            " | completed " +
            completed +
            " | current " +
            (index || "batch setup"),
          "Current listing creation — " + creation,
          "Original removal — " + removal,
          "Recovery checkpoint — " + checkpoint,
          "Replacement ID recorded — " +
            (Renew.id(pending?.replacement) ? "yes" : "no"),
          "Requests from Selling — " + requests,
          "Extension frames — " + (frames?.join(" → ") || "unavailable"),
          "",
          "Phase totals (ms)",
          ...Array.from(timings, ([name, ms]) => name + " " + ms),
          "",
          "Event timeline" +
            (omitted ? " (" + omitted + " earlier entries omitted)" : ""),
          ...entries,
        ].join("\n");
      },
    };
  }
  /**
   * @template {RenewRequest} T
   * @param {T} request
   * @returns {Promise<RenewReplies[T['kind']]>}
   */
  async function message(request) {
    const trace = request.kind === "badge" ? null : current?.trace;
    trace?.event("Background — " + request.kind + " requested");
    const result = await browser.runtime.sendMessage(request);
    if (!result || result.error) {
      trace?.event("Background — " + request.kind + " failed");
      const message =
        result?.error || "Extension unavailable. Refresh Selling.";
      if (["ITEM_NOT_READY", "VIDEO_SOURCE_EXPIRED"].includes(result?.code))
        throw new Renew.ValidationError(message, result.code);
      throw new Error(message);
    }
    trace?.event("Background — " + request.kind + " received");
    return result.value;
  }
  function resetIdentity() {
    current?.abortController.abort();
    current = null;
    selection.clear();
    selectedListingIds = [];
    rows.clear();
    photoIds.clear();
    marketplaceState.active_listings = [];
    marketplaceState.sync_done = false;
    clearCards();
    updateBadge(0);
  }
  function ensure(session) {
    check(
      pageActive() &&
        session &&
        session === current &&
        session.epoch === epoch &&
        !session.abortController.signal.aborted,
      "Selling or the account changed. Check Marketplace and refresh.",
    );
  }
  async function authenticate(session) {
    ensure(session);
    let data;
    try {
      data = await message({ kind: "identity" });
    } catch {
      if (current === session) resetIdentity();
      throw new Renew.ValidationError(
        "Cannot verify the account. Refresh Selling.",
        "ACCOUNT_UNVERIFIED",
      );
    }
    ensure(session);
    if (session.user !== data.user) {
      resetIdentity();
      throw new Renew.ValidationError(
        "Your Facebook session changed. Reload Selling.",
        "ACCOUNT_CHANGED",
      );
    }
    if (session.token !== data.token) {
      session.token = data.token;
      session.trace?.event("Facebook refreshed the token for the same seller");
    }
  }
  async function pace(kind, ms) {
    const at = Math.max(Date.now(), delays.get(kind) || 0);
    delays.set(kind, at + ms);
    if (at > Date.now()) await sleep(at - Date.now());
  }
  function networkReady() {
    check(
      Date.now() >= stoppedUntil,
      "Facebook requested a pause. Please try again later.",
      "BATCH_PAUSED",
    );
  }
  async function request(session, url, options = {}, operation = "") {
    ensure(session);
    networkReady();
    const target = Renew.secure(url);
    check(
      target.origin === location.origin &&
        (target.pathname === "/api/graphql/" ||
          target.pathname.startsWith("/marketplace/")),
      "Unexpected Marketplace request.",
    );
    const responseReceived = session.trace?.request(
      operation ||
        (target.pathname.startsWith("/marketplace/item/")
          ? "GET item page"
          : target.pathname.startsWith("/marketplace/edit/")
            ? "GET editor page"
            : "GET create page"),
    );
    const response = await fetch(target, {
      ...options,
      credentials: "include",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.any([
        session.abortController.signal,
        AbortSignal.timeout(30000),
      ]),
    });
    responseReceived?.(response.status);
    ensure(session);
    if (response.status === 401 || response.status === 403) {
      resetIdentity();
      throw new Renew.ValidationError(
        "Facebook rejected the session. Reload Selling.",
        "SESSION_REJECTED",
      );
    }
    if (response.status === 429 || response.status === 503) {
      const hint = response.headers.get("Retry-After");
      const wait =
        hint && /^\d+$/.test(hint)
          ? Number(hint) * 1000
          : Date.parse(hint || "") - Date.now();
      stoppedUntil = Date.now() + Math.max(1000, wait || 60000);
      networkReady();
    }
    check(
      response.ok,
      "Facebook returned HTTP " + response.status + ".",
      response.status === 404 &&
        /^\/marketplace\/(?:item|edit)\//.test(target.pathname)
        ? "ITEM_NOT_READY"
        : "HTTP_ERROR",
    );
    const text = await response.text();
    ensure(session);
    return text;
  }
  async function graphql(session, name, doc, variables) {
    check(
      Renew.doc(doc),
      "Could not verify the current Marketplace operation.",
    );
    const body = new URLSearchParams({
      av: session.user,
      __a: "1",
      __comet_req: "1",
      fb_dtsg: session.token,
      fb_api_caller_class: "RelayModern",
      fb_api_req_friendly_name: name,
      variables: JSON.stringify(variables),
      doc_id: doc,
    });
    const text = await request(
      session,
      location.origin + "/api/graphql/",
      {
        method: "POST",
        body,
        referrer:
          location.origin +
          (name === operations.create
            ? "/marketplace/create/item"
            : "/marketplace/you/selling"),
        referrerPolicy: "strict-origin-when-cross-origin",
      },
      name,
    );
    if (
      /"error(?:_code)?"\s*:\s*(?:1357004|190)\b|OAuthException|Session has expired/.test(
        text,
      )
    ) {
      resetIdentity();
      throw new Renew.ValidationError(
        "Facebook session expired. Reload Selling.",
        "SESSION_EXPIRED",
      );
    }
    const parts = Renew.decode(text, (count, codes, metadata) => {
      session.trace?.event(
        name +
          " rejected — errors " +
          count +
          ", numeric codes " +
          (codes.join(", ") || "unavailable"),
      );
      session.trace?.event(
        name +
          " error metadata — subcodes " +
          (metadata.subcodes.join(", ") || "unavailable") +
          "; recognized fields " +
          (metadata.fields.join(", ") || "unavailable") +
          "; reported hints " +
          (metadata.hints.join(", ") || "unavailable"),
      );
      if (
        metadata.hints.includes("rate limit") ||
        codes.some((code) => ["4", "17", "32", "613"].includes(String(code)))
      ) {
        stoppedUntil = Date.now() + 60000;
        networkReady();
      }
      if (
        metadata.hints.includes("permission or restriction") ||
        codes.some((code) => ["1357004", "190"].includes(String(code)))
      )
        throw new Renew.ValidationError(
          "Facebook restricted this session. Check Selling before continuing.",
          "SESSION_REJECTED",
        );
    });
    session.trace?.event(
      name + " decoded — " + parts.length + " response parts",
    );
    return parts;
  }
  function find(root, key, accept = (value) => Boolean(value)) {
    const nodes = [root];
    while (nodes.length) {
      const obj = nodes.pop();
      if (!obj || typeof obj !== "object") continue;
      if (Object.hasOwn(obj, key) && accept(obj[key])) return obj[key];
      for (const value of Object.values(obj))
        if (value && typeof value === "object") nodes.push(value);
    }
    return undefined;
  }
  async function readDocument(session, url) {
    const html = await request(session, url, {
      headers: {
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });
    return new DOMParser().parseFromString(html, "text/html");
  }
  async function readPage(session, url) {
    const parsed = await readDocument(session, url);
    const list = [];
    for (const tag of parsed.querySelectorAll(
      'script[type="application/json"]',
    )) {
      try {
        list.push(
          JSON.parse(tag.textContent.replace(/^\s*for\s*\(;;\);\s*/, "")),
        );
      } catch {
        continue;
      }
    }
    const actor = find(list, "USER_ID", (v) => typeof v === "string");
    if (actor && actor !== session.user) {
      resetIdentity();
      throw new Renew.ValidationError(
        "Account mismatch. Reload Selling.",
        "ACCOUNT_MISMATCH",
      );
    }
    return list;
  }
  async function inventory(session, observe = null) {
    const items = await Renew.inventory(
      async (cursor) => {
        const result = await graphql(
          session,
          "MarketplaceYouSellingFastActiveSectionPaginationQuery",
          "6206851639350477",
          {
            count: 50,
            ...(cursor ? { cursor } : {}),
            order: "CREATION_TIMESTAMP_DESC",
            scale: 2,
            state: null,
            status: null,
            title_search: null,
          },
        );
        const sets = result
          .map((part) =>
            find(part, "marketplace_listing_sets", (value) =>
              Array.isArray(value?.edges),
            ),
          )
          .filter(Boolean);
        const set = sets[0];
        check(
          sets.every((candidate) => Renew.similar(set, candidate)),
          "Conflicting inventory response parts.",
          "INVENTORY_CONFLICT",
        );
        const pages = [
          set?.page_info,
          ...result.map((part) => part.data?.page_info),
        ].filter((entry) => entry != null);
        const [info] = pages;
        check(
          pages.every(
            (page) =>
              page.has_next_page === info.has_next_page &&
              (!info.has_next_page || page.end_cursor === info.end_cursor),
          ),
          "Conflicting inventory pagination. Refresh Selling.",
          "INVENTORY_CONFLICT",
        );
        return { edges: set?.edges, info };
      },
      session.user,
      observe,
    );
    await authenticate(session);
    return items;
  }
  async function readItem(session, listing) {
    check(Renew.id(listing), "Invalid selection.");
    const page = await readDocument(
      session,
      location.origin + "/marketplace/item/" + listing + "/",
    );
    const { user, value, reason } = await Renew.readItemPage(
      location.origin,
      listing,
      0,
      page,
    );
    ensure(session);
    if (user && user !== session.user) {
      resetIdentity();
      throw new Renew.ValidationError(
        "Account mismatch. Reload Selling.",
        "ACCOUNT_MISMATCH",
      );
    }
    check(
      reason !== "conflict" && reason !== "different",
      "Item details conflict with the selected listing.",
    );
    // Some responses only contain the page shell. Let Firefox render that
    // item once, in the seller's container, before giving up on the read.
    let source = value;
    session.trace?.event(
      "Item page — " +
        (value ? "inline details" : "rendered tab needed") +
        (reason ? " (" + reason + ")" : ""),
    );
    if (!source) {
      networkReady();
      source = await message({ kind: "item", actor: session.user, listing });
      ensure(session);
    }
    Renew.identity(source.target, listing, session.user);
    return source;
  }

  function editorVariables(recovered, listing) {
    return (
      recovered ?? {
        listingId: listing,
        is_edit: true,
        composer_mode: "EDIT_LISTING",
        scale: 1,
        prefill_id: "0",
        category_id: "0",
        has_prefill: false,
        has_prefetched_category: false,
        should_prefill_c2c_jobs_address: false,
        delivery_types: ["in_person"],
      }
    );
  }
  // Drain both reads before deciding to advance. A sibling may still be
  // downloading a video or may invalidate the seller session.
  async function readPair(first, second) {
    const [left, right] = await Promise.allSettled([first, second]);
    if (left.status === "rejected") throw left.reason;
    if (right.status === "rejected") throw right.reason;
    return [left.value, right.value];
  }
  async function details(
    session,
    listing,
    sourcePage = null,
    role = "Original",
  ) {
    ensure(session);
    check(Renew.id(listing), "Invalid selection.");
    session.trace?.event(role + " — reading item and editor");
    const [source, edit] = await readPair(
      sourcePage ?? readItem(session, listing),
      readPage(
        session,
        location.origin + "/marketplace/edit/?listing_id=" + listing,
      ),
    );
    const op = operations.composer;
    const entry = find(edit, op + "_facebookRelayOperation");
    const direct = Renew.inlineDoc(entry);
    session.trace?.record(role + " item", source.target, listing);
    if (Array.isArray(source.otherShipping)) {
      for (const [index, fragment] of source.otherShipping
        .slice(0, 32)
        .entries())
        session.trace?.event(
          role +
            " item fragment " +
            (index + 1) +
            ".delivery — " +
            shippingShape(fragment),
        );
    }
    if (Array.isArray(source.otherVisibility)) {
      for (const [index, fragment] of source.otherVisibility
        .slice(0, 32)
        .entries()) {
        if (
          fragment.hidden_from_friends != null ||
          fragment.hidden_from_friends_visibility != null
        )
          session.trace?.event(
            role +
              " item fragment " +
              (index + 1) +
              ".visibility — " +
              visibilityShape(fragment),
          );
      }
    }
    const docSource = Renew.doc(direct)
      ? "inline"
      : session.composer
        ? "session"
        : "helper";
    const doc = Renew.doc(direct)
      ? direct
      : session.composer ||
        (await message({ kind: "composer", actor: session.user, listing }));
    session.composer = doc;
    const recovered = Renew.variables(edit, op, listing);
    session.trace?.event(
      role +
        " editor — operation from " +
        docSource +
        ", variables " +
        (recovered ? "from page" : "defaults"),
    );
    const vars = editorVariables(recovered, listing);
    const parts = await graphql(session, op, doc, vars);
    const data = Renew.operationData(parts, "listing");
    check(
      data,
      "Facebook has not returned the listing editor details yet.",
      "EDITOR_NOT_READY",
    );
    session.trace?.record(role + " editor", data, listing);
    const refused = Renew.duplicate(source.target) || Renew.duplicate(data);
    check(
      !refused || !role.startsWith("Replacement"),
      "Facebook marked the replacement as a duplicate. Check Needs Attention.",
      "DUPLICATE_REJECTED",
    );
    let value;
    try {
      value = Renew.payload(source, data, listing, session.user);
    } catch (error) {
      session.trace?.event(role + " — detail validation failed");
      throw error;
    }
    session.trace?.event(
      role + " — details, price, delivery and visibility verified",
    );
    return {
      value,
      refused,
      editorQuery: { doc, vars },
      // The signed 1.0.2 build used the editor's description, falling back
      // to the item. Preserve its wire type separately from verified text.
      structuredDescription:
        typeof (
          data.redacted_description ?? source.target.redacted_description
        ) === "object",
      photos: [data.listing_photos, source.target.listing_photos]
        .filter(Array.isArray)
        .flat(),
      videos: [data.pre_recorded_videos, source.target.pre_recorded_videos]
        .filter(Array.isArray)
        .flat()
        .filter((video) => value.video_ids.includes(Renew.exactId(video?.id))),
    };
  }
  async function acquire(session) {
    ensure(session);
    const { signal } = session.abortController;
    const port = browser.runtime.connect({ name: "renew/" + session.user });
    return new Promise((resolve, reject) => {
      let closed = false;
      function release() {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        port.disconnect();
      }
      function cancel() {
        release();
        reject(
          new Error("Selling was closed. Check Marketplace before retrying."),
        );
      }
      const timer = setTimeout(() => {
        release();
        reject(new Error("The batch lock timed out."));
      }, 5000);
      signal.addEventListener("abort", cancel, { once: true });
      port.onDisconnect.addListener(() => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        if (current === session && running) session.abortController.abort();
        reject(
          new Error(
            "Another Selling tab is busy. Check it before trying again.",
          ),
        );
      });
      port.onMessage.addListener((msg) => {
        if (!closed && msg === "locked") {
          clearTimeout(timer);
          resolve(release);
        }
      });
    });
  }
  async function getOperations(session, retry = false) {
    const actor = session.user;
    async function discover() {
      const page = await readPage(
        session,
        location.origin + "/marketplace/create/item",
      );
      session.videoConfig = find(
        page,
        "marketplace_composer_video_uploader_config",
        (raw) => {
          // A create page can contain stale and current composer configs.
          // Check each independently, never combine routes across records.
          try {
            RenewMedia.uploadSettings(raw, session.trace?.event);
            return true;
          } catch (error) {
            // A malformed optional uploader cannot block photo listings.
            // Video processing still requires an approved pair before deletion.
            session.trace?.event(
              "Skipped video configuration — " +
                (error instanceof Renew.ValidationError
                  ? error.code
                  : "unreadable routes"),
            );
            return false;
          }
        },
      );
      const market = Renew.exactId(find(page, "current_marketplace")?.id);
      return Renew.id(market) ? market : message({ kind: "market", actor });
    }
    const [create, remove, market] = await Promise.all([
      message({ kind: "create", actor }),
      retry ? null : message({ kind: "remove", actor }),
      discover(),
    ]);
    check(
      Renew.doc(create) && (retry || Renew.doc(remove)) && Renew.id(market),
      "Marketplace setup failed.",
    );
    return { create, remove, market };
  }
  async function photoSources(session, listing, item, verifying = false) {
    const ids = item.value.photo_ids;
    const urls = new Map();
    function collect(photos) {
      for (const photo of photos) {
        const id = Renew.exactId(photo?.id);
        if (!ids.includes(id) || urls.has(id)) continue;
        const raw = photo.image?.uri ?? photo.image?.url ?? photo.uri;
        if (raw) urls.set(id, Renew.media(raw));
      }
    }
    collect(item.photos);
    // Some editors provide only IDs. Request the original photo set through
    // the Marketplace media viewer used by 1.0.2. Never bind by position.
    if (ids.some((id) => !urls.has(id))) {
      const result = await viewerQuery(session, listing);
      const target = Renew.operationData(result, "viewer")
        ?.marketplace_product_details_page?.target;
      check(
        target &&
          (target.id == null || Renew.exactId(target.id) === listing) &&
          Array.isArray(target.listing_photos),
        verifying
          ? "Could not verify the replacement photo source. The backup is saved."
          : "Could not verify the photo source. The original was kept.",
      );
      collect(target.listing_photos);
    }
    check(
      ids.length &&
        ids.every((id) => urls.has(id)) &&
        new Set(urls.values()).size === ids.length,
      verifying
        ? "Could not read all replacement photos. The backup is saved."
        : "Cannot back up every photo. The original was kept.",
      "BACKUP_PHOTOS_MISSING",
    );
    return ids.map((id) => ({ id, url: urls.get(id) }));
  }

  function canVerifyRemoval(pending) {
    return (
      pending?.backup === true &&
      pending.deleteFirst === true &&
      pending.stage === "removal pending" &&
      pending.replacement === null &&
      Renew.id(pending.original)
    );
  }

  // Selling omits some Needs Attention cards even before deletion. Look up the
  // exact original through independent, seller-scoped reads. A missing field
  // is not a null listing, and a sold/pending/duplicate item still exists.
  function directStatus(parts, original, viewer) {
    let absent = false;
    for (const part of parts) {
      const page = part?.data?.viewer?.marketplace_product_details_page;
      const row = viewer
        ? page === null
          ? null
          : page?.target
        : part?.data?.listing;
      if (row === undefined) continue;
      if (row === null) {
        absent = true;
        continue;
      }
      if (!row || typeof row !== "object" || Array.isArray(row))
        return "invalid";
      const id = Renew.exactId(row.id);
      if (id != null && id !== original) return "conflict";
      if (id === original && row.is_deleted === true) {
        absent = true;
        continue;
      }
      return "present";
    }
    return absent ? "absent" : "unknown";
  }

  async function viewerQuery(session, original) {
    const doc = (session.photoDoc ??= await message({
      kind: "photos",
      actor: session.user,
    }));
    return graphql(session, "MediaViewerResponse", doc, { targetId: original });
  }

  // A freshly selected item has a known working editor operation in memory.
  // Recovery after a reload must resolve it again, without persisting tokens.
  async function recoverEditor(session, original) {
    const edit = await readPage(
      session,
      location.origin + "/marketplace/edit/?listing_id=" + original,
    );
    const op = operations.composer;
    const doc = Renew.inlineDoc(find(edit, op + "_facebookRelayOperation"));
    if (!Renew.doc(doc)) return null;
    return {
      doc,
      vars: editorVariables(Renew.variables(edit, op, original), original),
    };
  }

  function removalProbe(session, original, editor = null) {
    let resolved = !!editor;
    return async () => {
      if (!resolved) {
        resolved = true;
        try {
          editor = await recoverEditor(session, original);
        } catch (error) {
          ensure(session);
          networkReady();
          if (error?.name === "TimeoutError") {
            resolved = false;
            throw error;
          }
          if (error?.code && error.code !== "ITEM_NOT_READY") throw error;
          session.trace?.event("Editor page unavailable for verification");
        }
      }
      const read = async (viewer) => {
        if (!viewer && !editor) return "unknown";
        try {
          const parts = viewer
            ? await viewerQuery(session, original)
            : await graphql(
                session,
                operations.composer,
                editor.doc,
                editor.vars,
              );
          return directStatus(parts, original, viewer);
        } catch (error) {
          ensure(session);
          networkReady();
          // A rejected query, expired document, or missing helper cannot
          // prove removal. Require affirmative evidence from a different read.
          if (error?.name === "TimeoutError") throw error;
          if (error?.code && error.code !== "GRAPHQL_ERROR") throw error;
          return "unavailable";
        }
      };
      const [viewer, composer] = await readPair(read(true), read(false));
      await authenticate(session);
      session.trace?.event(
        "Original ID verification — media viewer " +
          viewer +
          ", editor " +
          composer,
      );
      const states = [viewer, composer];
      check(
        !states.includes("conflict") && !states.includes("invalid"),
        "The original lookup returned conflicting data. No replacement was submitted.",
        "REMOVAL_UNCONFIRMED",
      );
      return !states.includes("present") && states.includes("absent");
    };
  }

  function canRetry(pending) {
    return (
      pending?.backup === true &&
      pending.deleteFirst === true &&
      pending.stage === "create pending" &&
      pending.replacement === null &&
      Renew.id(pending.original)
    );
  }

  async function clearBackup(session, listing) {
    check(
      (await message({ kind: "backupClear", actor: session.user, listing })) ===
        true,
      "Could not clear the saved backup.",
    );
  }

  // A timeout does not prove a create failed. Inspect all rows, including
  // inactive ones, before uploading and again just before submitting a retry.
  async function checkRetry(
    session,
    original,
    listing,
    known,
    verifiedRemoval = false,
  ) {
    await authenticate(session);
    const key = checkpointKey(session.user);
    const record = (await browser.storage.local.get(key))[key];
    check(
      (verifiedRemoval ? canVerifyRemoval(record) : canRetry(record)) &&
        record.original === original,
      "The saved operation has changed. Refresh Selling.",
    );
    const missingTitles = new Set();
    const inspect = (id, title) => {
      check(
        id !== original,
        "The original is still in Selling. No retry was submitted.",
        "RETRY_ORIGINAL_PRESENT",
      );
      if (!title) missingTitles.add(id);
      else
        check(
          !Renew.matchesDisplayText(title, listing.title, "title"),
          "A listing with this title is already in Selling. Check it before continuing.",
          "RETRY_MATCH_FOUND",
        );
      known.set(id, null);
    };
    const active = await inventory(session, (row) =>
      inspect(
        row.id,
        Renew.listingText(row.marketplace_listing_title ?? row.title, "title"),
      ),
    );
    for (const row of active) known.set(row.id, row);
    for (const id of missingTitles) {
      const { target } = await readItem(session, id);
      const title = Renew.listingText(
        target.marketplace_listing_title ?? target.title,
        "title",
      );
      check(title, "Could not rule out an existing copy in Selling.");
      inspect(id, title);
    }
    for (const [id, entry] of attentionCards(listingArea, known, false, true)) {
      if (id !== original && attentionTitleMatches(entry.card, listing.title))
        throw new Renew.ValidationError(
          "Check the matching listing in Needs Attention before retrying.",
          "RETRY_MATCH_FOUND",
        );
    }
    session.trace?.event(
      "Retry check — original absent and no matching title found",
    );
  }

  async function restorePhotos(session, ops, item) {
    const ids = [];
    for (const photo of item.photos) {
      const id = await RenewMedia.uploadPhoto(
        {
          actorId: session.user,
          targetId: ops.market,
          fbDtsg: session.token,
          signal: session.abortController.signal,
          assertCurrent: () => authenticate(session),
        },
        photo,
      );
      check(
        Renew.id(id) && !ids.includes(id),
        "Facebook did not confirm every restored photo.",
      );
      ids.push(id);
    }
    check(
      ids.length > 0 && ids.length === item.value.photo_ids.length,
      "Saved photos are incomplete.",
    );
    return ids;
  }

  async function prepareVideo(session, videos, saved = null) {
    const actor = session.user;
    const sourceUrl = saved
      ? null
      : Renew.media(RenewMedia.getPreferredVideoUrl(videos));
    await authenticate(session);
    // If the inline page supplied no complete pair, check a freshly
    // rendered composer once. This is strictly before transfer or upload.
    if (!session.videoConfig) {
      session.trace?.event("Reading video routes from the live composer");
      const raw = await message({ kind: "videoConfig", actor });
      RenewMedia.uploadSettings(raw, session.trace?.event);
      await authenticate(session);
      session.videoConfig = raw;
    }
    try {
      const [params, blob] = await readPair(
        message({ kind: "params", actor }),
        saved ?? message({ kind: "video", actor, url: sourceUrl }),
      );
      check(
        blob instanceof Blob && blob.size > 0,
        "Video transfer was incomplete.",
      );
      const id = await RenewMedia.uploadVideo(
        {
          sourceUrl,
          // The upload boundary validates the selected record again.
          rawConfig: session.videoConfig,
          actorId: actor,
          fbDtsg: session.token,
          lsd: params.lsd,
          transportParams: params,
          assertCurrent: () => authenticate(session),
          signal: session.abortController.signal,
        },
        blob,
      );
      return { id, blob };
    } finally {
      if (!saved)
        await message({ kind: "videoDone", actor }).catch(() => undefined);
    }
  }
  // Retry the read phase only. Each call starts with a new first page and
  // zero confirmed absences. Keep previously observed IDs reserved.
  async function verifyRemoval(
    session,
    known,
    original,
    listing,
    required,
    probe,
    checkpoint,
    notify,
  ) {
    const delays = [1000, 3000];
    const key = checkpointKey(session.user);
    async function checkRecovery() {
      ensure(session);
      networkReady();
      const saved = (await browser.storage.local.get(key))[key];
      ensure(session);
      check(
        canVerifyRemoval(saved) &&
          saved.original === original &&
          Renew.similar(saved, checkpoint),
        "The saved operation has changed. Refresh Selling.",
      );
    }
    for (let attempt = 0; ; attempt++) {
      let confirmed;
      try {
        confirmed = await verifySelling(
          session,
          known,
          original,
          listing,
          null,
          required,
          probe,
        );
      } catch (error) {
        if (error?.name !== "TimeoutError") throw error;
        ensure(session);
        networkReady();
        if (attempt >= delays.length) {
          session.trace?.event(
            "Removal verification timed out after two retries. No second deletion sent.",
          );
          throw new Renew.ValidationError(
            "Removal verification timed out after two retries. The backup is saved.",
            "REMOVAL_TIMEOUT",
          );
        }
        const label =
          "Retrying removal verification " +
          (attempt + 1) +
          " of " +
          delays.length;
        session.trace?.event(
          label +
            " after timeout — restarting at page one without another deletion",
        );
        notify(label);
        await sleep(delays[attempt]);
        await checkRecovery();
        continue;
      }
      if (attempt) {
        await checkRecovery();
        if (confirmed)
          session.trace?.event("Removal confirmed after verification retry");
      }
      return confirmed;
    }
  }

  // Only repeat reads. An inactive original still exists, and an "Active"
  // label can appear on a duplicate that Facebook did not publish.
  async function verifySelling(
    session,
    known,
    original,
    listing,
    replacement,
    required = 1,
    probe = null,
  ) {
    let absent = 0;
    const waits = [0, 1000, 2500];
    for (const [index, delay] of waits.entries()) {
      if (delay) await sleep(delay);
      await authenticate(session);
      let originalSeen = false,
        inactive = false,
        refused = false;
      const records = await inventory(session, (row) => {
        if (row.id === original) originalSeen = true;
        if (replacement && row.id === replacement) {
          if (!Renew.active(row)) inactive = true;
          if (Renew.duplicate(row)) refused = true;
        }
        // Reserve previously unseen IDs even on a scan with delayed updates.
        if (!known.has(row.id)) known.set(row.id, null);
      });
      const active =
        replacement && records.find((row) => row.id === replacement);
      session.trace?.event(
        "Selling verification " +
          (index + 1) +
          " of " +
          waits.length +
          " — " +
          records.length +
          " active records, original " +
          (originalSeen ? "present" : "absent") +
          ", replacement " +
          (!replacement
            ? "not submitted"
            : refused
              ? "duplicate"
              : inactive
                ? "inactive or conflicting"
                : active
                  ? "active"
                  : "absent"),
      );
      check(
        !refused,
        "Facebook marked the replacement as a duplicate. Check Needs Attention.",
        "DUPLICATE_REJECTED",
      );
      const verified = !originalSeen && (!probe || (await probe()) === true);
      absent = verified ? absent + 1 : 0;
      if (absent < required) continue;
      if (!replacement) return true;
      if (inactive || !active) continue;
      Renew.verifyInventoryRow(active, listing);
      const title = Renew.listingText(
        active.marketplace_listing_title ?? active.title,
        "title",
      );
      check(
        !title || Renew.matchesDisplayText(title, listing.title, "title"),
        "Replacement title differs in Selling.",
      );
      for (const id of known.keys()) known.set(id, null);
      for (const row of records) known.set(row.id, row);
      check(
        // The old card may still be in the DOM. Its cover and title will
        // also match the replacement, so only trust a warning tied to its new ID.
        !duplicateCards(listingArea, known, true).has(replacement),
        "Facebook marked the replacement as a duplicate. Check Needs Attention.",
        "DUPLICATE_REJECTED",
      );
      rememberInventory(session, records);
      return true;
    }
    return false;
  }

  function canVerifyListing(pending) {
    return (
      pending?.backup === true &&
      pending.deleteFirst === true &&
      pending.stage === "replacement created" &&
      Renew.id(pending.original) &&
      Renew.id(pending.replacement) &&
      pending.original !== pending.replacement
    );
  }

  async function savedBackup(session, pending) {
    check(
      pending?.backup && Renew.id(pending.original),
      "No listing backup is available.",
    );
    const saved = await message({
      kind: "backupRead",
      actor: session.user,
      listing: pending.original,
    });
    check(saved, "The saved backup is unavailable. No changes were made.");
    ensure(session);
    return saved;
  }

  async function confirmCheckpoint(session, pending) {
    await authenticate(session);
    const key = checkpointKey(session.user);
    const latest = (await browser.storage.local.get(key))[key];
    ensure(session);
    check(
      Renew.similar(pending, latest),
      "The saved operation has changed. Refresh Selling.",
    );
  }

  // Keep the URL out of the Marketplace document. The detached link only
  // exists for this user-requested download, and no upload is involved.
  async function downloadBackup(session, pending) {
    const saved = await savedBackup(session, pending);
    const archive = await Renew.backupZip(saved, pending);
    await confirmCheckpoint(session, pending);
    const url = URL.createObjectURL(archive);
    try {
      const link = document.createElement("a");
      link.download = "RE-new-listing-" + pending.original + ".zip";
      link.href = url;
      link.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  }

  function backupControls(session, allowChanges) {
    const buttons = node("div", "renew-backup-actions");
    const add = (text, mode) => {
      const button = node("button", "mrf-chip", text);
      button.type = "button";
      button.onclick = (event) => {
        if (session === current) void handleRelistSelected(event, null, mode);
      };
      buttons.append(button);
    };
    if (allowChanges) {
      if (canRetry(session.pending)) add("Retry Creation", "retry");
      if (canVerifyRemoval(session.pending)) add("Verify Removal", "verify");
      if (canVerifyListing(session.pending))
        add("Verify Listing", "verify-listing");
    }
    add("Download Backup", "download");
    if (allowChanges) add("Discard Backup", "discard");
    return buttons;
  }

  // Compare the ordered photos only after every other normalized field matches.
  // An upload ID can differ from the final Marketplace photo ID. A matching
  // count alone is never enough to accept a replacement.
  async function verifiedReplacementDetails(
    session,
    original,
    replacement,
    listing,
  ) {
    async function readFresh() {
      try {
        return await details(session, replacement, null, "Replacement");
      } catch (error) {
        if (
          ![
            "ITEM_NOT_READY",
            "EDITOR_NOT_READY",
            "VISIBILITY_MISSING",
            "PRICE_MISSING",
            "PRICE_CURRENCY_MISSING",
            "PRICE_UNCONFIRMED",
            "MEDIA_MISSING",
            "LISTING_TITLE_MISSING",
            "LISTING_DESCRIPTION_MISSING",
            "LISTING_CATEGORY_MISSING",
            "LISTING_STATUS_UNCONFIRMED",
            "LISTING_PENDING",
            "LISTING_OWNER_MISSING",
          ].includes(error?.code)
        )
          throw error;
        session.trace?.event(
          "Replacement details not ready; retrying the read once",
        );
        await sleep(1000);
        await authenticate(session);
        return details(session, replacement, null, "Replacement retry");
      }
    }
    const fresh = await readFresh();
    const replacementChanges = Renew.listingDifferences(fresh.value, listing);

    if (!replacementChanges.length) return fresh.value;
    session.trace?.event(
      "Replacement differs in — " + replacementChanges.join(", "),
    );
    if (
      replacementChanges.length !== 1 ||
      replacementChanges[0] !== "photo_ids"
    )
      return fresh.value;
    const expected = listing.photo_ids;
    const actual = fresh.value.photo_ids;
    check(
      expected.length === actual.length,
      "The replacement photo count changed. The backup is saved.",
      "PHOTO_COUNT",
    );
    check(
      actual.every((id, i) => !expected.includes(id) || expected[i] === id),
      "The replacement photos are out of order. The backup is saved.",
      "PHOTO_ORDER",
    );
    session.trace?.event(
      "Photo IDs changed. Comparing " +
        actual.length +
        " saved images in order",
    );
    const photos = await photoSources(session, replacement, fresh, true);
    await authenticate(session);
    const result = await message({
      kind: "comparePhotos",
      actor: session.user,
      listing: original,
      photos,
    });
    ensure(session);
    session.trace?.event("Replacement photo comparison — " + result.reason);
    check(
      result.match === true,
      "The replacement photos could not be matched in order. The backup is saved.",
      "PHOTO_COMPARISON_FAILED",
    );
    // Normalize only the proven-equivalent references for Renew.sameListing.
    return { ...fresh.value, photo_ids: expected };
  }

  async function verifySavedReplacement(session, pending, ui) {
    check(
      canVerifyListing(pending),
      "No saved replacement is available to verify.",
    );
    const { original, replacement } = pending;
    const saved = await savedBackup(session, pending);
    const expected = { ...saved.value };
    for (const [field, ids] of [
      ["photo_ids", pending.submittedPhotoIds],
      ["video_ids", pending.submittedVideoIds],
    ]) {
      if (ids == null) continue;
      check(
        Array.isArray(ids) &&
          ids.length === expected[field].length &&
          ids.every(Renew.id) &&
          new Set(ids).size === ids.length,
        "The saved media references are incomplete.",
      );
      expected[field] = ids;
    }
    session.trace?.item(1);
    session.trace?.checkpoint("replacement created");
    ui.display(
      "Verifying Listing:",
      "Checking the saved details, photos and Selling status. No listing will be changed.",
    );
    const fresh = await verifiedReplacementDetails(
      session,
      original,
      replacement,
      expected,
    );
    check(
      Renew.sameListing(expected, fresh),
      "Replacement fields or media differ. Check the new listing.",
    );
    check(
      await verifySelling(session, new Map(), original, expected, replacement),
      "Selling could not confirm the replacement and removal. The backup is saved.",
      "REPLACEMENT_UNCONFIRMED",
    );
    await confirmCheckpoint(session, pending);
    if (
      await ui.ask(
        "Listing Verified:",
        "The replacement matches your backup and is active in Selling. The original is absent. Cancel to keep the backup or clear it from Firefox.",
        "Clear Backup",
        [expected.title],
      )
    ) {
      await confirmCheckpoint(session, pending);
      await clearBackup(session, original);
      await browser.storage.local.remove(checkpointKey(session.user));
    }
  }

  async function replaceOne(
    session,
    ops,
    original,
    item,
    progress,
    inventoryIds,
    repair,
    { retry = false, attempt = null } = {},
  ) {
    const key = checkpointKey(session.user);
    const listing = structuredClone(item.value);
    check(
      listing.title &&
        typeof listing.description === "string" &&
        listing.category_id,
      "Missing essential listing data.",
    );
    let video = null;
    progress(
      2,
      retry
        ? "Restoring saved media"
        : listing.video_ids.length
          ? "Preserving video"
          : "Preparing listing media",
    );
    if (retry) listing.photo_ids = await restorePhotos(session, ops, item);
    if (listing.video_ids.length) {
      let result;
      try {
        result = await prepareVideo(
          session,
          item.videos,
          retry ? item.video : null,
        );
      } catch (error) {
        if (retry || error?.code !== "VIDEO_SOURCE_EXPIRED") throw error;
        session.trace?.event(
          "Video source expired before upload; refreshing original details once",
        );
        const refreshed = await details(
          session,
          original,
          null,
          "Original video refresh",
        );
        check(
          Renew.sameListing(refreshed.value, item.value),
          "Original changed during the video refresh.",
        );
        result = await prepareVideo(session, refreshed.videos);
      }
      listing.video_ids = [result.id];
      video = result.blob;
    }
    let probe = null,
      removalChecks = 1,
      refused = false;
    // Build the exact input and ensure it is serializable while the original
    // is still available. Keep account/session fields out of storage.
    const common = item.structuredDescription
      ? { ...listing, description: { text: listing.description } }
      : listing;
    const variables = {
      input: {
        client_mutation_id: "-1",
        actor_id: session.user,
        audience: { marketplace: { marketplace_id: ops.market } },
        data: { common },
      },
    };
    JSON.stringify(variables);
    let saved = false,
      removalRecord = null;
    const service = {
      async backup() {
        progress(2, "Backing up listing details and media");
        const photos = await photoSources(session, original, item);
        await authenticate(session);
        saved =
          (await message({
            kind: "backupSave",
            actor: session.user,
            listing: original,
            value: listing,
            structuredDescription: item.structuredDescription,
            photos,
            video,
          })) === true;
        if (saved)
          session.trace?.event(
            "Verified local backup — " +
              photos.length +
              " photos and " +
              listing.video_ids.length +
              " videos",
          );
        return saved;
      },
      assertCurrent: () => authenticate(session),
      async recheck() {
        await pace("remove", 2500);
        const unchanged = await details(
          session,
          original,
          null,
          "Original recheck",
        );
        const changed = Renew.listingDifferences(unchanged.value, item.value);
        if (changed.length)
          session.trace?.event("Original differs in — " + changed.join(", "));
        check(!changed.length, "Original changed during relisting.");
        check(
          repair || (!item.refused && !unchanged.refused),
          "This listing needs attention. Review its duplicate warning in Selling.",
        );
        session.trace?.event("Original still matches the preflight record");
      },
      async checkpoint(stage, replacement) {
        ensure(session);
        if (stage === "complete") {
          session.trace?.checkpoint(stage);
          progress(5, "Finishing refreshed listing");
          await clearBackup(session, original);
          await browser.storage.local.remove(key);
          session.trace?.event("Recovery record cleared");
          return;
        }
        /** @type {RenewCheckpoint} */
        const record = {
          stage,
          original,
          replacement,
          time: Date.now(),
          deleteFirst: true,
          backup: true,
          ...(retry && replacement
            ? {
                submittedPhotoIds: listing.photo_ids,
                submittedVideoIds: listing.video_ids,
              }
            : {}),
        };
        if (stage === "removal pending") removalRecord = record;
        await browser.storage.local.set({ [key]: record });
        session.trace?.checkpoint(stage);
        session.trace?.event("Recovery record saved");
      },
      async create() {
        progress(4, "Creating replacement");
        await pace("create", 2500);
        if (retry) await checkRetry(session, original, listing, inventoryIds);
        await authenticate(session);
        session.trace?.createPayload(common);
        panelInventory = null;
        const result = await graphql(
          session,
          operations.create,
          ops.create,
          variables,
        );
        const created = Renew.operationData(
          result,
          "marketplace_listing_create",
        );
        refused = Renew.duplicate(created) || Renew.duplicate(created?.listing);
        const id = Renew.exactId(created?.listing?.id);
        check(
          !inventoryIds.has(id),
          "The returned ID was already present. Check Selling.",
        );
        return id;
      },
      async verify(replacement) {
        progress(5, "Verifying replacement");
        check(
          !refused,
          "Facebook marked the replacement as a duplicate. Check Needs Attention.",
          "DUPLICATE_REJECTED",
        );
        inventoryIds.set(replacement, null);
        return verifiedReplacementDetails(
          session,
          original,
          replacement,
          listing,
        );
      },
      async remove(id) {
        progress(3, "Removing verified original");
        await authenticate(session);
        // The card may have been recycled while the seller was confirming.
        const warning = attentionCards(
          listingArea,
          inventoryIds,
          false,
          true,
        ).get(id);
        check(
          repair
            ? matchesApproval(repair, warning) &&
                (!repair.unlisted ||
                  attentionTitleMatches(warning.card, listing.title))
            : !warning && !Renew.duplicate(inventoryIds.get(id)),
          "The duplicate warning changed. Check Selling before continuing.",
          "DUPLICATE_CHANGED",
        );
        // Once a delete may have reached Facebook, even a lost response
        // must stop this batch. Never infer safety from a missing checkpoint.
        panelInventory = null;
        attempt.deletionStarted = true;
        const result = await graphql(session, operations.remove, ops.remove, {
          input: {
            client_mutation_id: "-1",
            actor_id: session.user,
            // Only the selected original was checked. Never delete siblings.
            batch_delete_variants: false,
            for_sale_item_id: id,
            referral_surface: "MARKETPLACE_INSIGHTS",
            surface: "MARKETPLACE_PAGE_SELLING",
          },
        });
        return Renew.deletionData(result);
      },
      reportRemoval(status) {
        session.trace?.event("Removal response — " + status);
        // A listing that was never in active inventory needs independent ID
        // evidence when the mutation omits the deleted ID. Explicit failures
        // and contradictions are still rejected by Renew.replace.
        if (
          repair?.unlisted &&
          ["acknowledged", "inconclusive"].includes(status)
        )
          probe = removalProbe(session, original, item.editorQuery);
        if (probe || status === "inconclusive") removalChecks = 2;
      },
      async confirmRemoval(id) {
        progress(3, "Confirming removal in Selling");
        return verifyRemoval(
          session,
          inventoryIds,
          id,
          listing,
          removalChecks,
          probe,
          removalRecord,
          (label) => progress(3, label),
        );
      },
      async confirmReplacement(id, replacement) {
        progress(5, "Confirming replacement in Selling");
        return verifySelling(session, inventoryIds, id, listing, replacement);
      },
    };
    if (retry) return Renew.createReplacement(original, listing, service);
    try {
      return await Renew.replace(original, listing, service);
    } finally {
      // A final card or identity check can fail after the backup was
      // committed. Only release our own unused record, under the seller lock.
      if (saved && !attempt.deletionStarted) {
        attempt.cleanupPending = true;
        await authenticate(session);
        const pending = (await browser.storage.local.get(key))[key];
        ensure(session);
        if (pending) {
          check(
            removalRecord && Renew.similar(pending, removalRecord),
            "The saved operation changed. Check Selling before continuing.",
          );
          await browser.storage.local.remove(key);
        }
        await clearBackup(session, original);
        attempt.cleanupPending = false;
        session.trace?.event("Unused backup cleared before deletion");
      }
    }
  }

  function matchesApproval(before, after) {
    return (
      !!before &&
      !!after &&
      before.card === after.card &&
      before.image === after.image &&
      before.duplicate === after.duplicate &&
      before.unlisted === after.unlisted
    );
  }

  function resultIcon(verified, heading = false) {
    const icon = document.createElementNS(svgNamespace, "svg");
    icon.setAttribute("class", verified ? "renew-check" : "renew-cross");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("width", heading ? "27" : "19");
    icon.setAttribute("height", heading ? "27" : "19");
    if (heading) icon.setAttribute("aria-hidden", "true");
    else {
      icon.setAttribute("role", "img");
      icon.setAttribute("aria-label", verified ? "Verified" : "Failed");
    }
    const path = document.createElementNS(svgNamespace, "path");
    path.setAttribute(
      "d",
      verified ? "M4 12l5 5L20 6" : "M6 6l12 12M18 6L6 18",
    );
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    path.setAttribute("stroke-width", "3");
    icon.append(path);
    return icon;
  }

  function stoppedIcon() {
    const icon = document.createElementNS(svgNamespace, "svg");
    icon.setAttribute("class", "renew-stopped-icon");
    icon.setAttribute("aria-hidden", "true");
    icon.setAttribute("width", "24");
    icon.setAttribute("height", "24");
    icon.setAttribute("viewBox", "0 0 24 24");
    const path = document.createElementNS(svgNamespace, "path");
    path.setAttribute("fill", "currentColor");
    path.setAttribute("fill-rule", "evenodd");
    path.setAttribute(
      "d",
      "M10.27 3.5a2 2 0 0 1 3.46 0l9 15A2 2 0 0 1 21 21.5H3a2 2 0 0 1-1.73-3z M11 9a1 1 0 0 1 2 0v5a1 1 0 0 1-2 0z M12 16.5a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 1 0 0-2.4",
    );
    icon.append(path);
    return icon;
  }

  function modal() {
    const dialog = document.createElement("dialog");
    dialog.className = "renew-modal";
    const title = node("h2"),
      stoppedListing = node("div", "renew-stopped-listing"),
      body = node("p"),
      list = node("ol", "renew-confirm-list"),
      buttons = node("div", "renew-actions");
    list.setAttribute("aria-label", "Selected Listings");
    list.tabIndex = 0;
    const tracker = node("div", "renew-tracker");
    tracker.hidden = true;
    // These basic dimensions also work if Firefox has cached an old stylesheet.
    tracker.style.width = "100%";
    tracker.style.alignSelf = "stretch";
    tracker.style.textAlign = "left";
    function progressRow(name, className) {
      const row = node("div", "renew-track-row");
      const label = node("div", "renew-track-labels");
      label.setAttribute("role", "status");
      const bar = document.createElement("progress");
      bar.className = "renew-progress-bar " + className;
      bar.setAttribute("aria-label", name + " progress");
      bar.style.width = "100%";
      bar.style.display = "block";
      row.append(label, bar);
      tracker.append(row);
      return { label, bar };
    }
    const batch = progressRow("Listing", "renew-batch-progress");
    batch.label.classList.add("renew-current-title");
    batch.label.dir = "auto";
    const counter = node("div", "renew-track-labels renew-listing-counter");
    batch.label.after(counter);
    const stages = progressRow("Stage", "renew-stage-progress");
    function updateTracker(state) {
      tracker.hidden = !state;
      if (!state) return;
      batch.bar.max = state.total;
      batch.bar.value = state.completed;
      batch.bar.setAttribute(
        "aria-valuetext",
        state.completed + " of " + state.total + " completed",
      );
      batch.label.textContent = state.title;
      const index =
        state.position ??
        Math.min(state.total, state.completed + (state.finished ? 0 : 1));
      counter.textContent = "Listing " + index + " of " + state.total;
      stages.bar.max = RELIST_STAGE_COUNT;
      stages.bar.value = state.finished
        ? RELIST_STAGE_COUNT
        : Math.max(0, state.stage - 1);
      let step = state.finished
        ? "Refreshed listing created."
        : RELIST_STAGES[state.stage - 1];
      if (!state.finished) {
        if (
          state.label === "Backing up listing details and media" ||
          state.label === "Restoring saved media" ||
          state.label === "Checking for an existing replacement"
        )
          step = state.label + "…";
        else if (state.label === "Preserving video")
          step = "Preserving listing video…";
        else if (state.label?.startsWith("Retrying removal verification "))
          step = state.label + " — checking Selling again…";
        else if (state.label === "Confirming removal in Selling")
          step = "Checking Selling — confirming removal before creation…";
        else if (state.label === "Verifying replacement")
          step = "Verifying the replacement details and media…";
        else if (state.label === "Confirming replacement in Selling")
          step = "Confirming the replacement in Selling…";
      }
      stages.label.textContent = state.stage
        ? "Step " + state.stage + " of " + RELIST_STAGE_COUNT + ": " + step
        : state.label + "…";
    }
    stoppedListing.dir = "auto";
    dialog.append(title, stoppedListing, body, tracker, list, buttons);
    document.body.append(dialog);
    const root = document.documentElement,
      previous = root.style.overflow;
    let finish = null,
      closed = false,
      report = null;
    const stop = (event) => event.stopPropagation();
    const close = () => {
      if (closed) return;
      closed = true;
      observer.disconnect();
      currentDialog = null;
      root.style.overflow = previous;
      if (dialog.open) dialog.close();
      dialog.remove();
      finish?.(false);
    };
    function display(heading, text, state = null) {
      check(!closed, "Dialog closed.");
      report?.remove();
      report = null;
      list.replaceChildren();
      buttons.replaceChildren();
      title.textContent = heading;
      const done = heading === COMPLETE_TITLE;
      const partial = heading === PARTIAL_TITLE;
      const issue = heading === STOPPED_TITLE || partial;
      dialog.classList.toggle("renew-final", done || issue);
      dialog.classList.toggle("renew-completed", done);
      dialog.classList.toggle("renew-issue", issue);
      dialog.classList.toggle("renew-partial", partial);
      if (issue) title.prepend(stoppedIcon());
      if (done) title.prepend(resultIcon(true, true));
      body.textContent = text;
      body.hidden = !text;
      const stopped = heading === STOPPED_TITLE;
      stoppedListing.textContent = stopped ? (state?.title ?? "") : "";
      stoppedListing.hidden = !stoppedListing.textContent;
      updateTracker(stopped ? null : state);
      dialog.setAttribute("aria-label", heading);
      dialog.focus();
    }
    function showDiagnostics(diagnostics) {
      const details = document.createElement("details");
      details.className = "renew-diagnostics";
      const summary = node("summary", "", "Diagnostic Log");
      const log = document.createElement("textarea");
      log.className = "renew-log";
      log.setAttribute("aria-label", "Diagnostic Log");
      log.dir = "ltr";
      log.readOnly = true;
      log.spellcheck = false;
      log.autocomplete = "off";
      log.value = diagnostics;
      const footer = node("div", "renew-copy-row");
      const status = node("span", "renew-copy-status");
      status.setAttribute("role", "status");
      const copy = document.createElement("button");
      copy.type = "button";
      copy.textContent = "Copy Log";
      copy.onclick = async (event) => {
        if (
          !event.isTrusted ||
          !dialog.open ||
          !details.open ||
          report !== details
        )
          return;
        try {
          await navigator.clipboard.writeText(diagnostics);
          status.textContent = "Log copied.";
        } catch {
          if (!dialog.open || !details.open || report !== details) return;
          log.value = diagnostics;
          log.focus();
          log.select();
          status.textContent = "Log selected. Press Ctrl+C or ⌘C to copy.";
        }
      };
      footer.append(status, copy);
      details.append(summary, log, footer);
      report = details;
      dialog.insertBefore(details, buttons);
    }
    function ask(
      heading,
      text,
      action = "",
      titles = [],
      diagnostics = "",
      state = null,
      recovery = null,
      offerRetry = false,
    ) {
      display(heading, text, state);
      if (diagnostics) showDiagnostics(diagnostics);
      const results = titles.length > 0 && typeof titles[0] !== "string";
      list.classList.toggle("renew-results", results);
      list.setAttribute(
        "aria-label",
        results ? "Listing Results" : "Selected Listings",
      );
      for (const entry of titles) {
        const name = results ? entry.title : entry;
        const row = node("li");
        const label = node("span", "renew-confirm-title", name);
        label.title = name;
        label.dir = "auto";
        if (results) row.append(resultIcon(entry.verified === true));
        row.append(label);
        if (results && entry.reason) {
          row.append(node("span", "renew-failure-reason", entry.reason));
        }
        list.append(row);
      }
      return new Promise((resolve) => {
        finish = resolve;
        const add = (label, value) => {
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = label;
          button.onclick = (event) => {
            if (event.isTrusted && dialog.open) {
              finish = null;
              buttons.replaceChildren();
              resolve(value === "retry" ? event : value);
            }
          };
          buttons.append(button);
        };
        // A failed create can leave no listing to edit. Keep the verified text
        // in memory for this dialog only, separate from the redacted report.
        if (recovery) {
          const copy = node("button", "", "Copy Listing Details");
          copy.type = "button";
          copy.onclick = async (event) => {
            if (
              !event.isTrusted ||
              !dialog.open ||
              current !== recovery.session ||
              recovery.session.abortController.signal.aborted
            )
              return;
            const { title, description, item_price } = recovery.value;
            try {
              await navigator.clipboard.writeText(
                [
                  title,
                  item_price.currency + " " + item_price.price,
                  "",
                  description,
                ].join("\n"),
              );
              copy.textContent = "Listing Details Copied";
            } catch {
              copy.textContent = "Copy Failed — Retry";
            }
          };
          buttons.append(copy);
        }
        const reloadOnClick =
          heading === STOPPED_TITLE || heading === PARTIAL_TITLE;
        const dismiss =
          heading === COMPLETE_TITLE || reloadOnClick
            ? "Reload Page"
            : action
              ? "Cancel"
              : "OK";
        add(dismiss, reloadOnClick ? "reload" : false);
        if (action) add(action, action === RETRY_FAILED ? "retry" : true);
        if (offerRetry) add("Retry Creation", "retry");
        buttons.firstElementChild?.focus();
      });
    }
    const observer = new MutationObserver(() => {
      if (!dialog.isConnected || !dialog.open) {
        epoch++;
        current?.abortController.abort();
        close();
      }
    });
    dialog.oncancel = (e) => {
      e.preventDefault();
      if (finish) {
        finish(false);
        finish = null;
      }
    };
    for (const event of [
      "keydown",
      "keyup",
      "pointerdown",
      "click",
      "copy",
      "wheel",
      "touchstart",
    ])
      dialog.addEventListener(event, stop);
    try {
      dialog.showModal();
      root.style.overflow = "hidden";
      observer.observe(document.body, { childList: true });
      observer.observe(dialog, { attributes: true, attributeFilter: ["open"] });
      currentDialog = { ask, display, close };
      return currentDialog;
    } catch (error) {
      close();
      throw error;
    }
  }
  function userSafe(error) {
    const detail = error instanceof Error ? error.message : "";
    return /^[a-zA-Z0-9 .,_'’–-]{1,160}$/.test(detail) &&
      !/token|cookie|dtsg|lsd/i.test(detail)
      ? detail
      : "Marketplace returned an unexpected response. Check Selling.";
  }
  async function handleRelistSelected(
    event,
    repair = null,
    mode = "normal",
    retryIds = null,
  ) {
    const verify = mode === "verify";
    const retry = mode === "retry" || verify;
    const review = mode === "discard";
    const download = mode === "download";
    const verifyListing = mode === "verify-listing";
    const backupAction = retry || review || download || verifyListing;
    event.preventDefault();
    if (
      !event.isTrusted ||
      running ||
      pendingScan ||
      !current ||
      (!marketplaceState.sync_done && !download) ||
      (!backupAction && !repair && !(retryIds ?? selectedListingIds).length)
    )
      return;
    const ids = Object.freeze(
      backupAction
        ? []
        : repair
          ? [repair.id]
          : [...new Set(retryIds ?? selectedListingIds)],
    );
    const session = current;
    const total = retry || verifyListing ? 1 : ids.length;
    const trace = batchReport(total);
    const failures = [];
    const results = new Array(total);
    let lastFailureLog = "";
    session.trace = trace;
    running = true;
    let ui,
      releaseLock,
      completed = 0,
      refresh = !!retryIds,
      reloadRequested = false,
      retryClick = null,
      retryFailedClick = null,
      restoreIds = retryIds,
      recovery = null,
      tracker = null;
    const key = checkpointKey(session.user);
    // Aggregate locally. Never include titles, URLs, account data or identifiers.
    const timings = new Map();
    let phase = null;
    let started = 0;
    const mark = (next) => {
      const now = performance.now();
      if (phase)
        timings.set(
          phase,
          (timings.get(phase) || 0) + Math.round(now - started),
        );
      phase = next;
      if (next) trace.phase(next);
      started = now;
    };
    async function skipBeforeDelete(attempt, error) {
      if (
        attempt.deletionStarted ||
        attempt.cleanupPending ||
        session !== current ||
        session.epoch !== epoch ||
        session.abortController.signal.aborted ||
        !pageActive() ||
        error?.name === "AbortError" ||
        [
          "BATCH_PAUSED",
          "SESSION_REJECTED",
          "SESSION_EXPIRED",
          "ACCOUNT_CHANGED",
          "ACCOUNT_MISMATCH",
          "ACCOUNT_UNVERIFIED",
        ].includes(error?.code) ||
        [401, 403, 429, 503].includes(error?.status) ||
        /active seller lock|account changed|session changed|check facebook and cdn site access|requested a pause/i.test(
          error?.message ?? "",
        )
      )
        throw error;
      networkReady();
      await authenticate(session);
      const pending = (await browser.storage.local.get(key))[key];
      ensure(session);
      check(
        !pending,
        "A recovery record needs review. Check Selling before continuing.",
      );
      const { id, position, title } = attempt;
      const code =
        error instanceof Renew.ValidationError ? error.code : "ITEM_ERROR";
      trace.event("Skipped listing " + position + " before deletion — " + code);
      const failure = {
        id,
        position,
        title: title || "Listing " + position + " (title unavailable)",
        reason: userSafe(error),
        diagnostic: "Listing " + position + " — " + phase + " — " + code,
      };
      failures.push(failure);
      results[position - 1] = failure;
      const snapshot = new Map(timings);
      snapshot.set(
        phase,
        (snapshot.get(phase) || 0) + Math.round(performance.now() - started),
      );
      lastFailureLog = trace.render(error, completed, null, snapshot);
      recovery = null;
      // A bad operation descriptor for one editor must not poison the next.
      session.composer = null;
    }
    async function showFailures() {
      mark(null);
      refresh = true;
      failures.sort((a, b) => a.position - b.position);
      restoreIds = failures.map(({ id }) => id);
      const single = total === 1;
      const counts =
        completed +
        " of " +
        total +
        " verified. " +
        failures.length +
        " skipped before deletion.";
      const message = single
        ? (tracker ? failures[0].reason + "\n\n" : "") +
          "No deletion was sent for this listing."
        : "";
      const diagnostics = single
        ? lastFailureLog
        : [
            counts,
            failures.map((entry) => entry.diagnostic).join("\n"),
            "Most recent skipped listing\n" + lastFailureLog,
          ].join("\n\n");
      const choice = await ui.ask(
        single ? STOPPED_TITLE : PARTIAL_TITLE,
        message,
        RETRY_FAILED,
        single && tracker ? [] : results,
        diagnostics,
        single ? tracker : null,
      );
      if (choice === "reload") reloadRequested = true;
      else if (choice?.isTrusted) retryFailedClick = choice;
    }
    try {
      mark("Session and seller lock");
      ui = modal();
      ui.display(
        "RE:new",
        "Checking the current seller and selected listings…",
      );
      freezeControls(true);
      releaseLock = await acquire(session);
      trace.event("Exclusive seller lock acquired");
      await authenticate(session);
      trace.event("Selling session matched");
      const pending = (await browser.storage.local.get(key))[key];
      if (
        backupAction &&
        current?.pending &&
        !Renew.similar(current.pending, pending)
      )
        throw new Error("The saved operation has changed. Refresh Selling.");
      if (download) {
        mark("Preparing listing archive");
        ui.display(
          "Preparing Backup:",
          "Saving listing details and media to a ZIP file…",
        );
        await downloadBackup(session, pending);
        return;
      }
      if (verifyListing) {
        mark("Checking the recorded replacement");
        refresh = true;
        await verifySavedReplacement(session, pending, ui);
        return;
      }
      if (retry) {
        // The preceding failure may have left the original panel stale.
        refresh = true;
        mark("Loading saved backup");
        check(
          verify ? canVerifyRemoval(pending) : canRetry(pending),
          "The saved operation has changed. Refresh Selling.",
        );
        const original = pending.original;
        const saved = await savedBackup(session, pending);
        const { title } = saved.value;
        const known = new Map();
        if (verify) {
          mark("Verifying previous removal");
          trace.item(1);
          tracker = {
            title,
            total,
            completed,
            stage: 3,
            label: "Confirming removal in Selling",
            finished: false,
          };
          ui.display(
            "Verifying Removal:",
            "Checking the original and the saved backup. No deletion will be sent.",
            tracker,
          );
          check(
            await verifyRemoval(
              session,
              known,
              original,
              saved.value,
              2,
              removalProbe(session, original),
              pending,
              (label) => {
                tracker.label = label;
                ui.display(
                  "Verifying Removal:",
                  "No deletion will be sent.",
                  tracker,
                );
              },
            ),
            "Could not confirm removal of the original. The backup is still saved.",
            "REMOVAL_UNCONFIRMED",
          );
          await authenticate(session);
          const latest = (await browser.storage.local.get(key))[key];
          check(
            canVerifyRemoval(latest) &&
              latest.original === original &&
              latest.time === pending.time,
            "The saved operation has changed. Refresh Selling.",
          );
          trace.event(
            "Previous removal independently verified. No deletion sent.",
          );
        }
        if (
          !(await ui.ask(
            "Retry Creation?",
            "Check Selling and Needs Attention first. If a replacement already exists, cancel. RE:new will upload the saved media and create one listing without deleting anything.",
            "Retry Creation",
            [title],
          ))
        )
          return;
        recovery = { session, value: saved.value };
        trace.item(1);
        const progress = (stage, label) => {
          mark(label);
          tracker = {
            title,
            total,
            completed,
            stage,
            label,
            finished: false,
          };
          ui.display("Relisting in Progress:", "", tracker);
        };
        progress(1, "Checking for an existing replacement");
        await checkRetry(session, original, saved.value, known, verify);
        const ops = await getOperations(session, true);
        await replaceOne(session, ops, original, saved, progress, known, null, {
          retry: true,
        });
        recovery = null;
        completed = 1;
        refresh = true;
        mark(null);
        await ui.ask(COMPLETE_TITLE, "", "", [{ title, verified: true }]);
        return;
      }
      check(!review || pending?.backup, "No saved operation was found.");
      if (pending) {
        mark("Recovery review");
        const observed = new Set();
        const activeIds = new Set(
          (await inventory(session, (row) => observed.add(row.id))).map(
            (row) => row.id,
          ),
        );
        const present = (id) =>
          activeIds.has(id)
            ? "visible"
            : observed.has(id)
              ? "inactive"
              : "not shown";
        const state =
          "Original " +
          pending.original +
          " (" +
          present(pending.original) +
          ")" +
          (pending.replacement
            ? " · Replacement " +
              pending.replacement +
              " (" +
              present(pending.replacement) +
              ")"
            : " · Replacement ID unknown");
        if (
          pending.replacement &&
          observed.has(pending.original) &&
          observed.has(pending.replacement)
        ) {
          await ui.ask(
            "Two Listings Need Review:",
            state +
              "\n\nResolve the duplicate manually in Selling, then refresh.",
          );
        } else if (
          await ui.ask(
            "Check the Previous Operation:",
            state +
              "\nLast step — " +
              pending.stage +
              ".\nCheck Marketplace for missing or duplicate listings before clearing this alert. No operation will be retried." +
              (pending.backup
                ? "\n\nConfirming permanently discards the saved listing and media. Cancel to keep the backup."
                : ""),
            "I Reviewed Marketplace",
          )
        ) {
          await authenticate(session);
          if (pending.backup) await clearBackup(session, pending.original);
          await browser.storage.local.remove(key);
        }
        refresh = true;
        return;
      }
      mark("Checking titles");
      const candidates = attentionCards(listingArea, rows, false, true);
      const ready = [];
      for (const [index, id] of ids.entries()) {
        const attempt = {
          id,
          position: index + 1,
          title: "",
          approval: candidates.get(id),
          deletionStarted: false,
          cleanupPending: false,
        };
        try {
          const row = selectableRow(id);
          check(row, "Selection changed. Refresh Selling.");
          const match = attempt.approval;
          attempt.title = Renew.listingText(
            row.marketplace_listing_title ?? row.title,
            "title",
          );
          if (repair)
            check(
              match?.duplicate &&
                match.card === repair.card &&
                match.image === repair.image,
              "The duplicate warning changed. Review Needs Attention.",
            );
          if (!attempt.title) {
            trace.item(attempt.position);
            ui.display("Checking Titles:", "Reading missing listing details…");
            const source = await readItem(session, id);
            attempt.title =
              Renew.listingText(
                source.target.marketplace_listing_title,
                "title",
              ) ?? (await details(session, id, source)).value.title;
          }
          check(attempt.title, "The listing title could not be verified.");
          if (match?.unlisted)
            check(
              attentionTitleMatches(match.card, attempt.title),
              "The item title does not match the Needs Attention card.",
            );
          ready.push(attempt);
        } catch (error) {
          trace.item(attempt.position);
          await skipBeforeDelete(attempt, error);
        }
      }
      if (!ready.length) {
        await showFailures();
        return;
      }
      const warning =
        (failures.length
          ? failures.length + " skipped during title checks. "
          : "") +
        (ready.length > 20
          ? "Large batches may trigger activity checks. "
          : "");
      trace.item(0);
      mark("Confirmation");
      if (
        !(await ui.ask(
          repair
            ? "Delete and Relist This Duplicate?"
            : "Relist " +
                ready.length +
                (ready.length === 1 ? " Listing?" : " Listings?"),
          warning +
            (repair
              ? "Facebook did not post this duplicate. Only the listing below will be deleted. "
              : ready.some((item) => item.approval)
                ? "Your selection includes items from Needs Attention. "
                : "") +
            "RE:new backs up the details and media locally, deletes each original and checks Selling before it creates a replacement. If creation fails, the original will be gone. You can retry from the backup.",
          repair ? "Delete & Relist" : "Relist Selected",
          ready.map((item) => item.title),
        ))
      )
        return;
      mark("Inventory");
      tracker = {
        title: ready[0].title,
        position: ready[0].position,
        total,
        completed,
        stage: 0,
        finished: false,
        label: "Verifying current inventory",
      };
      ui.display("Relisting in Progress:", "", tracker);
      await authenticate(session);
      const fresh = new Map();
      panelInventory = null;
      const activeRows = await inventory(session, (row) =>
        fresh.set(row.id, null),
      );
      rememberInventory(session, activeRows);
      for (const row of activeRows) fresh.set(row.id, row);
      trace.event("Fresh inventory — " + activeRows.length + " active records");
      const flagged = attentionCards(listingArea, fresh, false, true);
      function checkApproval(id, prior) {
        check(
          fresh.get(id) || (prior?.unlisted && !fresh.has(id)),
          "A selected listing is no longer active.",
        );
        check(
          prior
            ? matchesApproval(prior, flagged.get(id))
            : !flagged.has(id) && !Renew.duplicate(fresh.get(id)),
          "The duplicate warning changed. Review Needs Attention and select the listing again.",
          "DUPLICATE_CHANGED",
        );
      }
      mark("Setup");
      tracker.label = "Resolving Marketplace operations";
      ui.display("Relisting in Progress:", "", tracker);
      const ops = await getOperations(session);
      trace.event("Marketplace, create and removal operations resolved");
      for (const attempt of ready) {
        const { id, title, position, approval } = attempt;
        trace.item(position);
        const progress = (stage, label) => {
          mark(label);
          tracker = {
            title,
            position,
            total,
            completed,
            stage,
            label,
            finished: false,
          };
          ui.display("Relisting in Progress:", "", tracker);
        };
        progress(1, "Checking listing details");
        try {
          checkApproval(id, approval);
          if (approval?.unlisted)
            trace.event(
              "Needs Attention — explicit item ID outside active inventory",
            );
          else trace.record("Inventory", fresh.get(id), id);
          const item = await details(session, id);
          if (!approval?.unlisted)
            Renew.verifyInventoryRow(fresh.get(id), item.value);
          check(
            Renew.matchesDisplayText(title, item.value.title, "title"),
            "The title changed. Review the listing.",
          );
          trace.event("Inventory and confirmed title verified");
          refresh = true;
          recovery = { session, value: item.value };
          await replaceOne(session, ops, id, item, progress, fresh, approval, {
            attempt,
          });
        } catch (error) {
          await skipBeforeDelete(attempt, error);
          continue;
        }
        recovery = null;
        results[position - 1] = { title, verified: true };
        completed++;
        tracker = {
          ...tracker,
          completed,
          finished: true,
          label: "Listing verified",
        };
        ui.display("Relisting in Progress:", "", tracker);
      }
      if (failures.length) {
        await showFailures();
        return;
      }
      mark(null);
      await ui.ask(COMPLETE_TITLE, "", "", results);
    } catch (error) {
      mark(null);
      trace.event(
        "Stopped — " +
          (session.abortController.signal.aborted
            ? "session cancelled"
            : "session not cancelled"),
      );
      refresh = true;
      let pending;
      try {
        pending = (await browser.storage.local.get(key))[key];
      } catch {
        pending = { stage: "recovery status unavailable" };
      }
      if (download) {
        if (ui && currentDialog === ui)
          await ui.ask(
            "Backup Download Failed:",
            userSafe(error) + " The saved backup was not cleared.",
          );
        return;
      }
      const advice = pending?.deleteFirst
        ? pending.stage === "removal pending"
          ? canVerifyRemoval(pending)
            ? "No replacement was submitted. Keep the backup and select Verify Removal in the panel to check again without deleting anything."
            : "Removal may have started. No replacement was submitted. Check Selling before continuing."
          : pending.replacement
            ? canVerifyListing(pending)
              ? "Facebook returned a replacement ID. Use Verify Listing to check it again or Download Backup to save your files. No second copy will be created."
              : "The original was removed. Check replacement " +
                pending.replacement +
                " in Selling before continuing."
            : canRetry(pending)
              ? "Your backup is saved. Check Selling for a replacement before choosing Retry Creation."
              : "The original was removed. Check Selling for a replacement before recreating the listing manually."
        : pending
          ? "Last recorded step — " +
            pending.stage +
            ". Inspect Selling before continuing."
          : "No further items will be processed. Check Selling before continuing.";
      if (ui && currentDialog === ui) {
        const choice = await ui.ask(
          STOPPED_TITLE,
          userSafe(error) +
            "\n\n" +
            advice +
            (failures.length
              ? "\n\nEarlier listings skipped before deletion"
              : ""),
          "",
          failures,
          trace.render(error, completed, pending, timings),
          tracker,
          pending?.deleteFirst &&
            recovery?.session === current &&
            !session.abortController.signal.aborted
            ? recovery
            : null,
          canRetry(pending) &&
            current === session &&
            !session.abortController.signal.aborted &&
            !["RETRY_MATCH_FOUND", "RETRY_ORIGINAL_PRESENT"].includes(
              error?.code,
            ) &&
            !!recovery,
        );
        if (choice === "reload") reloadRequested = true;
        else if (choice?.isTrusted) {
          // The operation may have advanced from removal pending to create
          // pending since the panel was drawn. Bind retry to this exact record.
          session.pending = pending;
          retryClick = choice;
        }
      }
    } finally {
      session.trace = null;
      if (timings.size)
        console.debug(
          "[RE:new] Batch timings (ms)",
          Object.fromEntries(timings),
        );
      ui?.close();
      session.videoConfig = null;
      session.composer = null;
      running = false;
      releaseLock?.();
      if (
        (retryClick || retryFailedClick) &&
        current === session &&
        epoch === session.epoch &&
        pageActive()
      ) {
        freezeControls(false);
        if (retryFailedClick) {
          // Re-enter through the trusted confirmation path. Only these
          // exact original IDs can participate in the next attempt.
          void handleRelistSelected(
            retryFailedClick,
            repair,
            "normal",
            restoreIds,
          );
        } else void handleRelistSelected(retryClick, null, "retry");
      } else if (
        (refresh || epoch !== session.epoch || !panelNode?.isConnected) &&
        pageActive()
      ) {
        resetIdentity();
        if (
          epoch === session.epoch &&
          (reloadRequested || (total && completed === total))
        )
          location.reload();
        else
          void scan(
            restoreIds ? { seller: session.user, ids: restoreIds } : null,
          );
      } else if (pageActive()) {
        freezeControls(false);
        updateControls();
        scheduleCards();
      }
    }
  }
  function freezeControls(disabled) {
    for (const btn of panelNode?.querySelectorAll("button") || [])
      btn.disabled = disabled;
    for (const binding of cards.values()) binding.button.disabled = disabled;
    for (const binding of repairs.values()) binding.button.disabled = disabled;
  }
  function updateBadge(count) {
    if (pageActive())
      void message({ kind: "badge", count }).catch(() => undefined);
  }
  function updateStaleControls() {
    const days = panelNode?.querySelector("#mrf-stale-days");
    if (days) days.textContent = String(staleDaysThreshold);
    const { start, end } = Renew.staleRange(bulkListings(), staleDaysThreshold);
    const count = end - start;
    const badge = panelNode?.querySelector("#mrf-stale-count");
    if (badge) badge.textContent = String(count);
    updateBadge(count);
  }
  function adjustStaleDays(delta) {
    if (running) return;
    staleDaysThreshold = normalizeStaleDays(staleDaysThreshold + delta);
    updateStaleControls();
    for (const entry of cards.values())
      entry.age?.classList.toggle("stale", entry.days >= staleDaysThreshold);
  }
  function updateCardSelection({ id, button }) {
    const picked = selection.has(id);
    if (button.getAttribute("aria-pressed") === String(picked)) return;
    button.classList.toggle("selected", picked);
    button.setAttribute("aria-pressed", String(picked));
    button.setAttribute(
      "aria-label",
      picked ? "Deselect listing" : "Select listing",
    );
    button.textContent = picked ? "✓" : "";
  }
  function updateControls() {
    selection = new Set(selectedListingIds);
    for (const binding of cards.values()) updateCardSelection(binding);
    updateSelectionBar();
    const submit = panelNode?.querySelector("#" + RELIST_BUTTON_ID);
    if (submit) {
      submit.disabled =
        running || !selectedListingIds.length || !marketplaceState.sync_done;
      submit.querySelector("#mrf-relist-label").textContent =
        "Relist Selected (" + selectedListingIds.length + ")";
    }
  }
  function setSelectedListings(ids) {
    if (running || !marketplaceState.sync_done) return;
    selectedListingIds = ids.filter((id) => selectableRow(id));
    updateControls();
  }
  const CARD =
    '[role="row"],tr,[role="article"],article,[role="listitem"],[role="gridcell"],[data-listing-id],[data-marketplace-listing-id]';
  const LINK = 'a[href*="/marketplace/item/"],a[href*="listing_id="]';
  const OWN_UI =
    "#mrf-select-btn,.renew-modal,.mrf-age,.mrf-pick-btn,.renew-repair";

  // Facebook serves different sizes of a cover from different CDN hosts.
  // Keep only the complete final path component, never signed query strings.
  function photoKey(raw) {
    if (!raw) return null;
    try {
      return new URL(Renew.media(raw)).pathname.split("/").pop() || null;
    } catch {
      return null;
    }
  }
  function indexPhotos(listings, index = photoIds) {
    index.clear();
    for (const item of listings) {
      if (!item) continue;
      const photo = item.primary_listing_photo;
      const key = photoKey(
        photo?.image?.uri ??
          photo?.image?.url ??
          photo?.uri ??
          item.listing_photos?.[0]?.image?.uri,
      );
      if (!key) continue;
      if (!index.has(key)) index.set(key, new Set());
      index.get(key).add(item.id);
    }
  }
  // A cover photo, and even a link to the seller's own item, can also
  // appear in a shipping prompt, profile card or ad preview inside main.
  const SECONDARY =
    'aside,nav,dialog,footer,[role="complementary"],[role="navigation"],[role="dialog"],[role="banner"],[role="contentinfo"]';
  const LANDMARK =
    'h1,h2,h3,h4,h5,h6,[role="heading"],span,input[placeholder],[aria-label*="listings" i],[aria-label="Reach buyers nationwide" i]';
  const LISTINGS = /^(?:search\s+)?(?:your|my)\s+listings$/i;
  const PROMOTION =
    /^(?:reach buyers nationwide|marketplace profile|promote your listings(?: to reach more buyers)?|need help\?)$/i;
  // A duplicate warning is meaningful only within Facebook's Needs Attention
  // section. Compare the full sentence even when emphasis splits it into spans.
  const DUPLICATE_MESSAGE =
    "thislookslikeaduplicatesowedidn'tpostit.deleteitandtryagain.";
  const duplicateKey = (text) =>
    text
      .replace(/[\s\u200b]+/g, "")
      .replace(/[’‘]/g, "'")
      .toLowerCase();
  function duplicateNotice(element) {
    return /duplicate|needs\s*attention|all\s*listings/i.test(
      element?.textContent || element?.getAttribute?.("aria-label") || "",
    );
  }
  const ATTENTION_EXCLUDED =
    SECONDARY + "," + OWN_UI + ',[hidden],[aria-hidden="true"],script,style';
  function attentionSection(area) {
    if (!area?.isConnected) return null;
    let start;
    for (const marker of area.querySelectorAll(
      LANDMARK + ',div,[aria-label*="attention" i]',
    )) {
      if (
        marker.localName === "div" &&
        marker.childElementCount &&
        !marker.matches('[role="heading"],[aria-label]') &&
        !marker.firstChild?.nodeValue?.trim()
      )
        continue;
      const label = marker.getAttribute("aria-label") || marker.textContent;
      if (!label || label.length > 100) continue;
      const key = duplicateKey(label);
      const heading = /^needsattention(?:\(\d+\)|\d+)?(?:hide)?$/.test(key);
      const stop =
        /^alllistings(?:\(\d+\)|\d+)?(?:hide)?$/.test(key) ||
        PROMOTION.test(label.trim());
      if (
        (!heading && !stop) ||
        marker.closest(ATTENTION_EXCLUDED + "," + CARD + "," + LINK)
      )
        continue;
      if (start && stop) return { start, end: marker };
      if (heading) start = marker;
    }
    return start ? { start, end: null } : null;
  }
  function inAttention(element, section) {
    return (
      !!section &&
      follows(element, section.start) &&
      (!section.end || !follows(element, section.end))
    );
  }
  // Match whole labels only. A title or a shared photo by itself cannot
  // authorize selection when no exact Marketplace link is present.
  const ATTENTION_LABELS =
    'span,div,p,strong,a,b,bdi,button,h1,h2,h3,h4,h5,h6,[role="alert"],[role="status"]';
  function attentionTitleMatches(card, verifiedTitle) {
    return (
      !!card &&
      typeof verifiedTitle === "string" &&
      !!verifiedTitle.trim() &&
      [...card.querySelectorAll(ATTENTION_LABELS)].some(
        (part) =>
          !part.closest(ATTENTION_EXCLUDED) &&
          Renew.sameTitle(part.textContent, verifiedTitle),
      )
    );
  }
  function attentionCards(
    area,
    inventory = rows,
    requireId = false,
    allowMissing = false,
    section = attentionSection(area),
  ) {
    const result = new Map();
    if (!section || (!inventory.size && !allowMissing)) return result;
    const covers = inventory === rows ? photoIds : new Map();
    if (inventory !== rows) indexPhotos(inventory.values(), covers);
    const byTitle = new Map();
    const key = (text) => text.normalize("NFC").trim().replace(/\s+/g, " ");
    const titleOf = (item) => {
      const raw = item?.marketplace_listing_title ?? item?.title;
      const title = typeof raw === "string" ? raw : raw?.text;
      return typeof title === "string" ? key(title) : "";
    };
    for (const item of inventory.values()) {
      const title = titleOf(item);
      if (!title || !Renew.active(item)) continue;
      if (!byTitle.has(title)) byTitle.set(title, []);
      byTitle.get(title).push(item);
    }
    const selector = LINK + ",[data-listing-id],[data-marketplace-listing-id]";
    const visiblePhoto = (image) => {
      const width = Number(image.getAttribute("width"));
      return !(width > 0 && width < 48) && !image.closest(ATTENTION_EXCLUDED);
    };
    for (const image of area.querySelectorAll("img")) {
      if (!inAttention(image, section) || !visiblePhoto(image)) continue;
      // A warning, photo trigger and listing controls are often siblings.
      // Stop at a row boundary or before including a second listing.
      const row = image.closest(
        'article,[role="article"],[role="row"],[role="listitem"],tr',
      );
      let card = image.parentElement,
        best = null;
      while (
        card &&
        card !== area &&
        !card.contains(section.start) &&
        !(section.end && card.contains(section.end))
      ) {
        if ([...card.querySelectorAll("img")].filter(visiblePhoto).length !== 1)
          break;
        if (
          [
            ...card.querySelectorAll(
              'article,[role="article"],[role="row"],[role="listitem"],tr',
            ),
          ].some((other) => !other.contains(image))
        )
          break;
        best = card;
        if (card === row) break;
        card = card.parentElement;
      }
      card = best;
      if (!card) continue;
      const labels = new Set();
      let duplicate = false;
      for (const part of card.querySelectorAll(ATTENTION_LABELS)) {
        if (part.closest(ATTENTION_EXCLUDED)) continue;
        const label = key(part.textContent);
        if (!label) continue;
        labels.add(label);
        if (
          duplicateKey(label) === DUPLICATE_MESSAGE &&
          !part.closest('h1,h2,h3,h4,h5,h6,[role="heading"]') &&
          !part.querySelector("img")
        )
          duplicate = true;
      }
      if (
        [...labels].some((label) =>
          /^(?:sold|pending|draft|in review|inactive)(?:\s*[·•]|$)/i.test(
            label,
          ),
        )
      )
        continue;
      const ids = new Set();
      const sources = [...card.querySelectorAll(selector)];
      if (card.matches(selector)) sources.push(card);
      for (const source of sources) {
        if (source.closest(ATTENTION_EXCLUDED)) continue;
        if (source.matches(LINK)) ids.add(Renew.cardId([source.href]));
        for (const attr of ["data-listing-id", "data-marketplace-listing-id"])
          if (source.hasAttribute(attr)) ids.add(source.getAttribute(attr));
      }
      if (ids.size > 1 || (requireId && !ids.size)) continue;
      const source =
        image.srcset || image.closest("picture")
          ? image.currentSrc || image.src
          : image.src;
      const cover = covers.get(photoKey(source));
      if (!ids.size && cover?.size === 1) ids.add(cover.values().next().value);
      if (!ids.size && !cover) {
        for (const label of labels) {
          for (const candidate of byTitle.get(label) || []) {
            const price = candidate.listing_price;
            if (
              typeof price?.formatted_amount === "string" &&
              key(price.formatted_amount)
            ) {
              if (labels.has(key(price.formatted_amount)))
                ids.add(candidate.id);
            } else if (
              price?.currency === "USD" &&
              /^\d+(?:\.00?)?$/.test(String(price.amount))
            ) {
              const amount = String(price.amount).split(".")[0];
              if (labels.has("$" + amount) || labels.has("$" + amount + ".00"))
                ids.add(candidate.id);
            }
          }
        }
      }
      if (ids.size !== 1) continue;
      const [id] = ids;
      const item = inventory.get(id);
      if (!Renew.id(id) || (cover && !cover.has(id))) continue;
      // Selling can omit a refused item. An explicit item ID and active label
      // allow manual selection only. Verify the title and seller before writes.
      const unlisted = !inventory.has(id);
      if (
        unlisted
          ? !allowMissing ||
            !sources.length ||
            ![...labels].some((label) => /^active(?:\s*[·•]|$)/i.test(label))
          : !Renew.active(item)
      )
        continue;
      const title = titleOf(item);
      if (
        title &&
        !labels.has(title) &&
        !Renew.sameTitle(image.alt || "", title)
      )
        continue;
      if (!title && !sources.length) continue;
      result.set(id, { card, image, duplicate, unlisted });
    }
    return result;
  }
  function duplicateCards(
    area,
    inventory = rows,
    requireId = false,
    allowMissing = false,
  ) {
    return new Map(
      [...attentionCards(area, inventory, requireId, allowMissing)].filter(
        ([, match]) => match.duplicate,
      ),
    );
  }
  const unlistedRows = new Map();
  function selectableRow(id) {
    return rows.get(id) ?? unlistedRows.get(id);
  }
  const attentionByCard = new Map();
  let attentionRange = null;
  const repairs = new Map();
  let checkNotices = true;
  const needsRepair = (id) => repairs.has(id) || Renew.duplicate(rows.get(id));
  function bulkListings() {
    return marketplaceState.active_listings.filter(
      (row) => !needsRepair(row.id),
    );
  }
  function updateRepairs() {
    checkNotices = false;
    attentionRange = attentionSection(listingArea);
    const matches = attentionCards(
      listingArea,
      rows,
      false,
      true,
      attentionRange,
    );
    const hadUnlisted = !!unlistedRows.size;
    let changed = false;
    for (const id of unlistedRows.keys()) {
      if (matches.get(id)?.unlisted) continue;
      unlistedRows.delete(id);
      changed = true;
    }
    for (const card of attentionByCard.keys()) dirty.add(card);
    attentionByCard.clear();
    for (const [id, match] of matches) {
      if (match.unlisted && !unlistedRows.has(id)) {
        unlistedRows.set(id, { id });
        changed = true;
      }
      attentionByCard.set(match.card, { id, ...match });
      dirty.add(match.card);
      if (!match.duplicate) matches.delete(id);
    }
    if (!rows.size && hadUnlisted !== !!unlistedRows.size) renderControlPanel();
    for (const [id, entry] of repairs) {
      const next = matches.get(id);
      if (
        entry.card === next?.card &&
        entry.image === next.image &&
        entry.button.parentElement === entry.card
      )
        continue;
      entry.button.remove();
      repairs.delete(id);
      selectedListingIds = selectedListingIds.filter((other) => other !== id);
      changed = true;
    }
    for (const [id, { card, image }] of matches) {
      if (repairs.has(id)) continue;
      const button = node("button", "renew-repair", "Delete & Relist");
      button.type = "button";
      const entry = { id, card, image, button };
      button.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (
          !event.isTrusted ||
          repairs.get(id) !== entry ||
          !button.isConnected ||
          !pageActive()
        )
          return;
        const live = duplicateCards(listingArea, rows, false, true).get(id);
        if (live?.card !== card || live.image !== image) return;
        void handleRelistSelected(event, entry);
      };
      for (const name of [
        "pointerdown",
        "pointerup",
        "mousedown",
        "mouseup",
        "keydown",
        "keyup",
      ])
        button.addEventListener(name, (e) => e.stopPropagation());
      selectedListingIds = selectedListingIds.filter((other) => other !== id);
      repairs.set(id, entry);
      card.append(button);
      changed = true;
    }
    if (changed) {
      for (const card of cards.keys()) dirty.add(card);
      if (scope) queueCards(scope.root);
      setSelectedListings(selectedListingIds);
      updateStaleControls();
    }
  }
  let scope = null;
  function sectionLabel(mark) {
    const value = (
      mark.getAttribute("aria-label") ||
      mark.getAttribute("placeholder") ||
      mark.textContent
    ).trim();
    return LISTINGS.test(value) || PROMOTION.test(value) ? value : null;
  }
  function containsLandmark(node) {
    if (!(node instanceof Element)) return false;
    if (node.matches(LANDMARK) && sectionLabel(node)) return true;
    for (const mark of node.querySelectorAll(LANDMARK)) {
      if (sectionLabel(mark)) return true;
    }
    return false;
  }
  function listingScope(area) {
    let start = null,
      end = null;
    for (const mark of area.querySelectorAll(LANDMARK)) {
      const label = sectionLabel(mark);
      if (!label || mark.closest(SECONDARY)) continue;
      if (!start && LISTINGS.test(label)) {
        start = mark;
        end = null;
      } else if (!end && PROMOTION.test(label)) end = mark;
    }
    if (!start) return { root: area, start, end };
    // Find the listings column, not the shared parent of both columns.
    // The heading and the results can be in separate nested wrappers.
    if (
      start.matches(
        'section,[role="region"],[role="list"],[role="grid"],[role="feed"]',
      )
    )
      return { root: start, start, end };
    for (
      let root = start;
      root && area.contains(root);
      root = root.parentElement
    ) {
      for (const image of root.querySelectorAll("img")) {
        if (
          !follows(image, start) ||
          (end && follows(image, end)) ||
          image.closest(SECONDARY)
        )
          continue;
        if (
          image.closest(CARD + "," + LINK) ||
          photoIds.has(photoKey(image.currentSrc || image.src))
        )
          return { root, start, end };
      }
    }
    // The sidebar sometimes loads before the actual rows.
    return { root: start, start, end, pending: true };
  }
  function follows(element, anchor) {
    return Boolean(
      anchor.compareDocumentPosition(element) &
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  }
  function inListings(image) {
    if (!scope || !scope.root.contains(image) || image.closest(SECONDARY))
      return false;
    if (scope.start && !follows(image, scope.start)) return false;
    if (scope.end && follows(image, scope.end)) return false;
    // During hydration Facebook may show bare thumbnails before the
    // listings heading. Only recognize structured seller cards then.
    if (!scope.start) {
      if (!image.closest(CARD + "," + LINK + ',[role="button"]')) return false;
      const width = Number(image.getAttribute("width"));
      if (width > 0 && width < 64) return false;
    }
    return true;
  }
  function cardFor(element) {
    const row = element.closest(CARD);
    if (row) return row;
    const trigger = element.closest('[role="button"],' + LINK);
    if (!trigger) return element.parentElement;
    const parent = trigger.parentElement;
    // Prefer a wrapper outside the click target. Ignore our own controls.
    const sibling = trigger.nextElementSibling;
    if (
      parent &&
      parent !== listingArea &&
      parent.firstElementChild === trigger &&
      (!sibling || boundCard.get(sibling) === parent)
    )
      return parent;
    if (trigger.matches(LINK) && !trigger.querySelector("img")) return parent;
    return trigger;
  }
  function readCard(card) {
    const attention = attentionByCard.get(card);
    if (attention) return attention;
    const links = [...card.querySelectorAll(LINK)];
    if (card.matches(LINK)) links.push(card);
    let id = Renew.cardId(links.map((link) => link.href));
    if (links.length && !id) return null;
    for (const value of [
      card.dataset.listingId,
      card.dataset.marketplaceListingId,
    ]) {
      if (value === undefined) continue;
      if (!Renew.id(value) || (id && id !== value)) return null;
      id = value;
    }
    if (id && !rows.has(id)) return null;

    const images = card.querySelectorAll("img");
    let image;
    for (const candidate of images) {
      const source =
        candidate.srcset || candidate.closest("picture")
          ? candidate.currentSrc || candidate.src
          : candidate.src;
      const matches = photoIds.get(photoKey(source));
      if (!matches) continue;
      // A reused cover alone cannot identify a listing. A conflicting ID
      // can also mean that Facebook is in the middle of recycling this row.
      if (id ? !matches.has(id) : matches.size !== 1) return null;
      id ??= matches.values().next().value;
      image ??= candidate;
    }
    if (!id || needsRepair(id)) return null;
    image ??= card.querySelector(":is(" + LINK + ") img") ?? images[0];
    if (
      !image ||
      inAttention(image, attentionRange) ||
      !inListings(image) ||
      cardFor(image) !== card
    )
      return null;
    return { id, image };
  }
  function removeCard(card) {
    const binding = cards.get(card);
    if (!binding) return;
    binding.resize.disconnect();
    boundCard.delete(binding.button);
    if (binding.age) boundCard.delete(binding.age);
    binding.button.remove();
    binding.age?.remove();
    if (binding.positioned && card.style.position === "relative")
      card.style.position = binding.previous;
    cards.delete(card);
  }
  function clearCards() {
    for (const entry of repairs.values()) entry.button.remove();
    repairs.clear();
    attentionByCard.clear();
    unlistedRows.clear();
    attentionRange = null;
    checkNotices = true;
    for (const card of cards.keys()) removeCard(card);
  }
  function attachCard(card) {
    const match = readCard(card);
    if (!match) return removeCard(card);
    const { id, image } = match;
    const listing = selectableRow(id);
    const old = cards.get(card);
    if (
      listing &&
      image &&
      old?.id === id &&
      old.image === image &&
      old.button.parentElement === card &&
      (!old.age || old.age.parentElement === card)
    ) {
      old.position();
      return;
    }
    removeCard(card);
    if (!listing || !image || !card.isConnected) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "mrf-pick-btn";
    for (const type of [
      "pointerdown",
      "pointerup",
      "mousedown",
      "mouseup",
      "keydown",
      "keyup",
    ])
      button.addEventListener(type, (event) => event.stopPropagation());
    button.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!event.isTrusted || running || !marketplaceState.sync_done) return;
      if (!pageActive() || !card.isConnected || !listingArea?.contains(card))
        return;
      if (attentionByCard.has(card)) {
        const live = attentionCards(listingArea, rows, false, true).get(id);
        if (
          live?.card !== card ||
          live.image !== image ||
          live.duplicate !== repairs.has(id)
        ) {
          checkNotices = true;
          scheduleCards();
          return;
        }
      }
      const currentCard = readCard(card);
      if (
        currentCard?.id !== id ||
        currentCard.image !== image ||
        selectableRow(id) !== listing
      ) {
        attachCard(card);
        return;
      }
      setSelectedListings(
        selectedListingIds.includes(id)
          ? selectedListingIds.filter((other) => other !== id)
          : [...selectedListingIds, id],
      );
    };
    const days = getListingAgeDays(listing);
    const age =
      days === null
        ? null
        : node(
            "span",
            "mrf-age" + (days >= staleDaysThreshold ? " stale" : ""),
            days === 0 ? "today" : days + "d",
          );
    const previous = card.style.position,
      positioned = getComputedStyle(card).position === "static";
    if (positioned) card.style.position = "relative";
    card.append(button);
    if (age) card.append(age);
    const position = () => {
      // display:contents wrappers have no box of their own.
      const host = button.offsetParent ?? card;
      const parent = host.getBoundingClientRect();
      const picture = image.getBoundingClientRect();
      const top = picture.top - parent.top - host.clientTop;
      const left = picture.left - parent.left - host.clientLeft;
      button.style.top = top + 8 + "px";
      button.style.left = left + 8 + "px";
      if (age) {
        const narrow = picture.width < 94;
        age.hidden = picture.width < 54 || (narrow && picture.height < 72);
        age.style.top = top + (narrow ? picture.height - 32 : 8) + "px";
        age.style.right = host.clientWidth - left - picture.width + 8 + "px";
      }
    };
    const resize = new ResizeObserver(position);
    resize.observe(image);
    resize.observe(card);
    const binding = {
      button,
      age,
      days,
      id,
      image,
      position,
      previous,
      positioned,
      resize,
    };
    cards.set(card, binding);
    boundCard.set(button, card);
    if (age) boundCard.set(age, card);
    updateCardSelection(binding);
  }
  let observer,
    themeObserver,
    listingArea = null,
    frame = 0;
  const dirty = new Set();
  function queueCards(root) {
    if (!(root instanceof Element) || root.closest(OWN_UI)) return;
    const queue = (element) => {
      const card = cardFor(element);
      if (card && card !== listingArea && listingArea.contains(card))
        dirty.add(card);
    };
    if (root.matches("img," + LINK)) queue(root);
    for (const child of root.querySelectorAll("img," + LINK)) queue(child);
  }
  function flushCards() {
    frame = 0;
    if (running) return;
    if (marketplaceState.sync_done && pageActive()) {
      if (checkNotices) updateRepairs();
      if (!scope || scope.pending || !scope.root.isConnected) {
        scope = listingScope(listingArea);
        for (const card of cards.keys()) dirty.add(card);
        queueCards(scope.root);
      }
      for (const card of dirty) {
        if (listingArea?.contains(card)) attachCard(card);
        else removeCard(card);
      }
    }
    dirty.clear();
  }
  function scheduleCards() {
    if (
      !running &&
      !frame &&
      listingArea &&
      (dirty.size || !scope || checkNotices)
    )
      frame = requestAnimationFrame(flushCards);
  }
  function imageLoaded(event) {
    if (event.target instanceof HTMLImageElement) {
      if (inAttention(event.target, attentionRange)) checkNotices = true;
      queueCards(event.target);
      scheduleCards();
    }
  }
  function stopWatchingCards() {
    observer?.disconnect();
    listingArea?.removeEventListener("load", imageLoaded, true);
    listingArea = null;
    scope = null;
    cancelAnimationFrame(frame);
    frame = 0;
    dirty.clear();
  }
  function watchCards() {
    stopWatchingCards();
    clearCards();
    const area =
      document.querySelector('[role="main"], main') ??
      document.querySelector('[role="feed"],[role="grid"]');
    listingArea = area;
    if (!area) return;
    observer = new MutationObserver((records) => {
      if (!pageActive()) {
        lifecycle();
        return;
      }
      for (const change of records) {
        const target =
          change.target instanceof Element
            ? change.target
            : change.target.parentElement;
        if (!target || target.closest(OWN_UI)) continue;
        // Restore controls removed by Facebook without reacting to our own
        // insertions and teardown.
        for (const removed of change.removedNodes) {
          if (!(removed instanceof Element)) continue;
          const bound = boundCard.get(removed);
          if (bound) dirty.add(bound);
          if (cards.has(removed)) dirty.add(removed);
          for (const button of removed.querySelectorAll(".mrf-pick-btn")) {
            const card = boundCard.get(button);
            if (card) dirty.add(card);
          }
        }
        if (
          change.type === "childList" &&
          [...change.addedNodes, ...change.removedNodes].every(
            (x) =>
              x instanceof Element &&
              x.matches(".mrf-age,.mrf-pick-btn,.renew-repair"),
          )
        )
          continue;
        if (
          !checkNotices &&
          ([...change.addedNodes, ...change.removedNodes].some(
            duplicateNotice,
          ) ||
            (change.type === "characterData" && duplicateNotice(target)) ||
            (attentionRange &&
              (!attentionRange.start.isConnected ||
                (attentionRange.end && !attentionRange.end.isConnected) ||
                inAttention(target, attentionRange) ||
                target.contains(attentionRange.start))) ||
            duplicateNotice(target.closest(CARD)))
        )
          checkNotices = true;
        if (
          scope &&
          (target === scope.start ||
            target === scope.end ||
            (target.matches(LANDMARK) && sectionLabel(target)) ||
            [...change.addedNodes, ...change.removedNodes].some(
              containsLandmark,
            ))
        )
          scope = null;
        let walk = target;
        while (walk && walk !== area && !cards.has(walk))
          walk = walk.parentElement;
        if (cards.has(walk)) dirty.add(walk);
        const row = target.closest(CARD);
        if (row && row !== area) dirty.add(row);
        if (change.type === "attributes") queueCards(target);
        for (const added of change.addedNodes) queueCards(added);
      }
      scheduleCards();
    });
    flushCards();
    area.addEventListener("load", imageLoaded, true);
    observer.observe(area, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "href",
        "src",
        "srcset",
        "role",
        "aria-label",
        "placeholder",
        "data-listing-id",
        "data-marketplace-listing-id",
      ],
    });
  }
  function theme() {
    if (!pageActive()) return;
    const value = facebookUsesDarkTheme() ? "dark" : "light";
    if (document.documentElement.dataset.mrfTheme !== value)
      document.documentElement.dataset.mrfTheme = value;
  }
  async function scan(restore = null) {
    if (pendingScan || running || !pageActive()) return;
    const generation = epoch;
    const token = {};
    pendingScan = token;
    freezeControls(true);
    marketplaceState.sync_done = false;
    panelInitialized = false;
    if (!panelNode?.isConnected) {
      // An extension reload can leave an inactive panel in the old document.
      const previous = document.getElementById(PANEL_ID);
      if (
        previous?.matches(".mrf-panel") &&
        previous.querySelector(".mrf-brand-name")?.textContent === "RE:new"
      )
        previous.remove();
      panelNode = node("div", "mrf-panel");
      panelNode.id = PANEL_ID;
      // Keep the controls on-screen even if the page blocks the stylesheet.
      Object.assign(panelNode.style, {
        position: "fixed",
        left: "20px",
        bottom: "10px",
        zIndex: "2147483647",
        width: "320px",
        maxWidth: "calc(100vw - 30px)",
        backgroundColor: "var(--mrf-surface, Canvas)",
        color: "var(--mrf-text, CanvasText)",
      });
      panelNode.addEventListener(
        "click",
        (e) => {
          if (!e.isTrusted || running) {
            e.preventDefault();
            e.stopImmediatePropagation();
          }
        },
        true,
      );
      document.body.append(panelNode);
    }
    renderControlPanel();
    try {
      const identity = await message({ kind: "identity" });
      if (generation !== epoch || !pageActive()) return;
      if (current?.user !== identity.user || current?.token !== identity.token)
        resetIdentity();
      const session = {
        ...identity,
        epoch,
        abortController: new AbortController(),
        composer: null,
        pending: null,
      };
      current = session;
      const key = checkpointKey(session.user);
      session.pending = (await browser.storage.local.get(key))[key];
      ensure(session);
      networkReady();
      if (
        session.pending ||
        panelInventory?.seller !== session.user ||
        performance.now() >= panelInventory.expires
      )
        panelInventory = null;
      const listings = panelInventory?.listings ?? (await inventory(session));
      if (!panelInventory && !session.pending)
        rememberInventory(session, listings);
      ensure(session);
      clearCards();
      rows = new Map(listings.map((item) => [item.id, item]));
      indexPhotos(listings);
      marketplaceState.active_listings = listings;
      marketplaceState.sync_done = true;
      selectedListingIds = [];
      selection.clear();
      renderControlPanel();
      watchCards();
      if (restore && restore.seller === session.user && !session.pending)
        setSelectedListings(restore.ids);
      else updateControls();
    } catch (error) {
      if (generation !== epoch) return;
      marketplaceState.sync_done = false;
      selectedListingIds = [];
      clearCards();
      updateBadge(0);
      const retry = node("button", "mrf-chip", "Rescan");
      retry.onclick = () => {
        panelInventory = null;
        void scan();
      };
      const feedback = node("div", "mrf-panel-body");
      feedback.id = "mrf-panel-relist";
      feedback.append(
        node("p", "renew-feedback", "Scan incomplete. " + userSafe(error)),
        retry,
      );
      if (current?.pending?.backup && current.epoch === generation)
        feedback.append(backupControls(current, false));
      mountPanel(feedback);
    } finally {
      if (pendingScan === token) {
        pendingScan = null;
        const refresh = panelNode?.querySelector(".mrf-refresh");
        if (refresh) {
          refresh.disabled = false;
          refresh.removeAttribute("aria-busy");
          refresh.title = "Refresh listings";
        }
      }
    }
  }
  let routeTimer = 0;
  function lifecycle() {
    if (!pageActive()) {
      clearInterval(routeTimer);
      routeTimer = 0;
      if (panelNode || current || pendingScan || styleNode) {
        epoch++;
        pendingScan = null;
        currentDialog?.close();
        stopWatchingCards();
        themeObserver?.disconnect();
        resetIdentity();
        panelNode?.remove();
        panelNode = null;
        styleNode?.remove();
        styleNode = null;
        delete document.documentElement.dataset.mrfTheme;
      }
      return;
    }
    if (!document.body) return;
    // pushState does not fire popstate. Check only while Selling is open,
    // without observing Facebook's whole DOM or running on every mutation.
    if (!routeTimer) routeTimer = window.setInterval(lifecycle, 500);
    if (!styleNode?.isConnected) {
      themeObserver?.disconnect();
      styleNode = document.createElement("link");
      styleNode.rel = "stylesheet";
      const sheet = styleNode;
      const cssUrl = browser.runtime.getURL("assets/overlay.css");
      sheet.addEventListener(
        "error",
        () => {
          if (sheet === styleNode && pageActive()) sheet.href = cssUrl;
        },
        { once: true },
      );
      sheet.href = cssUrl + "?rev=selling-panel-11";
      (document.head || document.documentElement).append(styleNode);
      theme();
      themeObserver = new MutationObserver(theme);
      for (const target of [document.documentElement, document.body])
        themeObserver.observe(target, {
          attributes: true,
          attributeFilter: ["class", "style"],
        });
    }
    if (panelNode && !panelNode.isConnected) document.body.append(panelNode);
    if (!panelNode && !running) void scan();
    else if (
      !running &&
      !listingArea?.isConnected &&
      marketplaceState.sync_done
    )
      watchCards();
  }
  function getBackgroundLuminance(color) {
    const values = String(color)
      .match(/[\d.]+/g)
      ?.map(Number);

    if (
      !values ||
      values.length < 3 ||
      (values.length > 3 && values[3] === 0)
    ) {
      return null;
    }

    const [red, green, blue] = values;

    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  }

  function facebookUsesDarkTheme() {
    const root = document.documentElement;

    const body = document.body;

    if (
      root?.classList.contains("__fb-dark-mode") ||
      body?.classList.contains("__fb-dark-mode")
    ) {
      return true;
    }

    if (
      root?.classList.contains("__fb-light-mode") ||
      body?.classList.contains("__fb-light-mode")
    ) {
      return false;
    }

    const candidates = [document.querySelector('[role="main"]'), body, root];

    for (const candidate of candidates) {
      if (!candidate) continue;

      const luminance = getBackgroundLuminance(
        getComputedStyle(candidate).backgroundColor,
      );

      if (luminance !== null) return luminance < 128;
    }

    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  }

  function getListingAgeDays(listing, now = Date.now() / 1000) {
    const seconds = Renew.createdAt(listing);
    return seconds ? Math.max(0, Math.floor((now - seconds) / 86400)) : null;
  }

  function getStaleListingIds(threshold) {
    const items = bulkListings();
    const { start, end } = Renew.staleRange(items, threshold);
    const ids = [];
    for (let i = end - 1; i >= start; i--) ids.push(items[i].id);
    return ids;
  }

  function normalizeStaleDays(value) {
    const parsed = Number.parseInt(String(value), 10);

    if (!Number.isFinite(parsed)) return staleDaysThreshold;

    return Math.max(1, Math.min(365, parsed));
  }

  const EXTENSION_VERSION = browser.runtime.getManifest().version;

  const collapsedKey = "renew.toolboxCollapsed";
  let preferenceChanged = false;
  function mountPanel(body) {
    body.hidden = collapsed;
    const header = panelNode.querySelector(".mrf-panel-head");
    if (header) {
      header.disabled = false;
      panelNode.querySelector("#mrf-panel-relist").replaceWith(body);
    } else panelNode.replaceChildren(createPanelHeader(), body);
    const refresh = panelNode.querySelector(".mrf-refresh");
    if (pendingScan) {
      refresh.disabled = true;
      refresh.setAttribute("aria-busy", "true");
      refresh.title = "Refreshing listings…";
    }
  }
  function createPanelHeader() {
    const banner = node("div", "mrf-banner");
    const header = document.createElement("button");
    header.type = "button";
    header.setAttribute("aria-controls", "mrf-panel-relist");
    header.setAttribute("aria-expanded", String(!collapsed));
    function setCollapsed(value) {
      collapsed = value;
      banner.nextElementSibling.toggleAttribute("hidden", value);
      header.setAttribute("aria-expanded", String(!value));
    }
    // Never let a delayed preference read undo a click while loading.
    if (!preferenceChanged) {
      void browser.storage.local
        .get(collapsedKey)
        .then((values) => {
          if (header.isConnected && !preferenceChanged)
            setCollapsed(values[collapsedKey] === true);
        })
        .catch(() =>
          console.warn("RE:new could not read the toolbox preference."),
        );
    }
    header.onclick = (event) => {
      if (!event.isTrusted || running) return;
      event.stopPropagation();
      preferenceChanged = true;
      setCollapsed(!collapsed);
      void browser.storage.local
        .set({ [collapsedKey]: collapsed })
        .catch(() =>
          console.warn("RE:new could not save the toolbox preference."),
        );
    };

    header.className = "mrf-panel-head";

    const brandWrap = document.createElement("span");

    brandWrap.className = "mrf-brand-wrap";

    const brandMark = document.createElement("span");

    brandMark.className = "mrf-brand-mark";

    const glyph = document.createElement("img");

    glyph.className = "mrf-brand-glyph";

    glyph.src = browser.runtime.getURL("assets/brand-glyph.png");

    glyph.width = 20;
    glyph.height = 20;
    glyph.alt = "";

    brandMark.appendChild(glyph);

    const brandName = document.createElement("span");

    brandName.className = "mrf-brand-name";

    brandName.textContent = "RE:new";

    const version = document.createElement("span");

    version.className = "mrf-version";

    version.title = "Extension Version";

    version.textContent = `v${EXTENSION_VERSION}`;

    brandWrap.append(brandMark, brandName);

    header.append(brandWrap, version);

    const refresh = document.createElement("button");
    refresh.type = "button";
    refresh.className = "mrf-refresh";
    refresh.title = "Refresh listings";
    refresh.setAttribute("aria-label", refresh.title);
    const icon = document.createElementNS(svgNamespace, "svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("width", "18");
    icon.setAttribute("height", "18");
    icon.setAttribute("aria-hidden", "true");
    const arrow = document.createElementNS(svgNamespace, "path");
    arrow.setAttribute("d", "M20 10a8.2 8.2 0 1 0 -1 6 M20 4v6h-6");
    arrow.setAttribute("stroke", "currentColor");
    arrow.setAttribute("stroke-width", "2.3");
    arrow.setAttribute("stroke-linecap", "round");
    arrow.setAttribute("stroke-linejoin", "round");
    arrow.setAttribute("fill", "none");
    icon.append(arrow);
    refresh.append(icon);
    refresh.onclick = (event) => {
      event.stopPropagation();
      if (!event.isTrusted || pendingScan || running || !pageActive()) return;
      panelInventory = null;
      void scan(
        current ? { seller: current.user, ids: [...selectedListingIds] } : null,
      );
    };
    banner.append(header, refresh);
    return banner;
  }

  function updateSelectionBar() {
    const bar = panelNode?.querySelector("#mrf-selbar");

    if (!bar) return;

    const count = selectedListingIds.length;

    bar.style.display = count > 0 ? "flex" : "none";

    const label = panelNode?.querySelector("#mrf-sel-count");

    if (label) {
      label.textContent = String(count);
    }
  }

  function renderControlPanel() {
    const panel = panelNode;

    if (!panel) return;

    const totalListings = marketplaceState.active_listings.length;

    const resetPanel = (body) => {
      panel.className = "mrf-panel";

      mountPanel(body);
      if (marketplaceState.sync_done && current?.pending?.backup) {
        body.append(backupControls(current, true));
      }
    };

    const createPanelBody = () => {
      const body = document.createElement("div");

      body.className = "mrf-panel-body";

      body.id = "mrf-panel-relist";

      return body;
    };

    if (!marketplaceState.sync_done) {
      panelInitialized = false;

      const body = createPanelBody();

      const loading = document.createElement("span");

      loading.className = "mrf-pick-loading";

      loading.textContent = "Loading your listings…";

      body.appendChild(loading);

      resetPanel(body);

      return;
    }

    if (totalListings === 0 && !unlistedRows.size) {
      panelInitialized = false;

      const body = createPanelBody();

      const empty = document.createElement("span");

      empty.className = "mrf-pick-loading";

      empty.textContent =
        "No active listings found. Create a listing on Marketplace and come back — RE:new will be ready.";

      body.appendChild(empty);

      resetPanel(body);

      return;
    }

    if (!panelInitialized) {
      panelInitialized = true;

      const body = createPanelBody();

      const selectionBar = document.createElement("div");

      selectionBar.className = "mrf-selbar";

      selectionBar.id = "mrf-selbar";

      selectionBar.style.display = "none";

      const selectionSummary = document.createElement("span");

      const selectionCount = document.createElement("b");

      selectionCount.id = "mrf-sel-count";

      selectionCount.textContent = "0";

      selectionSummary.append(
        selectionCount,
        document.createTextNode(" selected"),
      );

      selectionBar.appendChild(selectionSummary);

      const selectionSection = document.createElement("div");

      selectionSection.className = "mrf-section";

      const selectionTitle = document.createElement("div");

      selectionTitle.className = "mrf-section-title";

      selectionTitle.textContent = "Selection";

      const selectionActions = document.createElement("div");

      selectionActions.className = "mrf-selection-actions";

      const selectAll = document.createElement("button");

      selectAll.className = "mrf-chip";

      selectAll.id = "mrf-select-all";

      selectAll.type = "button";

      selectAll.textContent = "Select All";

      const deselectAll = document.createElement("button");

      deselectAll.className = "mrf-chip mrf-chip-secondary";

      deselectAll.id = "mrf-deselect-all";

      deselectAll.type = "button";

      deselectAll.textContent = "Deselect All";

      selectionActions.append(selectAll, deselectAll);

      selectionSection.append(selectionTitle, selectionActions);

      const hasListingAge = marketplaceState.active_listings.some(
        (listing) => getListingAgeDays(listing) !== null,
      );

      if (hasListingAge) {
        const stalePicker = document.createElement("div");

        stalePicker.className = "mrf-stale-picker";

        stalePicker.id = "mrf-stale-picker";

        const staleTitle = document.createElement("div");

        staleTitle.className = "mrf-stale-title";

        staleTitle.textContent = "SELECT LISTINGS OLDER THAN";

        const staleGrid = document.createElement("div");

        staleGrid.className = "mrf-stale-grid";

        const stepper = document.createElement("div");

        stepper.className = "mrf-stepper";

        stepper.setAttribute("aria-label", "Listing age threshold in days");

        const staleDec = document.createElement("button");

        staleDec.className = "mrf-step";

        staleDec.id = "mrf-stale-dec";

        staleDec.type = "button";

        staleDec.setAttribute("aria-label", "Decrease listing age threshold");

        staleDec.textContent = "−";

        const staleDaysValue = document.createElement("span");

        staleDaysValue.className = "mrf-pick-n mrf-pick-days";

        staleDaysValue.id = "mrf-stale-days";

        staleDaysValue.title = "Days";

        staleDaysValue.setAttribute(
          "aria-label",
          "Listing age threshold in days",
        );

        staleDaysValue.textContent = String(staleDaysThreshold);

        const staleInc = document.createElement("button");

        staleInc.className = "mrf-step";

        staleInc.id = "mrf-stale-inc";

        staleInc.type = "button";

        staleInc.setAttribute("aria-label", "Increase listing age threshold");

        staleInc.textContent = "+";

        stepper.append(staleDec, staleDaysValue, staleInc);

        const staleButton = document.createElement("button");

        staleButton.className = "mrf-chip mrf-stale-select";

        staleButton.id = "mrf-stale-btn";

        staleButton.type = "button";

        staleButton.append(document.createTextNode("Select "));

        const staleCount = document.createElement("span");

        staleCount.className = "mrf-count-badge";

        staleCount.id = "mrf-stale-count";

        staleButton.appendChild(staleCount);

        staleGrid.append(stepper, staleButton);

        stalePicker.append(staleTitle, staleGrid);

        selectionSection.appendChild(stalePicker);
      }

      const primarySection = document.createElement("div");

      primarySection.className = "mrf-section mrf-primary-action-section";

      const relistButton = document.createElement("button");

      relistButton.id = RELIST_BUTTON_ID;

      relistButton.type = "button";

      relistButton.disabled = true;

      const buttonContent = document.createElement("span");

      buttonContent.className = "mrf-btn-content";

      const icon = document.createElementNS(svgNamespace, "svg");

      icon.setAttribute("width", "20");

      icon.setAttribute("height", "20");

      icon.setAttribute("viewBox", "0 0 24 24");

      icon.setAttribute("fill", "none");

      const path = document.createElementNS(svgNamespace, "path");

      path.setAttribute(
        "d",
        "M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16m0 5v-5h-5",
      );

      path.setAttribute("stroke", "currentColor");

      path.setAttribute("stroke-width", "2.2");

      path.setAttribute("stroke-linecap", "round");

      path.setAttribute("stroke-linejoin", "round");

      icon.appendChild(path);

      const relistLabel = document.createElement("span");

      relistLabel.id = "mrf-relist-label";

      relistLabel.textContent = `Relist Selected (${selectedListingIds.length})`;

      buttonContent.append(icon, relistLabel);

      relistButton.appendChild(buttonContent);

      primarySection.appendChild(relistButton);

      body.append(selectionBar, selectionSection, primarySection);

      resetPanel(body);

      relistButton.onclick = handleRelistSelected;

      selectAll.onclick = () => {
        setSelectedListings(bulkListings().map((listing) => listing.id));
      };

      deselectAll.onclick = () => setSelectedListings([]);

      const staleButton = panelNode?.querySelector("#mrf-stale-btn");

      if (staleButton) {
        staleButton.onclick = () =>
          setSelectedListings(getStaleListingIds(staleDaysThreshold));
      }

      const staleDec = panelNode?.querySelector("#mrf-stale-dec");

      if (staleDec) {
        staleDec.onclick = () => adjustStaleDays(-1);
      }

      const staleInc = panelNode?.querySelector("#mrf-stale-inc");

      if (staleInc) {
        staleInc.onclick = () => adjustStaleDays(1);
      }
    }

    updateStaleControls();
    updateSelectionBar();
  }

  globalThis[controllerKey] = lifecycle;
  window.addEventListener("popstate", lifecycle);
  window.addEventListener("pagehide", () => {
    panelInventory = null;
    suspended = true;
    lifecycle();
  });
  window.addEventListener("pageshow", () => {
    suspended = false;
    lifecycle();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) lifecycle();
  });
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", lifecycle, { once: true });
  else lifecycle();
})();
