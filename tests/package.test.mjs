import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  readFileSync,
  existsSync,
  unlinkSync,
  renameSync,
  rmdirSync,
} from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
const directoryLink = process.platform === "win32" ? "junction" : "dir";
const python =
  process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
const prekCli = "node_modules/@j178/prek/bin/prek.js";

function sandbox(t) {
  const cwd = mkdtempSync(join(tmpdir(), "renew check "));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
  // Never inherit the calling hook's index, signing configuration or make flags.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^(GIT_|WEB_EXT_|MAKE|MFLAGS|GNUMAKEFLAGS|PREK_|PRE_COMMIT|RENEW_|NODE_TEST_CONTEXT)/i.test(
          name,
        ),
    ),
  );
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: join(cwd, ".git", "test-global-config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    FIXTURE: cwd,
    PYTHON: python,
    // The parent Make already resolved tools. Avoid repeatedly invoking
    // PowerShell in every Windows fixture. See windows-install.test.mjs.
    RENEW_DEPENDENCIES_READY: "1",
  });
  const run = (cmd, ...args) => {
    try {
      return execFileSync(cmd, args, {
        cwd,
        env,
        encoding: "utf8",
        stdio: "pipe",
        timeout: 120000,
      });
    } catch (error) {
      // prek reports the failing hook on stdout.
      throw new Error([error.message, error.stdout, error.stderr].join("\n"), {
        cause: error,
      });
    }
  };
  const write = (name, data = "fixture") => {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), data);
  };
  for (const name of ["scripts", "notes", "dist", "node_modules/.bin"])
    mkdirSync(join(cwd, name), { recursive: true });
  const copy = (file) =>
    copyFileSync(new URL("../" + file, import.meta.url), join(cwd, file));
  const modules = fileURLToPath(new URL("../node_modules/", import.meta.url));
  env.PREK = join(modules, "@j178/prek/bin/prek.js");
  copy("prek.toml");
  copy("Makefile");
  copy(".gitignore");
  return { cwd, run, write, copy, env, modules };
}

test("the locked web-ext HTML parser supports HTML and XML selectors", () => {
  const fromWebExt = createRequire(
    createRequire(import.meta.url).resolve("web-ext"),
  );
  const fromLinter = createRequire(fromWebExt.resolve("addons-linter"));
  const { load } = fromLinter("cheerio");
  const html = load(
    '<main><p class="notice">Ready &amp; safe</p><p>Other</p></main>',
  );
  assert.equal(html("main > p.notice:first-child").text(), "Ready & safe");
  assert.equal(html("main").children().last().prev().attr("class"), "notice");
  const xml = load('<Root><Item id="one"/><Item id="two"/></Root>', {
    xml: true,
  });
  assert.equal(xml("Root > Item[id=two]").attr("id"), "two");
});

function versionFixture(t) {
  const fixture = sandbox(t);
  const { cwd, copy, modules } = fixture;
  symlinkSync(
    join(modules, "prettier"),
    join(cwd, "node_modules/prettier"),
    directoryLink,
  );
  const files = ["manifest.json", "package.json", "package-lock.json"];
  for (const path of files) copy(path);
  const read = () => files.map((path) => readFileSync(join(cwd, path), "utf8"));
  return { ...fixture, read };
}

test("make help lists commands and Windows uses native install commands", (t) => {
  const { run, env, cwd } = sandbox(t);
  delete env.RENEW_DEPENDENCIES_READY;
  env.OS = "Windows_NT";
  const help = run("make", "help");
  assert.match(help, /RE:new for Firefox - make <target>/);
  assert.match(help, /set-version/);
  for (const target of ["install", "install-clean"]) {
    const setup = run("make", "-n", target);
    assert.match(setup, /powershell\.exe .*?-NoProfile .*?-Command /i);
    assert.match(setup, /RENEW_WINDOWS_SCRIPT/);
    assert.doesNotMatch(setup, /\$/);
    assert.doesNotMatch(setup, /rmSync|npm\.cmd ci|--force|ExecutionPolicy/i);
    assert.ok(
      setup.trim().length < 8191,
      "keep the command within cmd.exe's limit",
    );
  }
  for (const goal of [
    "format",
    "static",
    "check",
    "test",
    "set-version",
    "package",
    "export",
    "verify-xpi",
  ]) {
    const invocation = run("make", "-n", goal);
    assert.match(invocation, /RENEW_WINDOWS_SCRIPT/);
    assert.doesNotMatch(invocation, /winget\.exe|Install-Tool|npm\.cmd ci/i);
    assert.doesNotMatch(invocation, /\$/);
  }
  const commands = run(
    "make",
    "-n",
    "install-clean",
    "RENEW_DEPENDENCIES_READY=1",
    "MAKE=renew-dry-run-must-not-recurse",
  );
  assert.match(commands, /npm\.cmd ci/);
  assert.match(commands, /validate-config prek\.toml/);
  assert.doesNotMatch(commands, /renew-dry-run-must-not-recurse/);
  assert.ok(!existsSync(join(cwd, ".git/hooks/pre-commit")));
  assert.doesNotMatch(
    commands,
    /\/bin\/sh|\bprintf\b|\bmktemp\b|wsl\.exe|rm -rf/,
  );
});

