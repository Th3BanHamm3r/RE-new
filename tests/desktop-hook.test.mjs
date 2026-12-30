import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

test("the generated pre-commit hook uses the selected index without creating a commit or staging the working copy", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "RE-new Desktop "));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(GIT_|MAKE|MFLAGS|GNUMAKEFLAGS|WEB_EXT_|PREK|PRE_COMMIT|NODE_TEST_CONTEXT|RENEW_)/i.test(
          key,
        ),
    ),
  );
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: join(cwd, ".git", "test-global"),
    GIT_CONFIG_NOSYSTEM: "1",
  });
  function run(tool, ...args) {
    try {
      return execFileSync(tool, args, {
        cwd,
        env,
        encoding: "utf8",
        stdio: "pipe",
        timeout: 60000,
      });
    } catch (error) {
      throw new Error([error.message, error.stdout, error.stderr].join("\n"), {
        cause: error,
      });
    }
  }
  const file = (name) => join(cwd, name);
  const copy = (name) =>
    copyFileSync(new URL("../" + name, import.meta.url), file(name));
  run("git", "init", "--template=", "-q");
  for (const name of ["Makefile", "prek.toml", ".gitignore"]) copy(name);
  symlinkSync(
    fileURLToPath(new URL("../node_modules/", import.meta.url)),
    file("node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const cli = "node_modules/@j178/prek/bin/prek.js";
  run(
    process.execPath,
    cli,
    "install",
    "--git-dir",
    ".git",
    "--hook-type",
    "pre-commit",
    "--hook-command",
    "node " + cli,
  );
  env.GIT_INDEX_FILE = file(".git/selected index");
  // Stage a small check target so the hook does not recurse into this test.
  writeFileSync(
    file("Makefile"),
    "check:\n\t@node -e \"if (require('node:fs').readFileSync('selected','utf8') !== 'pass') throw Error('bad-selection')\"\n",
  );
  writeFileSync(file("selected"), "fail");
  run("git", "add", "Makefile", "prek.toml", ".gitignore", "selected");
  copy("Makefile");
  writeFileSync(file("selected"), "pass");
  const preCommit = () => run("git", "hook", "run", "pre-commit");
  assert.throws(preCommit, /bad-selection/);
  run("git", "add", "selected");
  writeFileSync(file("selected"), "unstaged");
  preCommit();
  assert.equal(readFileSync(file("selected"), "utf8"), "unstaged");
  assert.equal(run("git", "show", ":selected"), "pass");
  assert.throws(() => run("git", "rev-parse", "--verify", "HEAD"));
});
