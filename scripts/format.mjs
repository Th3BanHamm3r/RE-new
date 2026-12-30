import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { format as formatPython } from "@wasm-fmt/ruff_fmt";
import { ESLint } from "eslint";
import * as prettier from "prettier";
import * as shell from "prettier-plugin-sh";
import toml from "prettier-plugin-toml";

const mode = process.argv[2];
if (!["--check", "--write"].includes(mode))
  throw Error("Expected --check or --write");
const files = JSON.parse(
  execFileSync(
    process.env.PYTHON || "python3",
    ["scripts/package.py", "files"],
    { encoding: "utf8" },
  ),
);

async function formatter(file) {
  if (file.startsWith("dist/") || basename(file).startsWith(".env")) return;
  if (/\.pyi?$/i.test(file)) return (text) => formatPython(text, file);
  // Preserve significant whitespace, including recipe tabs and Git ignore patterns.
  if (
    /^(?:GNUmakefile|Makefile|makefile|\.gitignore|\.gitattributes)$/.test(
      basename(file),
    ) ||
    file.endsWith(".mk")
  )
    return (text) => text.replace(/\r\n/g, "\n").replace(/\n*$/, "\n");

  // The shell plugin also claims .env and Git config files. Limit it to scripts.
  const isShell = /\.(?:sh|bash)$/i.test(file) || file.startsWith(".githooks/");
  const plugins = isShell ? [shell] : [toml];
  const parser = isShell
    ? "sh"
    : (await prettier.getFileInfo(file, { plugins, resolveConfig: false }))
        .inferredParser;
  if (!parser) return;
  return (text) =>
    prettier.format(text, {
      parser,
      filepath: file,
      plugins,
      tabWidth: isShell ? 4 : 2,
      endOfLine: "lf",
    });
}

const edits = new Map();
const javascript = [];
let checked = 0;
for (const file of files) {
  try {
    const format = await formatter(file);
    if (!format) continue;
    const text = readFileSync(file, "utf8");
    if (text.includes("\0")) throw Error("Unexpected binary content");
    const result = await format(text);
    if (text !== result) {
      if (mode === "--write" && (await format(result)) !== result)
        throw Error("Unstable formatting result");
      edits.set(file, result);
    }
    if (/\.[cm]?js$/i.test(file)) javascript.push(file);
    checked++;
  } catch (error) {
    console.error(file, error.message);
    process.exitCode = 1;
  }
}

// Avoid a partially formatted tree if a parser failed on a later file.
if (mode === "--write" && !process.exitCode) {
  for (const [file, output] of edits) {
    writeFileSync(file, output);
    console.log("Formatted", file);
  }
} else if (edits.size) {
  for (const file of edits.keys()) console.error("Needs formatting", file);
  console.error("Run make format and stage the changes.");
  process.exitCode = 1;
}
console.log("Checked formatting for", checked, "files.");

if (javascript.length) {
  const eslint = new ESLint({ globInputPaths: false });
  const results = await eslint.lintFiles(javascript);
  if (results.some((result) => result.errorCount || result.warningCount)) {
    console.error((await eslint.loadFormatter("stylish")).format(results));
    process.exitCode = 1;
  }
}