test("make test rejects missing and ignored test suites", (t) => {
  const { run, write } = sandbox(t);
  const rejected = () =>
    assert.throws(() => run("make", "test"), /No test files found/);
  rejected();
  write("tests/ignored.test.mjs", "throw Error('Ignored test must not run');");
  write("tests/.gitignore", "*.test.mjs\n");
  rejected();
});

test("make set-version increments the patch or sets an exact version in all four fields", (t) => {
  const { run, read, cwd } = versionFixture(t);
  const expected = read().map((text) => JSON.parse(text));
  const [manifest, pkg, lock] = expected;
  function check(version, ...args) {
    run("make", "set-version", ...args);
    for (const record of [manifest, pkg, lock, lock.packages[""]])
      record.version = version;
    assert.deepEqual(
      read().map((text) => JSON.parse(text)),
      expected,
    );
  }
  check("1.0.3", "1.0.3");
  check("1.0.4");
  check("1.1.0", "1.1.0");
  const unchanged = read();
  check("1.1.0", "1.1.0");
  assert.deepEqual(read(), unchanged);
  check("2.10.99", "2.10.99");
  check("2.10.100");
  assert.ok(!existsSync(join(cwd, ".git")));
});

test("set-version rejects invalid or extra goals and mismatched metadata without writing", (t) => {
  const { run, write, read } = versionFixture(t);
  function rejects(...goals) {
    const before = read();
    assert.throws(
      () => run("make", ...goals),
      /Usage: make set-version|Expected X.Y.Z|Version mismatch/,
    );
    assert.deepEqual(read(), before);
  }
  for (const value of [
    "1.2",
    "1.2.3.4",
    "1.02.3",
    "v1.2.3",
    "1.0.0-beta",
    "package",
  ])
    rejects("set-version", value);
  rejects("set-version", "1.1.0", "package");
  rejects("check", "set-version");
  const lock = JSON.parse(read()[2]);
  lock.packages[""].version = "out-of-sync";
  write("package-lock.json", JSON.stringify(lock));
  rejects("set-version");
  rejects("set-version", "2.0.0");
});

test("running the manual prek group directly cannot bump the version", (t) => {
  const { run, env, read } = versionFixture(t);
  const before = read();
  run("git", "init", "-q", "--template=");
  run(
    process.execPath,
    env.PREK,
    "run",
    "--stage",
    "manual",
    "--group",
    "set-version",
    "--all-files",
  );
  assert.deepEqual(read(), before);
});

