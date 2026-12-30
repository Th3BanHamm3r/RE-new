/* exported Renew */
// Pure checks shared by the extension and its offline regression tests.
var Renew = (() => {
  "use strict";
  const sellingPaths = [
    "/marketplace/you/selling",
    "/marketplace/seller/listings",
  ];
  const hosts = ["www.facebook.com", "web.facebook.com"];
  const operations = Object.freeze({
    create: "useCometMarketplaceListingCreateMutation",
    remove: "useCometMarketplaceForSaleItemDeleteMutation",
    composer: "CometMarketplaceComposerRootComponentQuery",
    photos: "MarketplacePDPC2CMediaViewerWithImagesQuery",
  });
  const id = (value) =>
    typeof value === "string" && /^[1-9]\d{0,29}$/.test(value);
  const doc = (value) => id(value) && value.length >= 8;
  const exactId = (value) =>
    Number.isSafeInteger(value) && value > 0 ? String(value) : value;

  // Inline edit pages expose either the scalar operation ID or a Relay
  // descriptor. Never search arbitrary response objects for an ID.
  function inlineDoc(entry) {
    if (!entry || typeof entry !== "object")
      return doc(exactId(entry)) ? exactId(entry) : undefined;
    const ids = new Set();
    for (const value of [entry, entry.params]) {
      for (const raw of [value?.id, value?.doc_id, value?.docId]) {
        if (raw == null) continue;
        const candidate = exactId(raw);
        if (doc(candidate)) ids.add(candidate);
        else if (typeof raw === "number") return undefined;
      }
    }
    return ids.size === 1 ? ids.values().next().value : undefined;
  }

  // Only messages produced by extension checks can enter a copied report.
  class ValidationError extends Error {
    constructor(message, code) {
      super(message);
      this.code = code;
    }
  }
  function check(condition, message, code = "VALIDATION") {
    if (!condition) throw new ValidationError(message, code);
  }
  function secure(raw) {
    const url = new URL(raw);
    check(
      url.protocol === "https:" && !url.port && !url.username && !url.password,
      "Invalid secure URL.",
    );
    return url;
  }
  function selling(raw) {
    try {
      const url = secure(raw);
      return (
        hosts.includes(url.hostname) &&
        sellingPaths.includes(url.pathname.replace(/\/+$/, ""))
      );
    } catch {
      return false;
    }
  }
  function media(raw) {
    const url = secure(raw);
    check(url.hostname.endsWith(".fbcdn.net"), "Unrecognized media host.");
    return url.href;
  }
  function videoEndpoint(raw, stage = "") {
    const url = secure(raw);
    // The general web hosts also serve unrelated endpoints. Accept only
    // the exact upload route for this step on those two hosts.
    const webRoute =
      hosts.includes(url.hostname) &&
      (stage === "start" || stage === "receive") &&
      url.pathname.replace(/\/$/, "") ===
        "/ajax/video/upload/requests/" + stage;
    check(
      /^(?:vupload|vupload-edge|upload)\.facebook\.com$/.test(url.hostname) ||
        webRoute,
      "Unrecognized video upload host.",
    );
    return url;
  }
  // A partial detail response can omit status. It cannot contradict the
  // other response, and at least one source must positively verify activity.
  const inactiveFlags = [
    "is_pending",
    "is_sold",
    "is_draft",
    "is_deleted",
    "is_expired",
    "is_hidden",
    "is_archived",
    "is_out_of_stock",
    "is_in_review",
  ];
  function compatibleStatus(item) {
    return (
      id(exactId(item?.id)) &&
      (item.status == null ||
        (typeof item.status === "string" &&
          item.status.toUpperCase() === "ACTIVE")) &&
      (item.is_active == null || item.is_active === true) &&
      inactiveFlags.every((key) => item[key] == null || item[key] === false)
    );
  }
  function confirmedActive(item) {
    return (
      item.is_active === true ||
      item.status != null ||
      (item.is_sold === false &&
        item.is_pending === false &&
        item.is_draft === false)
    );
  }
  function active(item) {
    return compatibleStatus(item) && confirmedActive(item);
  }
  function identity(item, expected, actor) {
    check(
      id(expected) && id(actor) && exactId(item?.id) === expected,
      "Listing identity or active status changed.",
    );
    const owned = checkSeller(item, actor);
    check(
      compatibleStatus(item),
      "Listing identity or active status changed.",
      item.is_pending === true ||
        item.is_in_review === true ||
        ["PENDING", "IN_REVIEW"].includes(item.status)
        ? "LISTING_PENDING"
        : "VALIDATION",
    );
    return owned;
  }
  // A conflicting ID always stops processing. The return value distinguishes
  // an omitted ID from positive ownership evidence.
  function checkSeller(item, actor) {
    const sellers = [
      item.marketplace_listing_seller?.id,
      item.seller?.id,
      item.seller_id,
      item.owner?.id,
    ].filter((v) => v != null);
    check(
      sellers.every((v) => exactId(v) === actor),
      "Listing owner changed.",
    );
    return sellers.length > 0;
  }
  // Preserve exact major units and up to two significant decimal places.
  // Bound the number of hundredths without multiplying a floating value.
  function decimalPrice(whole, fraction = "") {
    const major = whole.replace(/^0+(?=\d)/, "");
    const minor = fraction.replace(/0+$/, "");
    check(
      minor.length <= 2,
      "Price precision cannot be reproduced without rounding.",
      "PRICE_FRACTION",
    );
    const hundredths = (major + minor.padEnd(2, "0")).replace(/^0+(?=\d)/, "");
    check(
      hundredths.length <= 16 &&
        BigInt(hundredths) <= BigInt(Number.MAX_SAFE_INTEGER),
      "Price exceeds the supported exact range.",
      "PRICE_RANGE",
    );
    return minor ? major + "." + minor.padEnd(2, "0") : major;
  }
  // Never round, parse a prefix, or infer a scale from magnitude. A formatted
  // price is useful only with corroboration.
  function listingPrice(
    itemPrice,
    editPrice,
    additional = [],
    secondLabel = "Editor",
  ) {
    check(
      Array.isArray(additional) && additional.length <= 32,
      "Too many different item prices to verify.",
      "PRICE_FRAGMENTS",
    );
    const sources = [
      ["Item", itemPrice],
      [secondLabel, editPrice],
      ...additional.map((entry) => ["Item fragment", entry]),
    ];
    let price,
      currency,
      machine = false;
    const evidence = new Set();
    function agree(value, source, structured) {
      check(
        price == null || price === value,
        source + " price conflicts with another listing record.",
        "PRICE_CONFLICT",
      );
      price = value;
      machine ||= structured;
      evidence.add(source === "Item fragment" ? "Item" : source);
    }
    for (const [source, record] of sources) {
      if (record == null) continue;
      check(
        !Array.isArray(record),
        source + " price has an invalid structure.",
        "PRICE_FORMAT",
      );
      for (const code of [record.currency, record.currency_code]) {
        if (code == null) continue;
        check(
          typeof code === "string" && /^[A-Za-z]{3}$/.test(code.trim()),
          source + " currency is invalid.",
          "PRICE_CURRENCY_INVALID",
        );
        const iso = code.trim().toUpperCase();
        check(
          !currency || currency === iso,
          "Listing currencies disagree.",
          "PRICE_CURRENCY_CONFLICT",
        );
        currency = iso;
      }
    }
    check(
      currency,
      "The listing currency is missing.",
      "PRICE_CURRENCY_MISSING",
    );
    for (const [source, record] of sources) {
      if (record == null) continue;
      const raw = typeof record === "object" ? record.amount : record;
      const hundredths = record.amount_in_hundredths;
      if (hundredths != null) {
        check(
          (typeof hundredths === "string" ||
            Number.isSafeInteger(hundredths)) &&
            /^\d+$/.test(String(hundredths)),
          source + " price has invalid hundredths.",
          "PRICE_FORMAT",
        );
        const digits = String(hundredths).padStart(3, "0");
        agree(
          decimalPrice(digits.slice(0, -2), digits.slice(-2)),
          source,
          true,
        );
      }
      const values = [
        [raw, false],
        [record.formatted_amount, true],
      ];
      for (const [value, display] of values) {
        if (value == null || (typeof value === "string" && !value.trim()))
          continue;
        check(
          typeof value === "string" ||
            (typeof value === "number" &&
              value >= 0 &&
              Number.isFinite(value) &&
              (Number.isSafeInteger(value) || value < 2 ** 45)),
          source + " price is not a safe amount.",
          "PRICE_FORMAT",
        );
        const text = String(value).trim();
        if (/^free$/i.test(text)) {
          agree("0", source, false);
          continue;
        }
        const plain = /^(\d+)(?:\.(\d+))?$/.exec(text);
        // A dollar sign alone never establishes currency. Only parse the
        // unambiguous USD form when a record explicitly identifies USD.
        const usd =
          currency === "USD" &&
          /^(?:(?:US)?\$|USD\s+)?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:\s+USD)?$/i.exec(
            text,
          );
        const match = plain || usd;
        // Localized display labels are not authoritative when an exact
        // machine amount exists on that record.
        if (
          !match &&
          display &&
          currency !== "USD" &&
          (raw != null || hundredths != null)
        )
          continue;
        check(
          match,
          source + " price uses an unsupported format.",
          "PRICE_FORMAT",
        );
        agree(
          decimalPrice(match[1].replaceAll(",", ""), match[2]),
          source,
          !display && !!plain,
        );
      }
    }
    check(
      price != null,
      "No usable price was returned by the item or editor.",
      "PRICE_MISSING",
    );
    check(
      machine || evidence.size >= 2,
      "Only one formatted price was available. The amount could not be verified.",
      "PRICE_UNCONFIRMED",
    );
    return { price, currency };
  }
  function sameOrder(a, b) {
    return (
      a.length === b.length && a.every((entry, index) => entry === b[index])
    );
  }
  function mediaIds(first, second, minimum, maximum) {
    const items = first ?? second;
    check(items != null, "Media details were missing.", "MEDIA_MISSING");
    check(
      Array.isArray(items) &&
        items.length >= minimum &&
        items.length <= maximum,
      "Media is missing or unsupported.",
    );
    const ids = Array.from(items, (item) => exactId(item?.id));
    check(
      ids.every(id) && new Set(ids).size === ids.length,
      "Media IDs are missing or duplicated.",
    );
    if (first != null && second != null) {
      check(Array.isArray(second), "Invalid displayed media.");
      const displayed = Array.from(second, (item) => exactId(item?.id));
      check(
        displayed.every(id) && new Set(displayed).size === displayed.length,
        "Displayed media IDs are missing or duplicated.",
      );
      let index = 0;
      for (const value of ids) if (displayed[index] === value) index++;
      // The editor contains the complete ordered photo list. The item page
      // can expose only an initial portion, but cannot contradict its order.
      check(
        index === displayed.length &&
          (maximum === 50 ||
            displayed.length === 0 ||
            displayed.length === ids.length),
        "Media count or order differs.",
        "MEDIA_CONFLICT",
      );
    }
    return ids;
  }
  function emptyList(values) {
    return values == null || (Array.isArray(values) && values.length === 0);
  }
  function noVariants(value) {
    return (
      emptyList(value) ||
      (value != null &&
        (value.nodes != null || value.edges != null) &&
        emptyList(value.nodes) &&
        emptyList(value.edges))
    );
  }
  function checkSharing(item) {
    check(
      !item.is_crossposted &&
        !item.has_crossposts &&
        emptyList(item.xpost_target_ids) &&
        emptyList(item.crosspost_target_ids),
      "Cross-posted listings require manual review.",
    );
  }
  function verifyInventoryRow(row, value) {
    checkSharing(row);
    if (row.listing_price != null)
      listingPrice(
        { amount: value.item_price.price, currency: value.item_price.currency },
        row.listing_price,
        [],
        "Inventory",
      );
    // A fresh inventory response may reveal an audience conflict absent from
    // both detail records. It never supplies a missing detail-page audience.
    audience(row, value, [], true);
    if (value.delivery_types != null) {
      const terms = deliveryTerms(value, row);
      const confirmed = deliveryTerms(value, {});
      check(
        similar(
          { ...terms, delivery_types: [...terms.delivery_types].sort() },
          {
            ...confirmed,
            delivery_types: [...confirmed.delivery_types].sort(),
          },
        ),
        "Shipping terms differ in inventory.",
        "SHIPPING_INVENTORY_CONFLICT",
      );
    }
  }
  // Compare the text Facebook displays, but submit the editor's original
  // string. In particular, keep the seller's paragraph breaks and punctuation.
  function listingText(raw, field) {
    if (raw == null) return undefined;
    const text = typeof raw === "string" ? raw : raw.text;
    check(typeof text === "string", "Invalid listing " + field + ".");
    return text.trim() || field === "description" ? text : undefined;
  }
  function textKey(text) {
    return text
      .normalize("NFC")
      .replace(/\r\n?/g, "\n")
      .replace(/[\u00a0\u202f]/g, " ")
      .trim();
  }
  function sameTitle(first, second) {
    return (
      textKey(first).replace(/\s+/g, " ") ===
      textKey(second).replace(/\s+/g, " ")
    );
  }
  function matchesDisplayText(display, full, field) {
    const key = (value) =>
      field === "title" ? textKey(value).replace(/\s+/g, " ") : textKey(value);
    const first = key(display),
      second = key(full);
    if (first === second) return true;
    // A visible ellipsis is evidence of a clipped preview, not permission to
    // ignore an arbitrary difference or to create from the truncated value.
    const prefix = first.replace(/(?:…|\.\.\.)$/, "").trimEnd();
    return (
      prefix !== first &&
      prefix.length >= 8 &&
      second.length > prefix.length &&
      second.startsWith(prefix)
    );
  }
  function detailText(display, editor, field) {
    const first = listingText(display, field);
    const second = listingText(editor, field);
    if (
      first != null &&
      second != null &&
      (first.trim() || field === "title")
    ) {
      check(
        matchesDisplayText(first, second, field),
        "The item and editor disagree on the " + field + ".",
      );
    }
    const text = second ?? first;
    if (field === "description") {
      check(
        typeof text === "string",
        "Listing description was missing.",
        "LISTING_DESCRIPTION_MISSING",
      );
      return text;
    }
    check(
      typeof text === "string" && text.trim(),
      "Listing " + field + " was missing.",
      "LISTING_TITLE_MISSING",
    );
    return text;
  }

  function identifier(value, field) {
    if (value == null) return undefined;
    if (Number.isSafeInteger(value) && value >= 0) return String(value);
    check(typeof value === "string", "Invalid listing " + field + ".");
    return value.trim() ? value : undefined;
  }
  function matchingId(first, second, field) {
    const display = identifier(first, field);
    const editor = identifier(second, field);
    check(
      !display || !editor || display === editor,
      "The item and editor disagree on the " + field + ".",
    );
    return editor ?? display;
  }
  function listingCategory(target, edit) {
    const display = identifier(
      target.marketplace_listing_category_id,
      "category",
    );
    const legacy = identifier(edit.marketplace_listing_category_id, "category");
    const editor = identifier(
      edit.marketplace_listing_virtual_taxonomy_category?.id,
      "taxonomy category",
    );
    const virtual = matchingId(
      target.marketplace_listing_virtual_taxonomy_category?.id,
      editor,
      "taxonomy category",
    );
    // The historical create path selected the editor virtual category first.
    // A legacy ID is a different projection, not a contradiction of a
    // verified virtual category.
    check(
      editor || !display || !legacy || display === legacy,
      "The item and editor disagree on the category.",
    );
    const category = editor ?? legacy ?? display ?? virtual;
    check(
      category,
      "Listing category was missing.",
      "LISTING_CATEGORY_MISSING",
    );
    return category;
  }
  // Facebook returns delivery modes in both details and the edit composer.
  // The former runtime preserved their values and inferred shipping from the
  // SHIPPING_ family. Canonicalize the set for a stable pre/post comparison.
  function deliveryMode(value) {
    if (typeof value !== "string") return null;
    const mode = value.trim().toUpperCase();
    return mode.length <= 64 && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/.test(mode)
      ? mode
      : null;
  }
  function knownDeliveryMode(mode) {
    return (
      mode === "IN_PERSON" ||
      mode === "LOCAL_DELIVERY" ||
      mode === "DOOR_PICKUP" ||
      mode === "PUBLIC_MEETUP" ||
      /^SHIPPING(?:_|$)/.test(mode)
    );
  }
  function deliveryTerms(target, edit, additional = []) {
    check(
      Array.isArray(additional) && additional.length <= 32,
      "Too many item delivery records.",
      "DELIVERY_FRAGMENTS",
    );
    let modes,
      offered,
      profileEnabled,
      emptyModes = false,
      emptyEditorModes = false;
    const terms = structuredShippingDefaults();
    const recorded = new Map();
    const scalarFields = Object.keys(terms).filter(
      (field) =>
        ![
          "delivery_types",
          "shipping_offered",
          "shipping_options_data",
          "commerce_shipping_carriers",
        ].includes(field),
    );
    const shippingCheck = (condition, label, field, code) =>
      check(
        condition,
        label + " " + field + " cannot be safely reproduced.",
        code,
      );
    function readFlag(value, label, field) {
      if (value == null) return;
      shippingCheck(
        typeof value === "boolean",
        label,
        field,
        "SHIPPING_FLAG_FORMAT",
      );
      check(
        offered === undefined || offered === value,
        "Shipping availability differs between listing records.",
        "SHIPPING_FLAG_CONFLICT",
      );
      offered = value;
    }
    function keep(field, value) {
      check(
        !recorded.has(field) || similar(recorded.get(field), value),
        "Shipping terms differ for " + field + ".",
        "SHIPPING_FIELD_CONFLICT",
      );
      recorded.set(field, value);
      terms[field] = value;
    }
    for (const [label, item] of [
      ["Item", target],
      ["Editor", edit],
      ...additional.map((fragment) => ["Item fragment", fragment]),
    ]) {
      if (item.delivery_types != null) {
        shippingCheck(
          Array.isArray(item.delivery_types) &&
            item.delivery_types.length <= 12,
          label,
          "delivery_types",
          "DELIVERY_FORMAT",
        );
        const list = item.delivery_types.map(deliveryMode);
        shippingCheck(
          list.every(Boolean),
          label,
          "delivery_types",
          "DELIVERY_MODE_UNSUPPORTED",
        );
        const current = [...new Set(list)];
        if (current.length) {
          check(
            !modes || sameOrder([...modes].sort(), [...current].sort()),
            "Item and editor delivery modes differ.",
            "DELIVERY_CONFLICT",
          );
          if (!modes || label === "Editor") modes = current;
        } else {
          emptyModes = true;
          if (label === "Editor") emptyEditorModes = true;
        }
      }
      readFlag(item.shipping_offered, label, "shipping_offered");
      readFlag(item.is_shipping_offered, label, "is_shipping_offered");
      const profile = item.shipping_profile;
      if (profile != null) {
        shippingCheck(
          typeof profile === "object" && !Array.isArray(profile),
          label,
          "shipping_profile",
          "SHIPPING_PROFILE",
        );
        if (profile.is_enabled != null) {
          shippingCheck(
            typeof profile.is_enabled === "boolean",
            label,
            "shipping_profile.is_enabled",
            "SHIPPING_FLAG_FORMAT",
          );
          check(
            profileEnabled === undefined ||
              profileEnabled === profile.is_enabled,
            "Shipping profile availability differs.",
            "SHIPPING_PROFILE_CONFLICT",
          );
          profileEnabled = profile.is_enabled;
        }
        const fixed = profile.fixed_cost_shipping_options;
        // Output-only profile objects can contain rate IDs and server-managed
        // terms. No proven mapping into the create mutation is available.
        shippingCheck(
          fixed == null ||
            (typeof fixed === "object" &&
              !Array.isArray(fixed) &&
              emptyList(fixed.nodes) &&
              emptyList(fixed.edges) &&
              (fixed.nodes != null ||
                fixed.edges != null ||
                Object.keys(fixed).length === 0)),
          label,
          "shipping_profile.fixed_cost_shipping_options",
          "SHIPPING_PROFILE_OPTIONS",
        );
      }
      shippingCheck(
        emptyList(item.shipping_options_data),
        label,
        "shipping_options_data",
        "SHIPPING_OPTIONS",
      );
      for (const field of scalarFields) {
        const raw = item[field];
        if (raw == null || raw === "null") continue;
        // Only submit fields from the historical create schema. Scalar
        // amounts use exact decimal strings, never rounding or float math.
        const money = /(?:^shipping_price$|_price$|_cost$)/.test(field);
        let scalar = raw;
        if (money) {
          const validNumber =
            typeof raw === "number" && Number.isFinite(raw) && raw >= 0;
          shippingCheck(
            typeof raw === "string" || validNumber,
            label,
            field,
            "SHIPPING_FIELD_FORMAT",
          );
          const match = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(String(raw));
          shippingCheck(match, label, field, "SHIPPING_FIELD_FORMAT");
          const major = match[1].replace(/^0+(?=\d)/, "");
          const fraction = (match[2] ?? "").replace(/0+$/, "");
          scalar = major + (fraction ? "." + fraction : "");
        } else {
          shippingCheck(
            (typeof raw === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(raw)) ||
              (typeof raw === "number" &&
                Number.isSafeInteger(raw) &&
                raw >= 0),
            label,
            field,
            "SHIPPING_FIELD_FORMAT",
          );
        }
        keep(field, scalar);
      }
      if (item.commerce_shipping_carriers != null) {
        const carriers = item.commerce_shipping_carriers;
        shippingCheck(
          Array.isArray(carriers) &&
            carriers.length <= 12 &&
            carriers.every(
              (value) =>
                typeof value === "string" &&
                /^[A-Za-z0-9_-]{1,80}$/.test(value),
            ),
          label,
          "commerce_shipping_carriers",
          "SHIPPING_FIELD_FORMAT",
        );
        keep("commerce_shipping_carriers", [...new Set(carriers)].sort());
      }
    }
    // Empty delivery arrays can be omitted by a display response if the
    // editor supplies a mode AND no shipping is enabled.
    check(
      !emptyModes ||
        ((offered === false ||
          (!emptyEditorModes &&
            offered == null &&
            modes?.every(knownDeliveryMode))) &&
          (!modes || modes.every((mode) => !mode.startsWith("SHIPPING")))),
      "Cannot verify the delivery terms from an empty delivery list.",
      "DELIVERY_MISSING",
    );
    check(
      modes || offered === false,
      "Cannot verify the delivery terms.",
      "DELIVERY_MISSING",
    );
    modes ??= ["IN_PERSON"];
    const ships = modes.some((mode) => /^SHIPPING(?:_|$)/.test(mode));
    const opaque = modes.some((mode) => !knownDeliveryMode(mode));
    // New Facebook delivery enums do not establish shipping on their own.
    // Preserve verified server modes unchanged when the shipping flag is explicit.
    check(
      !opaque || offered != null,
      "New delivery modes require explicit shipping availability.",
      "DELIVERY_FLAG_MISSING",
    );
    check(
      offered !== true || ships || opaque,
      "Shipping availability conflicts with the delivery modes.",
      "SHIPPING_FLAG_CONFLICT",
    );
    check(
      profileEnabled !== true ||
        ((ships || (opaque && offered === true)) && offered !== false),
      "Enabled shipping profile conflicts with delivery terms.",
      "SHIPPING_PROFILE_CONFLICT",
    );
    terms.delivery_types = modes;
    terms.shipping_offered = offered ?? ships;
    if (!terms.shipping_offered && !ships) {
      // A local listing can contain zero/null shipping placeholders even
      // when shipping is disabled. Normalize them to the create defaults.
      for (const field of recorded.keys()) {
        const value = terms[field];
        const fallback = DEFAULT_SHIPPING_FIELDS[field];
        check(
          similar(value, fallback) ||
            ((field === "shipping_price" || field === "shipping_label_price") &&
              value === "0"),
          "Disabled shipping has non-default " + field + ".",
          "SHIPPING_DISABLED_TERMS",
        );
        terms[field] = fallback;
      }
    }
    return terms;
  }
  function validateDetails(
    target,
    edit,
    expected,
    actor,
    otherPrices = [],
    otherShipping = [],
  ) {
    const seller = identity(target, expected, actor);
    const editor = identity(edit, expected, actor);
    check(
      seller || editor,
      "Cannot verify the seller from the listing details.",
      "LISTING_OWNER_MISSING",
    );
    check(
      confirmedActive(target) || confirmedActive(edit),
      "Cannot verify an active listing.",
      "LISTING_STATUS_UNCONFIRMED",
    );
    const title = detailText(
      target.marketplace_listing_title,
      edit.marketplace_listing_title,
      "title",
    );
    const description = detailText(
      target.redacted_description,
      edit.redacted_description,
      "description",
    );
    const category = listingCategory(target, edit);
    const sku = matchingId(target.sku, edit.sku, "SKU");
    const { price, currency } = listingPrice(
      target.listing_price,
      edit.listing_price,
      otherPrices,
    );
    const shipping = deliveryTerms(target, edit, otherShipping);
    for (const item of [target, edit]) {
      check(
        !item.has_variants &&
          !item.has_children &&
          !item.variant_group &&
          emptyList(item.variant_listing_ids) &&
          noVariants(item.variants) &&
          (item.quantity == null ||
            item.quantity === 1 ||
            item.quantity === "1") &&
          !item.variant_group_id,
        "Variants and multi-quantity listings need manual review.",
      );
      checkSharing(item);
    }
    const photos = mediaIds(edit.listing_photos, target.listing_photos, 1, 50);
    const videos = mediaIds(
      edit.pre_recorded_videos ??
        (edit.pre_recorded_videos_count === 0 ||
        edit.pre_recorded_videos_count === "0"
          ? []
          : undefined),
      target.pre_recorded_videos ??
        (target.pre_recorded_videos_count === 0 ||
        target.pre_recorded_videos_count === "0"
          ? []
          : undefined),
      0,
      1,
    );
    for (const item of [target, edit]) {
      if (item.listing_photos_count != null)
        check(
          item.listing_photos_count === photos.length ||
            item.listing_photos_count === String(photos.length),
          "Some photos are missing.",
        );
      if (item.pre_recorded_videos_count != null)
        check(
          item.pre_recorded_videos_count === videos.length ||
            item.pre_recorded_videos_count === String(videos.length),
          "Some videos are missing.",
        );
    }
    return {
      title,
      description,
      category,
      sku,
      price,
      currency,
      photos,
      videos,
      shipping,
    };
  }
  function cleanResult(part) {
    return (
      part &&
      typeof part === "object" &&
      !Array.isArray(part) &&
      !part.error &&
      !part.error_code &&
      emptyList(part.errors) &&
      !part.errorSummary
    );
  }
  // Only fixed diagnostic labels, recognized schema keys and numeric
  // subcodes may cross into the report. Never expose server messages verbatim.
  function errorMetadata(failures) {
    const allowedFields = [
      "input",
      "data",
      "common",
      "marketplace_listing_create",
      "listing",
      "item_price",
      "currency",
      "price",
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
      "delivery_types",
      "shipping_offered",
      "shipping_profile",
      "shipping_price",
      "hidden_from_friends_visibility",
      "actor_id",
      "marketplace_id",
      "audience",
      "client_mutation_id",
      "surface",
      "quantity",
      "variants",
    ];
    /** @type {[string, RegExp][]} */
    const patterns = [
      [
        "missing required value",
        /missing_required_variable_value|missing required (?:variable|field|value)/i,
      ],
      ["invalid input", /invalid (?:parameter|input|argument|value|enum)/i],
      [
        "variable type mismatch",
        /non_?coercible_variable_value|variable_coercion_error|invalid_variable_type/i,
      ],
      ["invalid variable value", /invalid_variable_value/i],
      ["field exception", /field_exception/i],
      ["duplicate listing", /duplicate listing|listing already exists/i],
      [
        "media rejected",
        /(?:invalid|missing|unavailable) (?:photo|image|video|media)|(?:photo|image|video|media) (?:upload failed|not found|invalid)/i,
      ],
      [
        "permission or restriction",
        /permission denied|not authorized|not allowed|account restricted/i,
      ],
      ["rate limit", /rate limit|too many requests/i],
    ];
    const result = { subcodes: [], fields: [], hints: [] };
    for (const failure of failures.slice(0, 5)) {
      for (const value of [
        failure?.error_subcode,
        failure?.subcode,
        failure?.extensions?.error_subcode,
        failure?.extensions?.subcode,
      ]) {
        if (
          (typeof value === "number" || typeof value === "string") &&
          /^\d{1,8}$/.test(String(value)) &&
          !result.subcodes.includes(String(value))
        )
          result.subcodes.push(String(value));
      }
      for (const path of [
        failure?.path,
        failure?.query_path,
        failure?.extensions?.path,
      ]) {
        const keys =
          typeof path === "string" ? path.slice(0, 256).split(".") : path;
        if (!Array.isArray(keys)) continue;
        for (const key of keys.slice(0, 16)) {
          if (allowedFields.includes(key) && !result.fields.includes(key))
            result.fields.push(key);
        }
      }
      for (const raw of [
        failure?.message,
        failure?.summary,
        failure?.description,
        failure?.description_raw,
        failure?.errorSummary,
        failure?.errorDescription,
        failure?.extensions?.message,
        failure?.extensions?.error_user_msg,
        failure?.extensions?.error_user_title,
      ]) {
        if (typeof raw !== "string") continue;
        const message = raw.slice(0, 2048);
        for (const [label, pattern] of patterns) {
          if (pattern.test(message) && !result.hints.includes(label))
            result.hints.push(label);
        }
      }
    }
    return result;
  }
  function decode(text, onFailure = null) {
    const parts = text
      .trim()
      .split(/\r?\n/)
      .filter((x) => x.trim())
      .map((line) => JSON.parse(line.replace(/^for\s*\(;;\);\s*/, "")));
    if (!parts.length || !parts.every(cleanResult)) {
      if (onFailure) {
        const failures = parts
          .filter((part) => !cleanResult(part))
          .flatMap((part) =>
            Array.isArray(part?.errors) && part.errors.length
              ? part.errors
              : [part],
          );
        const codes = failures
          .slice(0, 5)
          .map(
            (failure) =>
              failure?.code ??
              failure?.error_code ??
              failure?.extensions?.code ??
              failure?.error,
          )
          .filter(
            (code) =>
              (typeof code === "number" || typeof code === "string") &&
              /^\d{1,8}$/.test(String(code)),
          );
        onFailure(failures.length, codes, errorMetadata(failures));
      }
      throw new ValidationError(
        "Facebook reported an error. Check the listing before continuing.",
        "GRAPHQL_ERROR",
      );
    }
    return parts;
  }
  function operationData(parts, key = null) {
    let result;
    const object = (value) =>
      value && typeof value === "object" && !Array.isArray(value);
    function merge(first, second, depth = 0) {
      check(
        depth <= 32,
        "Marketplace response nesting is unsupported.",
        "GRAPHQL_RESULT_FORMAT",
      );
      if (first == null) return second;
      if (second == null || similar(first, second)) return first;
      check(
        object(first) && object(second),
        "Conflicting Marketplace response parts.",
        "GRAPHQL_RESULT_CONFLICT",
      );
      const combined = { ...first };
      for (const [field, value] of Object.entries(second)) {
        Object.defineProperty(combined, field, {
          value: Object.hasOwn(combined, field)
            ? merge(combined[field], value, depth + 1)
            : value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return combined;
    }
    for (const part of parts) {
      const raw = key === null ? part?.data : part?.data?.[key];
      if (raw == null) continue;
      check(
        object(raw),
        "Invalid Marketplace operation result.",
        "GRAPHQL_RESULT_FORMAT",
      );
      result = merge(result, raw);
    }
    return result;
  }

  const DELETE_KEYS = [
    "marketplace_listing_delete",
    "marketplace_for_sale_item_delete",
    "for_sale_item_delete",
  ];
  function deletionStatus(data, expected) {
    if (!id(expected) || !cleanResult(data)) return "unconfirmed";
    const results = DELETE_KEYS.map((key) => data?.[key]).filter(
      (value) => value != null,
    );
    if (results.length > 1) return "unconfirmed";
    // An unfamiliar or empty payload cannot prove removal. Reject explicit
    // failures and mismatched IDs even under an unfamiliar mutation name.
    const deletedKeys = [
      "deleted_listing_id",
      "deleted_item_id",
      "deleted_id",
      "deleted_for_sale_item_id",
    ];
    if (results[0] === false) return "unconfirmed";
    for (const part of [data, ...Object.values(data)]) {
      if (!part || typeof part !== "object" || Array.isArray(part)) continue;
      if (
        !cleanResult(part) ||
        (part.success != null && part.success !== true) ||
        [...deletedKeys, "for_sale_item_id"].some(
          (key) => part[key] != null && exactId(part[key]) !== expected,
        )
      )
        return "unconfirmed";
    }
    const [result] = results;
    if (result === true) return "acknowledged";
    if (result != null && !cleanResult(result)) return "unconfirmed";
    if (deletedKeys.some((key) => result?.[key] != null)) return "confirmed";
    return result?.success === true ? "acknowledged" : "inconclusive";
  }
  function deleted(data, expected) {
    return deletionStatus(data, expected) === "confirmed";
  }
  function deletionData(parts) {
    // Merge the data envelopes, retaining unfamiliar response shapes so
    // explicit errors cannot be lost when a mutation changes its name.
    return operationData(parts) ?? {};
  }
  // Preserve array order, but treat reordered object keys as equivalent.
  // Also use this for nested JSON that travels as a string in a mutation.
  function canonical(value) {
    return JSON.stringify(value, (_key, entry) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry))
        return entry;
      return Object.fromEntries(
        Object.keys(entry)
          .sort()
          .map((key) => [key, entry[key]]),
      );
    });
  }
  function similar(a, b) {
    return canonical(a) === canonical(b);
  }
  function listingDifferences(first, second) {
    if (!first || !second) return ["missing listing"];
    const { title: a, description: left, ...rest } = first;
    const { title: b, description: right, ...other } = second;
    const differences = [];
    if (!(
      a === b ||
      (typeof a === "string" && typeof b === "string" && sameTitle(a, b))
    ))
      differences.push("title");
    if (!(
      left === right ||
      (typeof left === "string" &&
        typeof right === "string" &&
        textKey(left) === textKey(right))
    ))
      differences.push("description");
    // The objects are our own normalized create payloads. Report field names
    // only. Preserve the previous key-order-independent equality rule.
    for (const field of new Set([
      ...Object.keys(rest),
      ...Object.keys(other),
    ])) {
      if (
        ["product_hashtag_names", "delivery_types"].includes(field) &&
        Array.isArray(rest[field]) &&
        Array.isArray(other[field])
      ) {
        if (!similar([...rest[field]].sort(), [...other[field]].sort()))
          differences.push(field);
      } else if (field === "latitude" || field === "longitude") {
        if (!sameLocationCoordinate(rest[field], other[field]))
          differences.push(field);
      } else if (field === "attribute_data_json") {
        if (!sameAttributePayload(rest[field], other[field]))
          differences.push(field);
      } else if (field === "hidden_from_friends_visibility") {
        const a = visibilityMode(rest[field]);
        const b = visibilityMode(other[field]);
        if (!a || !b || a.key !== b.key) differences.push(field);
      } else if (!similar(rest[field], other[field])) differences.push(field);
    }
    return differences;
  }
  function sameListing(first, second) {
    return !listingDifferences(first, second).length;
  }
  // A refused duplicate can still be labelled Active in Selling.
  function duplicate(item) {
    return (
      item?.is_duplicate === true ||
      item?.is_duplicate_listing === true ||
      id(exactId(item?.duplicate_listing_id)) ||
      item?.rejection_reason === "DUPLICATE_LISTING"
    );
  }

  // Never retry a write on an uncertain response. Finish each read barrier
  // under the same seller lock before starting the next irreversible step.
  async function replace(original, listing, service) {
    check(id(original), "Invalid original listing ID.");
    check(
      [
        "assertCurrent",
        "backup",
        "recheck",
        "checkpoint",
        "remove",
        "confirmRemoval",
        "create",
        "verify",
        "confirmReplacement",
      ].every((name) => typeof service?.[name] === "function"),
      "Missing inventory verification.",
    );
    await service.assertCurrent();
    check(
      (await service.backup()) === true,
      "Backup could not be verified. The original was kept.",
      "BACKUP_UNCONFIRMED",
    );
    await service.recheck();
    await service.checkpoint("removal pending", null);
    const result = await service.remove(original);
    const status = deletionStatus(result, original);
    service.reportRemoval?.(status);
    check(
      status !== "unconfirmed" &&
        (await service.confirmRemoval(original)) === true,
      "Removal was not confirmed. No replacement was submitted.",
      "REMOVAL_UNCONFIRMED",
    );

    return createReplacement(original, listing, service);
  }

  // Resuming a verified backup never enters the removal path.
  async function createReplacement(original, listing, service) {
    check(id(original), "Invalid original listing ID.");
    await service.assertCurrent();
    await service.checkpoint("create pending", null);
    const replacement = await service.create(listing);
    check(
      id(replacement) && replacement !== original,
      "Could not verify the new listing ID.",
    );
    await service.checkpoint("replacement created", replacement);
    const verified = await service.verify(replacement);
    check(
      sameListing(listing, verified),
      "Replacement fields or media differ. Check the new listing.",
    );
    check(
      (await service.confirmReplacement(original, replacement)) === true,
      "Replacement was not confirmed. Check Selling before continuing.",
      "REPLACEMENT_UNCONFIRMED",
    );
    await service.checkpoint("complete", replacement);
    return replacement;
  }
  function createdAt(item) {
    const value = Number(item?.creation_time);
    if (!Number.isFinite(value) || value <= 0) return 0;
    return value > 1e12 ? value / 1000 : value;
  }
  // inventory() sorts newest first, with unknown creation dates at the end.
  // Only the two boundaries change when the age threshold changes.
  function staleRange(items, days, now = Date.now() / 1000) {
    function firstAtOrBefore(cutoff) {
      let low = 0;
      let high = items.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (createdAt(items[mid]) > cutoff) low = mid + 1;
        else high = mid;
      }
      return low;
    }
    return {
      start: firstAtOrBefore(Math.max(0, now - 86400 * days)),
      end: firstAtOrBefore(0),
    };
  }
  function inventoryProjection(item) {
    const fields = [
      "id",
      "marketplace_listing_title",
      "title",
      "creation_time",
      "listing_price",
      "marketplace_listing_category_id",
      "sku",
      "hidden_from_friends",
      "hidden_from_friends_visibility",
      "is_crossposted",
      "has_crossposts",
      "xpost_target_ids",
      "crosspost_target_ids",
      "primary_listing_photo",
      "is_duplicate",
      "is_duplicate_listing",
      "duplicate_listing_id",
      "rejection_reason",
    ];
    return Object.fromEntries(
      Object.entries(item).filter(
        ([key]) =>
          fields.includes(key) ||
          key === "delivery_types" ||
          key === "is_shipping_offered" ||
          key.startsWith("shipping_") ||
          key.startsWith("commerce_shipping_"),
      ),
    );
  }
  async function inventory(getPage, actor, observe = null) {
    check(id(actor), "Invalid inventory seller.");
    const rows = new Map(),
      cursors = new Set();
    let cursor = null;
    for (let page = 0; page < 500; page++) {
      const { edges, info } = await getPage(cursor);
      check(
        Array.isArray(edges) && typeof info?.has_next_page === "boolean",
        "Incomplete inventory. Selection is disabled.",
      );
      for (const edge of edges) {
        const raw = edge?.node?.first_listing;
        check(id(exactId(raw?.id)), "Incomplete listing in inventory.");
        const item =
          raw.id === exactId(raw.id) ? raw : { ...raw, id: exactId(raw.id) };
        // An inactive row still exists. Observe it before filtering the
        // selectable inventory so it cannot masquerade as a deletion.
        observe?.(item);
        if (!compatibleStatus(item)) continue;
        check(
          confirmedActive(item),
          "Cannot verify an active listing in inventory.",
        );
        // Selling summaries can omit seller IDs. validateDetails requires
        // ownership evidence for each selected listing before any write.
        checkSeller(item, actor);
        check(
          !rows.has(item.id) ||
            similar(
              inventoryProjection(rows.get(item.id)),
              inventoryProjection(item),
            ),
          "Listing changed during inventory scan.",
        );
        rows.set(item.id, item);
      }
      if (!info.has_next_page)
        return [...rows.values()].sort((a, b) => createdAt(b) - createdAt(a));
      cursor = info.end_cursor;
      check(
        typeof cursor === "string" && cursor && !cursors.has(cursor),
        "Incomplete or repeated inventory page.",
      );
      cursors.add(cursor);
    }
    throw new Error("Inventory limit reached. Selection is disabled.");
  }
  function cardId(links) {
    const ids = new Set();
    for (const href of links) {
      let url;
      try {
        url = secure(href);
      } catch {
        continue;
      }
      if (
        !hosts.includes(url.hostname) ||
        !url.pathname.startsWith("/marketplace/")
      )
        continue;
      const match = url.pathname.match(/^\/marketplace\/item\/(\d+)\/?$/);
      if (match) ids.add(match[1]);
      for (const value of url.searchParams.getAll("listing_id")) ids.add(value);
    }
    const [only] = ids;
    return ids.size === 1 && id(only) ? only : null;
  }
  function variables(root, name, listing) {
    const full = name + "_facebookRelayOperation";
    const matches = (value) => value === name || value === full;
    const wrappers = new Set([
      "request",
      "params",
      "operation",
      "preloadableRequest",
      "concreteRequest",
      "relayOperation",
    ]);
    const found = new Map(),
      nodes = [{ current: root, boundDepth: 0 }];
    while (nodes.length) {
      const { current, boundDepth } = nodes.pop();
      if (!current || typeof current !== "object") continue;
      // Allow a named operation to own variables in its Relay wrappers only.
      // A sibling request or a different operation cannot inherit the name.
      const names = [
        current.name,
        current.operationName,
        current.params?.name,
        current.request?.params?.name,
        current.operation?.params?.name,
      ].filter((value) => typeof value === "string");
      const compatible = names.every(matches);
      const depth = !compatible
        ? 0
        : matches(current.name) || matches(current.operationName)
          ? 1
          : boundDepth;
      const entries = Object.entries(current);
      for (const [key, child] of entries)
        if (child && typeof child === "object" && key !== "variables")
          nodes.push({
            current: child,
            boundDepth: matches(key)
              ? 1
              : depth && depth < 6 && wrappers.has(key)
                ? depth + 1
                : 0,
          });
      if (
        !current.variables ||
        !compatible ||
        !(
          depth ||
          names.length ||
          entries.some(([key, child]) => matches(key) || matches(child))
        )
      )
        continue;
      let value = current.variables;
      if (typeof value === "string") {
        try {
          value = JSON.parse(value);
        } catch {
          continue;
        }
      }
      const keys = [
        value?.listingId,
        value?.listingID,
        value?.listing_id,
      ].filter((x) => x != null);
      if (keys.length && keys.every((x) => exactId(x) === listing)) {
        const bound = keys.every((key) => typeof key === "string")
          ? value
          : { ...value };
        for (const key of ["listingId", "listingID", "listing_id"])
          if (bound[key] != null && bound[key] !== listing)
            bound[key] = listing;
        found.set(canonical(bound), bound);
        if (found.size > 1) return undefined;
      }
    }
    return found.values().next().value;
  }
  const LISTING_PAGE_TYPES = Object.freeze({
    Item: "MarketplaceForSaleItemProductDetailsPage",
    RealEstate: "MarketplaceRealEstateProductDetailsPage",
    Vehicle: "MarketplaceVehicleProductDetailsPage",
  });

  // Firefox also serializes this function into a rendered item tab. Keep it
  // self-contained and return only the matching detail record, never the page.
  async function readItemPage(origin, listing, waitMs, parsed = null) {
    const root = parsed ?? document;
    const deadline = Date.now() + waitMs;
    const inspected = new WeakMap();
    let user = null,
      value = null,
      reason = "missing";
    const asId = (v) => (Number.isSafeInteger(v) ? String(v) : v);
    const sellers = new Set();
    const otherPrices = [];
    const otherShipping = [];
    const otherVisibility = [];
    const shippingFields = (item) =>
      Object.fromEntries(
        Object.entries(item).filter(
          ([key]) =>
            key === "delivery_types" ||
            key === "is_shipping_offered" ||
            key.startsWith("shipping_") ||
            key === "commerce_shipping_carrier" ||
            key === "commerce_shipping_carriers",
        ),
      );
    function exactAmount(raw) {
      const match = /^(\d+)(?:\.(\d+))?$/.exec(String(raw).trim());
      if (!match) return null;
      const fraction = (match[2] ?? "").replace(/0+$/, "");
      return (
        match[1].replace(/^0+(?=\d)/, "") + (fraction ? "." + fraction : "")
      );
    }
    function sameCoordinate(a, b) {
      const normalize = (v) =>
        typeof v === "string" && /^-?\d+(?:\.\d+)?$/.test(v) ? Number(v) : v;
      const first = normalize(a),
        second = normalize(b);
      return (
        first === second ||
        (Number.isFinite(first) &&
          Number.isFinite(second) &&
          Math.abs(first - second) <= 0.00001)
      );
    }
    function differentText(a, b, title = false) {
      const key = (raw) => {
        const text = typeof raw === "string" ? raw : raw?.text;
        if (typeof text !== "string") return "";
        const clean = text
          .normalize("NFC")
          .replace(/\r\n?/g, "\n")
          .replace(/[\u00a0\u202f]/g, " ")
          .trim();
        return title ? clean.replace(/\s+/g, " ") : clean;
      };
      const left = key(a),
        right = key(b);
      const clipped = (first, second) => {
        const prefix = first.replace(/(?:…|\.\.\.)$/, "").trimEnd();
        return (
          prefix !== first &&
          prefix.length >= 8 &&
          second.length > prefix.length &&
          second.startsWith(prefix)
        );
      };
      return (
        left &&
        right &&
        left !== right &&
        !clipped(left, right) &&
        !clipped(right, left)
      );
    }
    function inspect(page) {
      const target = page?.target;
      if (!target || typeof target !== "object") return;
      const ids = [
        target.id,
        target.listing_id,
        target.marketplace_listing_id,
        page.listing_id,
        page.marketplace_listing_id,
      ]
        .filter((v) => v != null)
        .map(asId);
      // Some records identify the item in its own permalink. Never use the
      // requested URL, a card title, or a link elsewhere in the document.
      for (const raw of [target.share_uri, target.url]) {
        if (typeof raw !== "string") continue;
        try {
          const url = new URL(raw, origin);
          const match = url.pathname.match(
            /^\/marketplace\/item\/([1-9]\d*)\/?$/,
          );
          if (match && url.origin === origin && !url.username && !url.password)
            ids.push(match[1]);
        } catch {
          continue;
        }
      }
      if (ids.some((v) => v !== listing)) {
        if (ids.includes(listing)) reason = "conflict";
        else if (reason === "missing") reason = "different";
        return;
      }
      if (ids.length) {
        for (const seller of [
          target.marketplace_listing_seller?.id,
          target.seller?.id,
          target.seller_id,
          target.owner?.id,
        ]) {
          if (seller != null) sellers.add(asId(seller));
        }
        if (sellers.size > 1) reason = "conflict";
      }
      // Media-only fragments can share the same ID as the full record.
      if (
        !ids.length ||
        !page.__typename ||
        target.listing_price == null ||
        !target.location
      ) {
        if (reason === "missing") reason = "partial";
        return;
      }
      if (value) {
        const a = exactAmount(value.target.listing_price.amount);
        const b = exactAmount(target.listing_price.amount);
        if (a != null && b != null && a !== b) reason = "conflict";
      }
      if (
        value &&
        (page.__typename !== value.__typename ||
          !sameCoordinate(
            target.location.latitude,
            value.target.location.latitude,
          ) ||
          !sameCoordinate(
            target.location.longitude,
            value.target.location.longitude,
          ) ||
          differentText(
            target.marketplace_listing_title,
            value.target.marketplace_listing_title,
            true,
          ) ||
          differentText(
            target.redacted_description,
            value.target.redacted_description,
          ) ||
          [
            "is_sold",
            "is_pending",
            "is_draft",
            "is_active",
            "status",
            "shipping_offered",
          ].some(
            (key) =>
              target[key] != null &&
              value.target[key] != null &&
              target[key] !== value.target[key],
          ))
      ) {
        reason = "conflict";
        return;
      }
      const preferred =
        !value || Object.keys(target).length > Object.keys(value.target).length;
      if (value) {
        if (otherPrices.length >= 32) reason = "conflict";
        else {
          const fragment = preferred ? value.target : target;
          otherPrices.push(fragment.listing_price);
          otherShipping.push(shippingFields(fragment));
          otherVisibility.push({
            hidden_from_friends: fragment.hidden_from_friends,
            hidden_from_friends_visibility:
              fragment.hidden_from_friends_visibility,
          });
        }
      }
      if (preferred)
        value = {
          __typename: page.__typename,
          target: { ...target, id: ids[0] },
        };
    }
    for (;;) {
      if (!parsed) {
        if (
          location.origin !== origin ||
          location.pathname.replace(/\/+$/, "") !==
            "/marketplace/item/" + listing ||
          location.search ||
          location.hash
        )
          return null;
        try {
          user = window["require"]("CurrentUserInitialData")?.USER_ID;
        } catch {
          user = null;
        }
      }
      for (const script of root.querySelectorAll(
        'script[type="application/json" i]',
      )) {
        const text = script.textContent;
        if (!text || inspected.get(script) === text) continue;
        inspected.set(script, text);
        if (
          !text.includes("ProductDetailsPage") &&
          !text.includes("marketplace_product_details_page") &&
          !text.includes("USER_ID")
        )
          continue;
        const stack = [];
        let decoded = 0;
        try {
          stack.push(JSON.parse(text.replace(/^\s*for\s*\(;;\);\s*/, "")));
        } catch {
          continue;
        }
        while (stack.length) {
          const obj = stack.pop();
          if (!obj || typeof obj !== "object") continue;
          if (parsed && typeof obj.USER_ID === "string") {
            if (user && user !== obj.USER_ID) reason = "conflict";
            user = obj.USER_ID;
          }
          // Match the typed page even under a Relay alias. Do not search for
          // arbitrary listing IDs among recommendations and related media.
          if (
            obj.target &&
            /^Marketplace\w+ProductDetailsPage$/.test(obj.__typename)
          )
            inspect(obj);
          else if (
            obj.marketplace_product_details_page &&
            !obj.marketplace_product_details_page.__typename
          )
            inspect(obj.marketplace_product_details_page);
          // Relay can serialize a result's data separately. Decode only
          // structured envelopes, never user-provided title or description text.
          if (
            decoded < 8 &&
            typeof obj.data === "string" &&
            obj.data.includes("ProductDetailsPage") &&
            /^\s*(?:\[|\{)/.test(obj.data)
          ) {
            decoded++;
            try {
              stack.push(JSON.parse(obj.data));
            } catch {
              // Other envelopes may still contain the full record.
            }
          }
          for (const child of Object.values(obj))
            if (child && typeof child === "object") stack.push(child);
        }
      }
      if (reason === "conflict") return { user, value: null, reason };
      if (value && (parsed || user)) {
        if (otherPrices.length)
          Object.assign(value, { otherPrices, otherShipping, otherVisibility });
        return { user, value, reason: null };
      }
      if (parsed || Date.now() >= deadline)
        return { user, value: null, reason };
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  const DEFAULT_SHIPPING_FIELDS = {
    delivery_types: ["IN_PERSON"],
    shipping_offered: false,
    shipping_cost_option: "BUYER_PAID_SHIPPING",
    shipping_price: "null",
    shipping_label_price: "0",
    shipping_label_rate_code: null,
    shipping_label_rate_type: null,
    shipping_service_type: null,
    shipping_package_weight: null,
    shipping_options_data: [],
    shipping_calculation_logic_version: null,
    shipping_cost_range_lower_cost: null,
    shipping_cost_range_upper_cost: null,
    commerce_shipping_carrier: null,
    commerce_shipping_carriers: [],
  };

  function structuredShippingDefaults() {
    return {
      ...DEFAULT_SHIPPING_FIELDS,
      delivery_types: ["IN_PERSON"],
      shipping_options_data: [],
      commerce_shipping_carriers: [],
    };
  }

  function requireText(value, message) {
    check(typeof value === "string" && value.trim().length > 0, message);
    return value;
  }

  const DEFAULT_CREATE_LISTING_FIELDS = {
    surface: "composer",
    is_preview: false,
    is_personalization_required: null,
    personalization_info: null,
    draft_type: null,
    quantity: null,
    cost_per_additional_item: null,
    comparable_price: "null",
    min_acceptable_checkout_offer_price: "null",
    suggested_hashtag_names: [],
    variants: [],
  };

  // The original runtime forwarded the editor's visibility enum verbatim.
  // Keep the wire spelling instead of inventing a new audience value.
  function visibilityEnum(raw) {
    return typeof raw === "string" &&
      raw.length <= 64 &&
      /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*$/.test(raw)
      ? raw
      : null;
  }

  function visibilityMode(raw) {
    const enumValue = visibilityEnum(raw);
    const upper = enumValue?.toUpperCase();
    if (raw === true || upper === "TRUE")
      return { key: "hidden", wire: "HIDDEN_FROM_FRIENDS", explicit: false };
    if (raw === false || upper === "FALSE")
      return { key: "visible", wire: "VISIBLE_TO_FRIENDS", explicit: false };
    if (upper === "HIDDEN_FROM_FRIENDS")
      return { key: "hidden", wire: enumValue, explicit: true };
    // A verified public audience is distinct from a friends-only label.
    if (enumValue === "VISIBLE_TO_EVERYONE")
      return { key: "everyone", wire: enumValue, explicit: true };
    if (upper === "VISIBLE_TO_FRIENDS" || upper === "NOT_HIDDEN_FROM_FRIENDS")
      return { key: "visible", wire: enumValue, explicit: true };
    // Unknown server enums may be legitimate, but placeholders are not
    // proof of an audience. Require exact corroboration for opaque modes.
    if (
      !enumValue ||
      (enumValue !== upper &&
        !(enumValue === enumValue.toLowerCase() && enumValue.includes("_"))) ||
      /(?:^|_)(?:UNKNOWN|UNSPECIFIED|UNSET|UNRECOGNIZED|UNDEFINED|UNSUPPORTED|INVALID|NONE|NULL|DEFAULT|UNAVAILABLE|UNINITIALIZED)(?:_|$)/.test(
        upper,
      ) ||
      ["NOT_APPLICABLE", "NOT_SUPPORTED", "NOT_AVAILABLE", "NOT_SET"].includes(
        upper,
      )
    )
      return null;
    return { key: enumValue, wire: enumValue, explicit: true, opaque: true };
  }

  function audience(target, edit, additional = [], established = false) {
    check(
      Array.isArray(additional) && additional.length <= 32,
      "Too many listing visibility records.",
      "VISIBILITY_FRAGMENTS",
    );
    let confirmed,
      preferred,
      itemEvidence = false,
      editorEvidence = false;
    for (const [record, source] of [
      [target, "Item"],
      ...additional.map((fragment) => [fragment, "Item fragment"]),
      [edit, "Editor"],
    ]) {
      for (const field of [
        "hidden_from_friends",
        "hidden_from_friends_visibility",
      ]) {
        const raw = record?.[field];
        if (raw == null) continue;
        const value = visibilityMode(raw);
        check(
          value,
          source + " " + field + " cannot verify listing visibility.",
          "VISIBILITY_UNSUPPORTED",
        );
        check(
          !confirmed || confirmed.key === value.key,
          "Listing visibility differs between records.",
          "VISIBILITY_CONFLICT",
        );
        confirmed = value;
        if (source === "Editor") editorEvidence = true;
        else itemEvidence = true;
        // Prefer an explicit editor enum, then an explicit item enum, then
        // a known boolean representation. The outgoing value is not guessed
        // from a different, unknown visibility token.
        if (
          !preferred ||
          (value.explicit && (source === "Editor" || !preferred.explicit))
        )
          preferred = value;
      }
    }
    check(confirmed, "Listing visibility was missing.", "VISIBILITY_MISSING");
    check(
      established || !confirmed.opaque || (itemEvidence && editorEvidence),
      "Additional listing visibility modes require matching item and editor evidence.",
      "VISIBILITY_UNCORROBORATED",
    );
    return preferred.wire;
  }

  function richerTags(first, second) {
    if (first == null) return second;
    if (second == null) return first;
    const a = new Set(first),
      b = new Set(second);
    if (first.every((name) => b.has(name))) return second;
    if (second.every((name) => a.has(name))) return first;
    throw new ValidationError("Listing hashtags differ.", "HASHTAG_CONFLICT");
  }

  function tagNames(tags) {
    if (tags == null) return undefined;
    let names;
    for (const values of [tags.nodes, tags.edges]) {
      if (values == null) continue;
      check(Array.isArray(values), "Invalid listing hashtags.");
      const current = [
        ...new Set(
          values.map((tag) =>
            requireText(
              (tag?.node ?? tag)?.tag_name,
              "Invalid listing hashtag.",
            ),
          ),
        ),
      ];
      names = richerTags(names, current);
    }
    return names;
  }

  function hashtags(target, edit) {
    const names =
      richerTags(
        tagNames(target.marketplace_hashtags),
        tagNames(edit.marketplace_hashtags),
      ) ?? [];
    // Counts can describe the complete collection even when one projection
    // exposes only a subset. Only a count larger than the merged set proves
    // that tags are still missing.
    for (const tags of [
      target.marketplace_hashtags,
      edit.marketplace_hashtags,
    ]) {
      if (tags?.count == null) continue;
      const count =
        typeof tags.count === "number" ||
        (typeof tags.count === "string" && /^\d+$/.test(tags.count))
          ? Number(tags.count)
          : NaN;
      if (Number.isSafeInteger(count) && count >= 0)
        check(
          count <= names.length,
          "Listing hashtags are incomplete.",
          "HASHTAG_COUNT",
        );
    }
    return names;
  }

  function attributeEqual(key, first, second) {
    if (similar(first, second)) return true;
    if (
      (typeof first === "number" || typeof first === "boolean") &&
      typeof second === "string"
    )
      return String(first) === second;
    if (
      (typeof second === "number" || typeof second === "boolean") &&
      typeof first === "string"
    )
      return String(second) === first;
    if (
      key === "condition" &&
      typeof first === "string" &&
      typeof second === "string"
    ) {
      const clean = (value) =>
        value
          .trim()
          .toUpperCase()
          .replace(/[\s-]+/g, "_")
          .replace(/_+/g, "_");
      const a = clean(first),
        b = clean(second);
      return (
        a === b &&
        ["NEW", "USED", "USED_LIKE_NEW", "USED_GOOD", "USED_FAIR"].includes(a)
      );
    }
    return false;
  }
  function sameAttributePayload(first, second) {
    if (first === second) return true;
    try {
      const a = JSON.parse(first),
        b = JSON.parse(second);
      if (
        !a ||
        !b ||
        typeof a !== "object" ||
        typeof b !== "object" ||
        Array.isArray(a) ||
        Array.isArray(b)
      )
        return false;
      return [...new Set([...Object.keys(a), ...Object.keys(b)])].every(
        (key) =>
          (a[key] == null && b[key] == null) ||
          attributeEqual(key, a[key], b[key]),
      );
    } catch {
      return false;
    }
  }

  function attributes(values) {
    check(Array.isArray(values), "Invalid listing attributes.");
    const normalized = Object.create(null);
    const data = {
      __proto__: null,
      vt_attributes_free_form: {},
      vt_attributes_normalized: normalized,
    };
    for (const attribute of values) {
      const dynamic =
        attribute?.attribute_type === "DYNAMIC" &&
        attribute.attribute_id != null &&
        attribute.attribute_value_id != null;
      const dest = dynamic ? normalized : data;
      const key = dynamic
        ? requireText(
            identifier(attribute.attribute_id, "attribute ID"),
            "Invalid attribute ID.",
          )
        : requireText(
            attribute?.attribute_name,
            "Invalid listing attribute.",
          ).toLowerCase();
      const value = dynamic
        ? requireText(
            identifier(attribute.attribute_value_id, "attribute value ID"),
            "Invalid attribute value ID.",
          )
        : attribute.value;
      check(
        ![
          "__proto__",
          "constructor",
          "prototype",
          "vt_attributes_free_form",
          "vt_attributes_normalized",
        ].includes(key),
        "Ambiguous listing attribute.",
      );
      // A label without a value is an optional projection, not a value to
      // overwrite the other source with. Identical duplicates are harmless.
      if (value === undefined) continue;
      check(
        !Object.hasOwn(dest, key) || attributeEqual(key, dest[key], value),
        "Ambiguous listing attribute.",
      );
      dest[key] = value;
    }
    return data;
  }

  function listingAttributes(target, edit) {
    const display = attributes(target.attribute_data ?? []);
    const values = attributes(edit.attribute_data ?? []);
    // Both projections refer to the same verified listing. Preserve all
    // reproducible fields; duplicate equivalent entries use editor values.
    for (const [key, value] of Object.entries(display)) {
      if (key === "vt_attributes_normalized") {
        for (const [name, id] of Object.entries(value)) {
          check(
            !Object.hasOwn(values[key], name) || similar(values[key][name], id),
            "Listing attributes differ.",
          );
          if (!Object.hasOwn(values[key], name)) values[key][name] = id;
        }
      } else {
        check(
          !Object.hasOwn(values, key) ||
            values[key] == null ||
            value == null ||
            attributeEqual(key, values[key], value),
          "Listing attributes differ.",
        );
        if (values[key] == null && value != null) values[key] = value;
      }
    }
    return canonical(values);
  }

  function verticals(target, edit, property) {
    function parse(raw) {
      const data = JSON.parse(
        requireText(raw, "Listing details were missing."),
      );
      check(
        data &&
          typeof data === "object" &&
          !Array.isArray(data) &&
          Object.keys(data).length,
        "Invalid vehicle or property details.",
      );
      return data;
    }
    const data = parse(
      edit.serialized_verticals_data ?? target.serialized_verticals_data,
    );
    if (
      target.serialized_verticals_data != null &&
      edit.serialized_verticals_data != null
    )
      check(
        similar(parse(target.serialized_verticals_data), data),
        "Vehicle or property details differ.",
      );
    if (property) {
      const add = (key, value) => {
        check(
          !Object.hasOwn(data, key) || data[key] === value,
          "Property details differ.",
        );
        data[key] = value;
      };
      for (const item of [target, edit]) {
        if (item.available_date != null)
          add(
            "availableDate",
            new Date(1000 * item.available_date).toISOString(),
          );
        if (item.furnishing_type != null)
          add(
            "furnishingType",
            requireText(
              item.furnishing_type,
              "Invalid furnishing type.",
            ).toLowerCase(),
          );
        if (item.parking_spaces != null)
          add("parkingSpaces", String(item.parking_spaces));
      }
    }
    return canonical(data);
  }

  function sameLocationCoordinate(a, b) {
    return (
      Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 0.00001
    );
  }
  function coordinate(raw) {
    return typeof raw === "string" && /^-?\d+(?:\.\d+)?$/.test(raw)
      ? Number(raw)
      : raw;
  }

  function payload(page, edit, expected, actor) {
    const target = page?.target;
    const type = page?.__typename;
    check(
      Object.values(LISTING_PAGE_TYPES).includes(type),
      "Unsupported listing type.",
    );
    const {
      title,
      description,
      category,
      sku,
      price,
      currency,
      photos,
      videos,
      shipping,
    } = validateDetails(
      target,
      edit,
      expected,
      actor,
      page.otherPrices,
      page.otherShipping,
    );
    const displayLatitude = coordinate(target.location?.latitude);
    const displayLongitude = coordinate(target.location?.longitude);
    const latitude = coordinate(edit.location?.latitude) ?? displayLatitude;
    const longitude = coordinate(edit.location?.longitude) ?? displayLongitude;
    check(
      Number.isFinite(latitude) &&
        Math.abs(latitude) <= 90 &&
        Number.isFinite(longitude) &&
        Math.abs(longitude) <= 180 &&
        (displayLatitude == null ||
          sameLocationCoordinate(displayLatitude, latitude)) &&
        (displayLongitude == null ||
          sameLocationCoordinate(displayLongitude, longitude)),
      "Cannot verify the listing location.",
    );
    const base = {
      title,
      description,
      category_id: category,
      item_price: { currency, price },
      latitude,
      longitude,
      photo_ids: photos,
      video_ids: videos,
      xpost_target_ids: [],
      hidden_from_friends_visibility: audience(
        target,
        edit,
        page.otherVisibility,
      ),
    };
    if (sku != null) Object.assign(base, { sku });
    const tags = hashtags(target, edit);
    if (type !== LISTING_PAGE_TYPES.Item) {
      check(
        similar(shipping, DEFAULT_SHIPPING_FIELDS),
        "Vehicle and property shipping terms need manual review.",
        "SHIPPING_LISTING_TYPE",
      );
      check(!tags.length, "Vehicle and property hashtags need manual review.");
      return {
        ...base,
        serialized_verticals_data: verticals(
          target,
          edit,
          type === LISTING_PAGE_TYPES.RealEstate,
        ),
      };
    }

    return {
      ...base,
      attribute_data_json: listingAttributes(target, edit),
      product_hashtag_names: tags,
      ...DEFAULT_CREATE_LISTING_FIELDS,
      ...shipping,
    };
  }

  // ZIP method 0 preserves the original media bytes. Compute each CRC in
  // bounded chunks, then give the original Blob to the archive constructor.
  async function storedZip(files, time) {
    const table = new Uint32Array(256);
    for (let i = 0; i < table.length; i++) {
      let value = i;
      for (let bit = 0; bit < 8; bit++)
        value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
      table[i] = value;
    }
    const parts = [],
      directory = [];
    let offset = 0,
      directorySize = 0;
    const stamp =
      (time.getUTCHours() << 11) |
      (time.getUTCMinutes() << 5) |
      (time.getUTCSeconds() >> 1);
    const date =
      (Math.max(0, Math.min(127, time.getUTCFullYear() - 1980)) << 9) |
      ((time.getUTCMonth() + 1) << 5) |
      time.getUTCDate();
    for (const { path, blob } of files) {
      const name = new TextEncoder().encode(path);
      const next = offset + 30 + name.length + blob.size;
      directorySize += 46 + name.length;
      check(
        next + directorySize + 22 <= 0xffffffff,
        "Listing backup exceeds ZIP32 limits.",
      );
      let crc = 0xffffffff;
      const reader = blob.stream().getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (let i = 0; i < value.length; i++)
          crc = table[(crc ^ value[i]) & 255] ^ (crc >>> 8);
      }
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x800, true); // UTF-8 names
      local.setUint16(10, stamp, true);
      local.setUint16(12, date, true);
      local.setUint32(14, crc ^ 0xffffffff, true);
      local.setUint32(18, blob.size, true);
      local.setUint32(22, blob.size, true);
      local.setUint16(26, name.length, true);
      parts.push(local, name, blob);

      const central = new DataView(new ArrayBuffer(46));
      central.setUint32(0, 0x02014b50, true);
      central.setUint16(4, 20, true);
      // Version required through extra length are shared with the local header.
      new Uint8Array(central.buffer).set(new Uint8Array(local.buffer, 4), 6);
      central.setUint32(42, offset, true);
      directory.push(central, name);
      offset = next;
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, directorySize, true);
    end.setUint32(16, offset, true);
    return new Blob([...parts, ...directory, end], { type: "application/zip" });
  }

  // Only normalized listing fields belong in an export. Never serialize
  // the backup envelope, checkpoint object, source links or session fields.
  function exportListing(value) {
    const fields = [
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
      "product_hashtag_names",
      "attribute_data_json",
      "serialized_verticals_data",
      ...Object.keys(DEFAULT_CREATE_LISTING_FIELDS),
      ...Object.keys(DEFAULT_SHIPPING_FIELDS),
    ];
    function clean(key, entry) {
      if (
        /^(?:fb_dtsg|lsd|__user|__proto__|authorization|cookie|.*(?:token|url|uri))$/i.test(
          key,
        )
      )
        return undefined;
      if (typeof entry !== "string") return entry;
      if (key === "attribute_data_json" || key === "serialized_verticals_data")
        return JSON.stringify(JSON.parse(entry), clean);
      // Links written by the seller are listing content. Exclude only
      // transient CDN sources, which the background store also rejects.
      return entry.replace(
        /https?:\/\/[^\s/]*\.fbcdn\.net\b[^\s]*/gi,
        "[media link omitted]",
      );
    }
    const data = Object.fromEntries(
      fields
        .filter((key) => Object.hasOwn(value, key))
        .map((key) => [key, value[key]]),
    );
    return JSON.parse(JSON.stringify(data, clean));
  }

  /** @param {RenewBackup} backup @param {RenewCheckpoint} checkpoint */
  async function backupZip(backup, checkpoint) {
    const { original, replacement, stage, time } = checkpoint;
    const date = new Date(time);
    check(
      id(original) &&
        (replacement === null || id(replacement)) &&
        ["removal pending", "create pending", "replacement created"].includes(
          stage,
        ) &&
        Number.isSafeInteger(time) &&
        Number.isFinite(date.getTime()),
      "Invalid listing backup checkpoint.",
    );
    const { value, photos, video, structuredDescription } = backup;
    check(
      typeof structuredDescription === "boolean" &&
        typeof value?.title === "string" &&
        typeof value.description === "string" &&
        Array.isArray(photos) &&
        photos.length > 0 &&
        photos.length <= 50 &&
        Array.isArray(value.photo_ids) &&
        photos.length === value.photo_ids.length &&
        Array.isArray(value.video_ids) &&
        value.video_ids.length === (video === null ? 0 : 1),
      "Incomplete listing backup.",
    );
    const images = new Map([
      ["image/jpeg", "jpg"],
      ["image/jpg", "jpg"],
      ["image/png", "png"],
      ["image/webp", "webp"],
      ["image/avif", "avif"],
    ]);
    const videos = new Map([
      ["video/mp4", "mp4"],
      ["video/quicktime", "mov"],
      ["video/webm", "webm"],
    ]);
    const files = [],
      media = [];
    function addMedia(kind, key, blob, index) {
      const image = kind === "photo";
      const ext = (image ? images : videos).get(blob?.type);
      check(
        id(key) && blob instanceof Blob && blob.size > 0 && ext,
        "Invalid backup media.",
      );
      const path =
        (image ? "photos/" : "video/") +
        String(index + 1).padStart(2, "0") +
        "." +
        ext;
      media.push({ kind, id: key, path, type: blob.type, bytes: blob.size });
      files.push({ path, blob });
    }
    for (const [index, photo] of photos.entries())
      addMedia("photo", value.photo_ids[index], photo, index);
    if (video !== null) addMedia("video", value.video_ids[0], video, 0);
    const listing = exportListing(value);
    const timestamp = date.toISOString();
    const json = JSON.stringify(
      {
        original_id: original,
        replacement_id: replacement,
        checkpoint: { stage, timestamp },
        structured_description: structuredDescription,
        listing,
        media,
      },
      null,
      2,
    );
    const lines = [
      "RE:new Listing Backup",
      "",
      "Original ID  " + original,
      "Replacement ID  " + (replacement ?? "None recorded"),
      "Checkpoint  " + stage + " at " + timestamp,
      "",
      "Title",
      listing.title,
      "",
      "Description",
      listing.description,
      "",
      "Price  " + listing.item_price.price + " " + listing.item_price.currency,
      "Category ID  " + listing.category_id,
      "Coordinates  " + listing.latitude + ", " + listing.longitude,
      "Visibility  " + listing.hidden_from_friends_visibility,
    ];
    if (listing.sku) lines.push("SKU  " + listing.sku);
    if (listing.delivery_types)
      lines.push("Delivery  " + listing.delivery_types.join(", "));
    if (listing.product_hashtag_names?.length)
      lines.push("Tags  " + listing.product_hashtag_names.join(", "));
    for (const [label, detail] of [
      ["Attributes", listing.attribute_data_json],
      ["Category Details", listing.serialized_verticals_data],
    ]) {
      if (detail)
        lines.push("", label, JSON.stringify(JSON.parse(detail), null, 2));
    }
    lines.push(
      "",
      "Media",
      ...media.map((entry) => entry.path + "  ID " + entry.id),
      "",
    );
    return storedZip(
      [
        { path: "listing.json", blob: new Blob([json + "\n"]) },
        { path: "listing.txt", blob: new Blob([lines.join("\r\n")]) },
        ...files,
      ],
      date,
    );
  }

  return Object.freeze({
    backupZip,
    ValidationError,
    listingPrice,
    deliveryMode,
    visibilityEnum,
    readItemPage,
    listingText,
    sameTitle,
    matchesDisplayText,
    sameListing,
    listingDifferences,
    payload,
    hosts,
    operations,
    id,
    exactId,
    inlineDoc,
    doc,
    check,
    secure,
    selling,
    media,
    videoEndpoint,
    active,
    identity,
    validateDetails,
    decode,
    operationData,
    deletionData,
    deletionStatus,
    deleted,
    duplicate,
    similar,
    replace,
    createReplacement,
    inventory,
    createdAt,
    staleRange,
    verifyInventoryRow,
    cardId,
    variables,
  });
})();
