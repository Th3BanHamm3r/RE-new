import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const sources = new Map();
function readText(relativePath) {
  if (!sources.has(relativePath)) {
    sources.set(
      relativePath,
      fs.readFileSync(path.join(repoRoot, relativePath), "utf8"),
    );
  }
  return sources.get(relativePath);
}
const failures = [];

function assert(condition, message) {
  if (!condition) failures.push(message);
}

function assertFile(relativePath) {
  assert(
    fs.existsSync(path.join(repoRoot, relativePath)),
    `Missing referenced file: ${relativePath}`,
  );
}

const manifest = JSON.parse(readText("manifest.json"));
assert(manifest.manifest_version === 3, "manifest.json must use Manifest V3.");
assert(
  typeof manifest.version === "string" &&
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(manifest.version),
  "manifest.version must use x.y.z format.",
);

for (const contentScript of manifest.content_scripts ?? []) {
  for (const file of contentScript.js ?? []) assertFile(file);
  for (const file of contentScript.css ?? []) assertFile(file);
}
for (const file of manifest.background?.scripts ?? []) assertFile(file);
for (const entry of manifest.web_accessible_resources ?? []) {
  for (const file of entry.resources ?? []) assertFile(file);
}
for (const file of Object.values(manifest.icons ?? {})) assertFile(file);
for (const file of Object.values(manifest.action?.default_icon ?? {}))
  assertFile(file);

const css = readText("assets/overlay.css");
assert(
  !/(?:linear|radial|conic)-gradient\s*\(/i.test(css),
  "UI stylesheet contains a gradient.",
);

const runtimeFiles = [
  "renew.js",
  "media.js",
  "background.js",
  "contentScript.js",
  "manifest.json",
  "assets/overlay.css",
];
const expectedHosts = [
  "https://www.facebook.com/*",
  "https://web.facebook.com/*",
  "https://*.fbcdn.net/*",
];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const gecko = manifest.browser_specific_settings?.gecko;
assert(
  gecko?.id === "REnew-firefox@local.invalid",
  "Unexpected Firefox extension ID",
);
assert(
  gecko?.strict_min_version === "142.0",
  "Unexpected Firefox minimum version",
);
assert(
  same(gecko?.data_collection_permissions, {
    required: [
      "authenticationInfo",
      "personallyIdentifyingInfo",
      "locationInfo",
      "websiteContent",
      "websiteActivity",
    ],
  }),
  "Unexpected Firefox data collection declaration",
);
assert(
  manifest.incognito === "not_allowed",
  "Private browsing must stay disabled",
);
assert(
  same(manifest.host_permissions, expectedHosts),
  "Unexpected host permission",
);
assert(
  same(manifest.permissions, ["tabs", "scripting", "storage", "cookies"]),
  "Unexpected permission",
);
assert(
  !manifest.optional_host_permissions && !manifest.optional_permissions,
  "Unreviewed optional permissions",
);
assert(
  same(manifest.background?.scripts, ["renew.js", "background.js"]),
  "Unexpected background script",
);
assert(
  same(manifest.content_scripts, [
    {
      matches: expectedHosts
        .slice(0, 2)
        .flatMap((host) => [
          host.replace("*", "marketplace/you/selling*"),
          host.replace("*", "marketplace/seller/listings*"),
        ]),
      js: ["renew.js", "media.js", "contentScript.js"],
      run_at: "document_idle",
    },
  ]),
  "Unexpected content script",
);
assert(
  same(manifest.web_accessible_resources, [
    {
      matches: expectedHosts.slice(0, 2),
      resources: ["assets/overlay.css", "assets/brand-glyph.png"],
    },
  ]),
  "Unexpected public resource",
);
assert(
  manifest.content_security_policy?.extension_pages ===
    "script-src 'self'; object-src 'none'; connect-src https://*.fbcdn.net",
  "Unexpected extension CSP",
);
const lock = JSON.parse(readText("package-lock.json"));
assert(
  JSON.parse(readText("package.json")).version === manifest.version &&
    lock.version === manifest.version &&
    lock.packages?.[""]?.version === manifest.version,
  "Package versions differ",
);
for (const file of runtimeFiles) {
  const src = readText(file);
  assert(
    !/\.innerHTML|\.outerHTML|insertAdjacentHTML|\bXMLHttpRequest|\bWebSocket|\bEventSource|@import/i.test(
      src,
    ),
    "Unreviewed runtime sink in " + file,
  );
  if (file.endsWith(".js")) {
    // Container-aware tabs require permission, but only cookieStoreId is needed.
    assert(
      !/[.{,]\s*cookies\b|\[\s*["']cookies["']\s*\]|\bcookieStore\b|\bdocument\s*(?:\??\.\s*cookie\b|(?:\?\.)?\s*\[\s*["']cookie["']\s*\])/.test(
        src,
      ),
      "Direct cookie access is prohibited in " + file,
    );
    const sites = src.match(/\bfetch\s*\(/g) ?? [];
    assert(
      sites.length === (file === "renew.js" ? 0 : 1),
      "Review each network request in " + file,
    );
  }
}
const runtimeSource = runtimeFiles.map((file) => readText(file)).join("\n");
const forbiddenReportingPatterns = [
  /\bsentry\b/i,
  /\btelemetry\b/i,
  /\banalytics\b/i,
  /\bsendBeacon\s*\(/i,
  /\bposthog\b/i,
  /\bmixpanel\b/i,
  /\bamplitude\b/i,
  /\bdatadog\b/i,
  /\bnewrelic\b/i,
  /\brollbar\b/i,
  /\bsegment\.com\b/i,
];
for (const pattern of forbiddenReportingPatterns) {
  assert(
    !pattern.test(runtimeSource),
    `Forbidden reporting/telemetry pattern found: ${pattern}`,
  );
}

const urlMatches = runtimeSource.match(/https?:\/\/[^\s"'`<>]+/g) ?? [];
for (const rawUrl of urlMatches) {
  const normalized = rawUrl.replace(/[),;]+$/, "");
  if (normalized.includes("*.")) {
    assert(
      ["https://*.fbcdn.net", "https://*.fbcdn.net/*"].includes(normalized),
      "Unreviewed wildcard host",
    );
    continue;
  }
  if (normalized === "http://www.w3.org/2000/svg") continue;
  if (
    normalized ===
    "https://upload.facebook.com/ajax/react_composer/attachments/photo/upload"
  )
    continue;
  let hostname;
  try {
    hostname = new URL(normalized.replace(/\$\{[^}]+\}/g, "placeholder"))
      .hostname;
  } catch {
    failures.push("Malformed external runtime URL");
    continue;
  }
  const allowed =
    normalized.startsWith("https://") &&
    ["web.facebook.com", "www.facebook.com"].includes(hostname);
  assert(allowed, `Unexpected external runtime host: ${hostname}`);
}

const forbiddenFeatureTerms = [/price\s*drop/i, /drop\s*price/i, /sentry/i];
for (const pattern of forbiddenFeatureTerms) {
  assert(
    !pattern.test(readText("contentScript.js")),
    `Removed feature/reporting term still appears in contentScript.js: ${pattern}`,
  );
}

if (failures.length > 0) {
  console.error(
    "Static validation failed:\n" +
      failures.map((failure) => `- ${failure}`).join("\n"),
  );
  process.exit(1);
}

console.log(`Static validation passed for RE:new v${manifest.version}.`);
console.log(
  `Checked ${runtimeFiles.length} runtime source files and ${urlMatches.length} URL references.`,
);