test("make export honors nested ignores, negations, tracked secrets, uncommitted changes and dist releases", (t) => {
  const { cwd, run, write, copy } = sandbox(t);
  copy("scripts/package.py");
  write("manifest.json", '{"version":"8.0.0"}');
  write("notes/.gitignore", "*.txt\n!keep.txt\n");
  for (const file of [
    ".env",
    "notes/.env.local",
    "node_modules/example",
    "dist/old.zip",
    "notes/secret.txt",
    "notes/keep.txt",
    "new file.js",
    "dist/REnew-firefox-v1.0.0.xpi",
  ])
    write(file);
  write(".env.example", "WEB_EXT_API_KEY=\nWEB_EXT_API_SECRET=\n");
  run("git", "init", "-q");
  run("git", "add", "-f", ".env", "notes/secret.txt");
  run("make", "export");
  const exportSource = () => run(python, "scripts/package.py", "source");
  exportSource();
  const names = run(
    python,
    "-c",
    'import zipfile;print("\\n".join(zipfile.ZipFile("dist/REnew-source-v8.0.0.zip").namelist()))',
  )
    .trim()
    .split(/\r?\n/);
  assert.deepEqual(names, [
    ".env.example",
    ".gitignore",
    "Makefile",
    "dist/REnew-firefox-v1.0.0.xpi",
    "manifest.json",
    "new file.js",
    "notes/.gitignore",
    "notes/keep.txt",
    "prek.toml",
    "scripts/package.py",
  ]);
  if (process.platform === "win32") {
    // A directory junction works without Windows Developer Mode.
    const target = join(cwd, "redirected");
    mkdirSync(target);
    renameSync(join(cwd, "dist"), join(cwd, "saved-dist"));
    symlinkSync(target, join(cwd, "dist"), "junction");
    assert.throws(exportSource, /linked dist/);
    rmdirSync(join(cwd, "dist"));
    renameSync(join(cwd, "saved-dist"), join(cwd, "dist"));
  } else {
    symlinkSync(".env", join(cwd, "leak.js"));
    assert.throws(exportSource, /regular file without links/);
    unlinkSync(join(cwd, "leak.js"));
  }
  write(".env.example", "WEB_EXT_API_SECRET=fixture");
  assert.throws(exportSource, /populated credential template/);
  assert.throws(() => run("make", "clean"));
  assert.ok(existsSync(join(cwd, "dist/REnew-source-v8.0.0.zip")));
  assert.ok(existsSync(join(cwd, "dist/REnew-firefox-v1.0.0.xpi")));
});

function copyRuntime({ cwd, copy }) {
  mkdirSync(join(cwd, "assets"));
  for (const file of [
    "manifest.json",
    "renew.js",
    "media.js",
    "contentScript.js",
    "background.js",
    "assets/brand-glyph.png",
    "assets/overlay.css",
    "icon16.png",
    "icon48.png",
    "icon128.png",
  ])
    copy(file);
}

test("the real policy validator catches metadata drift, network changes and cookie access", (t) => {
  const fixture = sandbox(t);
  const { copy, write, run, cwd } = fixture;
  copyRuntime(fixture);
  for (const path of [
    "scripts/validate.mjs",
    "package.json",
    "package-lock.json",
  ])
    copy(path);
  const validate = () => run(process.execPath, "scripts/validate.mjs");
  assert.match(validate(), /Static validation passed/);
  const read = (name) => readFileSync(join(cwd, name), "utf8");
  const manifest = read("manifest.json");
  for (const [path, value, expected] of [
    [
      "browser_specific_settings.gecko.id",
      "changed@example.invalid",
      /extension ID/,
    ],
    [
      "browser_specific_settings.gecko.strict_min_version",
      "140.0",
      /minimum version/,
    ],
    [
      "browser_specific_settings.gecko.data_collection_permissions.required",
      ["none"],
      /data collection declaration/,
    ],
    ["incognito", "spanning", /Private browsing/],
    ["permissions", ["tabs", "scripting", "storage"], /Unexpected permission/],
    [
      "host_permissions",
      ["https://*.example.invalid/*"],
      /Unexpected host permission/,
    ],
    ["optional_permissions", ["history"], /Unreviewed optional permissions/],
    ["content_security_policy.extension_pages", "", /Unexpected extension CSP/],
    ["background.scripts", ["background.js"], /Unexpected background script/],
    ["content_scripts", [], /Unexpected content script/],
    ["web_accessible_resources", [], /Unexpected public resource/],
  ]) {
    const modified = JSON.parse(manifest);
    const keys = path.split(".");
    const last = keys.pop();
    keys.reduce((obj, key) => obj[key], modified)[last] = value;
    write("manifest.json", JSON.stringify(modified));
    assert.throws(validate, expected);
  }
  write("manifest.json", manifest);
  const lock = JSON.parse(read("package-lock.json"));
  lock.packages[""].version = "out-of-sync";
  write("package-lock.json", JSON.stringify(lock));
  assert.throws(validate, /Package versions differ/);
  copy("package-lock.json");
  const original = read("background.js");
  for (const [extra, expected] of [
    ["browser.cookies.getAll({})", /Direct cookie access/],
    ['chrome["cookies"].get({})', /Direct cookie access/],
    ["document.cookie", /Direct cookie access/],
    ['fetch("/unexpected")', /Review each network request/],
    ['"https://example.invalid/"', /Unexpected external runtime host/],
    [
      '"http://www.w3.org/2000/svg/unreviewed"',
      /Unexpected external runtime host/,
    ],
    ['"https://["', /Malformed external runtime URL/],
    ["node.innerHTML = value", /Unreviewed runtime sink/],
    ["navigator.sendBeacon('')", /Forbidden reporting/],
  ]) {
    write("background.js", original + "\n" + extra + ";\n");
    assert.throws(validate, expected);
  }
});

test("XPI safety checks reject malformed archives before reading their payloads", (t) => {
  const { run } = sandbox(t);
  run(
    python,
    "-B",
    fileURLToPath(new URL("./test_package.py", import.meta.url)),
  );
});

function release(t) {
  const fixture = sandbox(t);
  const { copy, write, cwd } = fixture;
  copyRuntime(fixture);
  copy("scripts/package.py");
  const version = JSON.parse(readFileSync(join(cwd, "manifest.json"))).version;
  const xpi = join(cwd, "dist", "REnew-firefox-v" + version + ".xpi");
  write(
    ".env",
    "WEB_EXT_API_KEY=fixture-key\nWEB_EXT_API_SECRET=fixture-value\n",
  );
  // No real credentials, network, or recursive test runner. The test executable
  // produces an unsigned ZIP with dummy signature entries solely for payload checks.
  for (const [name, path] of Object.entries({
    eslint: "eslint/bin/eslint.js",
    tsc: "typescript/bin/tsc",
    prettier: "prettier/bin/prettier.cjs",
  })) {
    write(
      "node_modules/" + path,
      'require("node:fs").appendFileSync("commands","' + name + '\\n");',
    );
  }
  symlinkSync(
    join(fixture.modules, ".codespell"),
    join(cwd, "node_modules/.codespell"),
    directoryLink,
  );
  symlinkSync(
    join(fixture.modules, "@wasm-fmt"),
    join(cwd, "node_modules/@wasm-fmt"),
    directoryLink,
  );
  write(
    "scripts/validate.mjs",
    'import fs from "node:fs"; fs.appendFileSync("commands","validate\\n");',
  );
  mkdirSync(join(cwd, "tests"));
  write(
    "tests/smoke.test.mjs",
    'import fs from "node:fs"; fs.appendFileSync("commands","test\\n"); if (fs.existsSync("fail-test")) process.exitCode=1;',
  );
  write(
    "node_modules/web-ext/bin/web-ext.js",
    `require("node:child_process").execFileSync(process.env.PYTHON, [require("node:path").join(process.env.FIXTURE, "node_modules/web-ext/bin/signer.py"), ...process.argv.slice(2)], {stdio:"inherit"});`,
  );
  write(
    "node_modules/web-ext/bin/signer.py",
    `
import os,sys,zipfile
from pathlib import Path
root=Path(os.environ["FIXTURE"])
args=sys.argv[1:]
stage=Path(args[args.index("--source-dir")+1])
assert "--no-config-discovery" in args
with (root/"commands").open("a") as log:
    print(args[0],file=log)
if args[0]=="lint":
    assert "WEB_EXT_API_SECRET" not in os.environ
    sys.exit(0)
assert args[0]=="sign" and "--channel=unlisted" in args and "--no-input" in args
assert os.environ["WEB_EXT_API_KEY"]=="fixture-key"
assert os.environ["WEB_EXT_API_SECRET"]=="fixture-value"
assert "fixture-value" not in args
files=[p for p in stage.rglob("*") if p.is_file()]
assert len(files)==10 and not (stage/".env").exists()
out=Path(args[args.index("--artifacts-dir")+1])
if (root/"absent").exists():
    sys.exit(0)
if (root/"linked").exists():
    (out/"dummy.xpi").symlink_to(root/"manifest.json")
    sys.exit(0)
with zipfile.ZipFile(out/"dummy.xpi","w") as z:
    for file in files:
        z.write(file, file.relative_to(stage))
    for part in ("manifest.mf","mozilla.sf","mozilla.rsa","cose.manifest","cose.sig"):
        z.writestr("META-INF/"+part,b"fixture")
    if (root/"tampered").exists():
        z.writestr("extra.js",b"")
`,
  );
  const history = () =>
    readFileSync(join(cwd, "commands"), "utf8").trim().split(/\r?\n/);
  return { ...fixture, xpi, history };
}

test("make help is the default and make package checks, stages and verifies an unlisted XPI using a stub signer", (t) => {
  const { run, cwd, xpi, history, write } = release(t);
  assert.equal(run("make"), run("make", "help"));
  assert.ok(!existsSync(join(cwd, "commands")));
  run("make", "package");
  assert.deepEqual(history(), [
    "prettier",
    "eslint",
    "tsc",
    "validate",
    "lint",
    "test",
    "lint",
    "sign",
  ]);
  assert.ok(existsSync(xpi));
  run("make", "verify-xpi");
  assert.throws(
    () => run(python, "scripts/package.py", "sign"),
    /Existing release/,
  );
  assert.equal(history().filter((c) => c === "sign").length, 1);
  write("renew.js", "changed");
  assert.throws(
    () => run(python, "scripts/package.py", "verify"),
    /differs from source/,
  );
});

test("make package stops on failed tests, missing credentials or unexpected files", (t) => {
  const { run, write, cwd, xpi, history } = release(t);
  write("fail-test");
  assert.throws(() => run("make", "package"));
  assert.deepEqual(history(), [
    "prettier",
    "eslint",
    "tsc",
    "validate",
    "lint",
    "test",
  ]);
  unlinkSync(join(cwd, "fail-test"));
  write(".env", "");
  // Exercise the signing helper against the fake signer directly so that
  // each error path does not repeat all project checks and test processes.
  const sign = () => run(python, "scripts/package.py", "sign");
  assert.throws(sign, /WEB_EXT_API_KEY/);
  assert.ok(!history().includes("sign"));
  write(
    ".env",
    "WEB_EXT_API_KEY=fixture-key\nWEB_EXT_API_SECRET=fixture-value\n",
  );
  write("absent");
  assert.throws(sign, /Expected exactly one signed XPI/);
  unlinkSync(join(cwd, "absent"));
  if (process.platform !== "win32") {
    write("linked");
    assert.throws(sign, /Linked signing result/);
    unlinkSync(join(cwd, "linked"));
  }
  write("tampered");
  assert.throws(sign, /Unexpected or missing XPI files/);
  unlinkSync(join(cwd, "node_modules/web-ext/bin/web-ext.js"));
  assert.throws(sign, /Missing local web-ext/);
  write("manifest.json", '{"version":"01.2.3"}');
  assert.throws(sign, /Invalid version/);
  assert.ok(!existsSync(xpi));
});

test("pre-commit rejects broken staged content even with a clean working copy, then accepts staged fixes", (t) => {
  const { run, write, cwd, env, modules } = sandbox(t);
  run("git", "init", "-q", "--template=");
  symlinkSync(
    join(modules, "@j178"),
    join(cwd, "node_modules/@j178"),
    directoryLink,
  );
  run(
    process.execPath,
    env.PREK,
    "install",
    "--git-dir",
    ".git",
    "--hook-type",
    "pre-commit",
    "--hook-command",
    "node " + prekCli,
  );
  write(
    "Makefile",
    "check: style static test\nstyle static test:\n\t@node -e \"if (require('node:fs').readFileSync('$@.txt','utf8') !== 'pass') throw Error('blocked-$@')\"\n",
  );
  write(".env.example", "");
  for (const name of ["style", "static", "test"]) write(name + ".txt", "pass");
  run(
    "git",
    "add",
    "Makefile",
    "prek.toml",
    ".env.example",
    "style.txt",
    "static.txt",
    "test.txt",
  );
  for (const name of ["style", "static", "test"]) {
    write(name + ".txt", "fail");
    run("git", "add", name + ".txt");
    write(name + ".txt", "pass");
    assert.throws(
      () => run("git", "commit", "-qm", "broken"),
      new RegExp("blocked-" + name),
    );
    run("git", "add", name + ".txt");
  }
  write(".env", "local");
  run("git", "add", "-f", ".env");
  assert.throws(
    () => run("git", "commit", "-qm", "unsafe"),
    /environment files/,
  );
  run("git", "rm", "-q", "--cached", ".env");
  const placeholder = "# Example\nWEB_EXT_API_KEY=\nWEB_EXT_API_SECRET=\n";
  for (const file of [".env.example", "notes/.env.example"]) {
    write(file, "WEB_EXT_API_SECRET=sentinel-do-not-print\n");
    run("git", "add", file);
    write(file, placeholder);
    assert.throws(
      () => run("git", "hook", "run", "pre-commit"),
      (error) => {
        assert.match(error.message, /populated credential template/);
        assert.doesNotMatch(error.message, /sentinel-do-not-print/);
        return true;
      },
    );
    run("git", "add", file);
    write(file, "WEB_EXT_API_SECRET=unstaged-fixture\n");
  }
  if (process.platform !== "win32") {
    unlinkSync(join(cwd, "notes/.env.example"));
    symlinkSync("../.env", join(cwd, "notes/.env.example"));
    run("git", "add", "notes/.env.example");
    assert.throws(
      () => run("git", "hook", "run", "pre-commit"),
      /linked templates/,
    );
    unlinkSync(join(cwd, "notes/.env.example"));
    write("notes/.env.example", placeholder);
    run("git", "add", "notes/.env.example");
  }
  write("test.txt", "unstaged");
  run("git", "commit", "-qm", "good");
  assert.equal(run("git", "show", "HEAD:test.txt"), "pass");
  assert.equal(readFileSync(join(cwd, "test.txt"), "utf8"), "unstaged");
  assert.equal(
    run("git", "show", "HEAD:.env.example").replaceAll("\r\n", "\n"),
    placeholder,
  );
});

for (const target of ["install", "install-clean"]) {
  test(`${target} installs the staged check hook automatically after dependencies`, (t) => {
    const { cwd, write, run, modules } = sandbox(t);
    run("git", "init", "-q", "--template=");
    run("git", "config", "--local", "core.hooksPath", ".githooks");
    write(".githooks/pre-commit", "# old renew-index.XXXXXXXX\n");
    write("node_modules/stale");
    const keep = [
      ".env",
      "dist/release.xpi",
      "dist/source.zip",
      "package-lock.json",
    ];
    for (const name of keep) write(name);
    write(
      "bin/npm.cjs",
      `
    const fs=require("node:fs");
    if (process.argv[2] !== "ci" || fs.existsSync("node_modules/stale") !== ${target === "install"}) process.exit(1);
    fs.rmSync("node_modules", {recursive:true,force:true});
    fs.mkdirSync("node_modules/playwright",{recursive:true});
    fs.copyFileSync("bin/playwright.cjs","node_modules/playwright/cli.js");
    fs.symlinkSync(${JSON.stringify(join(modules, "@j178"))},"node_modules/@j178","${directoryLink}");
  `,
    );
    write(
      "bin/playwright.cjs",
      `
    if(process.argv.slice(2).join(" ") !== "install firefox") process.exit(1);
    require("node:fs").writeFileSync("installed-firefox","");
  `,
    );
    write(
      "bin/pip.cjs",
      `const args = process.argv.slice(2);
    if (!args.includes("--require-hashes") || !args.includes("requirements-dev.txt") ||
        args[args.indexOf("--target")+1] !== "node_modules/.codespell") process.exit(1);
    require("node:fs").writeFileSync("installed-codespell","");`,
    );
    // Isolate the local project installation from machine-level setup.
    run(
      "make",
      target,
      "RENEW_DEPENDENCIES_READY=1",
      "NPM=node bin/npm.cjs",
      "PIP=node bin/pip.cjs",
    );
    assert.ok(existsSync(join(cwd, "installed-codespell")));
    assert.ok(existsSync(join(cwd, "installed-firefox")));
    assert.throws(() => run("git", "config", "--get", "core.hooksPath"));
    assert.ok(
      existsSync(join(cwd, ".git/hooks/pre-commit")) ||
        run(
          "git",
          "config",
          "--get",
          "hook.prek-managed-pre-commit.command",
        ).includes("prek"),
    );
    assert.ok(!existsSync(join(cwd, "node_modules/stale")));
    for (const name of keep)
      assert.equal(readFileSync(join(cwd, name), "utf8"), "fixture");
    assert.throws(() => run("make", "lint"));
    write(
      "Makefile",
      "check:\n\t@node -e \"throw Error('automatic-hook-ran')\"\n",
    );
    run("git", "add", "Makefile", "prek.toml");
    assert.throws(
      () => run("git", "hook", "run", "pre-commit"),
      /automatic-hook-ran/,
    );
  });
}

test("prek discovers nested source and config files, checks without writing and applies stable fixes", (t) => {
  const { cwd, copy, write, run, modules } = sandbox(t);
  copy("eslint.config.mjs");
  rmSync(join(cwd, "node_modules"), { recursive: true });
  symlinkSync(modules, join(cwd, "node_modules"), directoryLink);
  const sources = {
    "notes/util.mjs": "export const value=1",
    "notes/util.cjs": "module.exports={value:1}",
    "notes/a file.js": "window.example={ok:true}",
    "notes/types.ts": "export type Pair={a:string,b:string}",
    "notes/index.html": "<div>   hello  </div>",
    "notes/a.md": "#   Title\n\n-   first",
    "notes/a.yaml": "name:    hello",
    "notes/a.yml": "names: [one,two]",
    "notes/a.json": '{"name":"sample"}',
    "notes/a.css": "p{color:red}",
    "notes/a.py": "x=1",
    "notes/a.toml": "value=42",
    "notes/a.sh": "if true;then echo ok ; fi",
    "notes/Makefile": "all:\r\n\t@echo ok\r\n",
  };
  const read = (name) => readFileSync(join(cwd, name), "utf8");
  for (const [name, input] of Object.entries(sources)) write(name, input);
  write("notes/.gitignore", "ignored.js\n");
  const keep = [".env", "notes/ignored.js", "dist/test.json", "notes/icon.png"];
  for (const name of keep) write(name, "leave untouched");
  // Make check must reject unformatted files before any static or test step.
  assert.throws(() => run("make", "check"), /Needs formatting/);
  for (const [name, input] of Object.entries(sources))
    assert.equal(read(name), input);
  write("notes/broken.json", "{");
  assert.throws(() => run("make", "format"), /broken.json/);
  assert.equal(read("notes/a file.js"), sources["notes/a file.js"]);
  unlinkSync(join(cwd, "notes/broken.json"));
  // Keep this fixture independent from extension files and the real test suite.
  write(
    "tsconfig.json",
    '{"compilerOptions":{"skipLibCheck":true},"include":["notes/types.ts"]}\n',
  );
  write("scripts/validate.mjs", "export {};\n");
  write("scripts/package.py", "# Fixture\n");
  write("tests/stub.test.mjs", "export {};\n");
  run("make", "format");
  for (const [name, input] of Object.entries(sources)) {
    assert.notEqual(read(name), input, name);
    assert.ok(read(name).endsWith("\n"), name);
  }
  assert.equal(read("notes/Makefile"), "all:\n\t@echo ok\n");
  assert.equal(read("notes/a file.js"), "window.example = { ok: true };\n");
  assert.equal(read("notes/a.py"), "x = 1\n");
  for (const name of keep) assert.equal(read(name), "leave untouched");
  const fixed = Object.keys(sources).map(read);
  run("make", "format");
  assert.deepEqual(Object.keys(sources).map(read), fixed);
  run("make", "check");
  assert.deepEqual(Object.keys(sources).map(read), fixed);
  assert.ok(!existsSync(join(cwd, "notes/types.js")));
  const formatted = read("notes/a file.js");
  write("notes/a file.js", sources["notes/a file.js"]);
  assert.throws(() => run("make", "static"), /prettier\/prettier/);
  assert.equal(read("notes/a file.js"), sources["notes/a file.js"]);
  write("notes/a file.js", "missingGlobal();\n");
  assert.throws(() => run("make", "static"), /no-undef/);
  write("notes/a file.js", formatted);
  const typo = "rec" + "ieve";
  write("notes/a.md", typo + "\n");
  for (const target of ["static", "check"]) {
    assert.throws(() => run("make", target), /==> receive/);
    assert.equal(read("notes/a.md"), typo + "\n");
  }
});
