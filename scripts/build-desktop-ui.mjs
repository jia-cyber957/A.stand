#!/usr/bin/env node
/**
 * Build the A.stand desktop console into a single self-contained HTML file.
 *
 *   1. Bundle src/desktop-ui/react/main.tsx (+ React 19) with Vite 6 as one
 *      classic IIFE and one CSS asset, held in memory (`write: false`).
 *   2. Concatenate ordered styles/*.css fragments + Vite CSS and inline both
 *      into template.html.
 *   3. Assert strict offline CSP invariants, syntax-check the classic script,
 *      and write dist/desktop.html.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as viteBuild } from "vite";
import { formatBuildDisplay, resolveBuildInfo } from "../src/core/build-info.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.join(ROOT, "src", "desktop-ui");
const STYLES_DIR = path.join(SRC_DIR, "styles");
const DIST_DIR = path.join(ROOT, "dist");
const OUT_FILE = path.join(DIST_DIR, "desktop.html");

const CSS_PLACEHOLDER = "/*__INLINE_CSS__*/";
const JS_PLACEHOLDER = "/*__INLINE_JS__*/";

function fail(message) {
  throw new Error(`[build-desktop-ui] ${message}`);
}

function buildInfo() {
  const env = process.env;
  if (env.ASTAND_BUILD_VERSION !== undefined) {
    const info = {
      version: env.ASTAND_BUILD_VERSION || "",
      gitHash: env.ASTAND_BUILD_GIT_HASH || "",
      buildDate: env.ASTAND_BUILD_DATE || "",
      display: env.ASTAND_BUILD_DISPLAY || "",
    };
    if (!info.display) info.display = formatBuildDisplay(info);
    return info;
  }
  return resolveBuildInfo({ rootDir: ROOT });
}

function styleFragments() {
  const entries = fs.readdirSync(STYLES_DIR, { withFileTypes: true });
  const nested = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  if (nested.length) fail(`styles/ must stay flat; found subdirectory: ${nested.join(", ")}`);
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".css"))
    .map((entry) => entry.name)
    .sort();
  if (!files.length) fail(`no style fragments found in ${path.relative(ROOT, STYLES_DIR)}`);
  return files;
}

function readStyleBundle() {
  return styleFragments()
    .map((name) => fs.readFileSync(path.join(STYLES_DIR, name), "utf8"))
    .join("\n");
}

async function bundleReact() {
  const entryPoint = path.join(SRC_DIR, "react", "main.tsx");
  if (!fs.existsSync(entryPoint)) fail(`missing entry point: ${path.relative(ROOT, entryPoint)}`);
  const result = await viteBuild({
    configFile: path.join(ROOT, "vite.config.ts"),
    logLevel: "warn",
    build: { write: false },
  });
  const bundles = Array.isArray(result) ? result : [result];
  const jsParts = [];
  const cssParts = [];
  for (const bundle of bundles) {
    for (const item of bundle?.output || []) {
      if (item.type === "chunk" && item.isEntry) jsParts.push(item.code);
      else if (item.type === "asset" && item.fileName.toLowerCase().endsWith(".css")) {
        cssParts.push(String(item.source ?? ""));
      }
    }
  }
  const js = jsParts.join("\n").trim();
  if (!js) fail("Vite produced an empty IIFE bundle");
  if (/\bimport\s*\(/.test(js)) fail("IIFE bundle still contains dynamic import()");
  return { js, css: cssParts.join("\n") };
}

function checkScriptSyntax(jsCode) {
  const tmp = path.join(os.tmpdir(), `astand-ui-check-${process.pid}-${Date.now()}.js`);
  try {
    fs.writeFileSync(tmp, jsCode, "utf8");
    execFileSync(process.execPath, ["--check", tmp], { stdio: "pipe", timeout: 20_000 });
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

const startedAt = Date.now();
const info = buildInfo();
const reactBundle = await bundleReact();
const cssCode = `${readStyleBundle()}\n${reactBundle.css}`.trim();
const jsCode = reactBundle.js.replace(/<\/script/gi, "<\\/script");
if (/<\/script/i.test(jsCode)) fail("bundle still contains a literal </script sequence after escaping");
checkScriptSyntax(jsCode);

const template = fs.readFileSync(path.join(SRC_DIR, "template.html"), "utf8");
if (!template.includes(CSS_PLACEHOLDER)) fail(`template is missing ${CSS_PLACEHOLDER}`);
if (!template.includes(JS_PLACEHOLDER)) fail(`template is missing ${JS_PLACEHOLDER}`);

const html = template
  .replace(CSS_PLACEHOLDER, () => cssCode)
  .replace(JS_PLACEHOLDER, () => jsCode);

const problems = [];
if ((html.match(/<!doctype html>/gi) || []).length !== 1) problems.push("expected exactly 1 doctype");
if (!/^\s*<!doctype html>/i.test(html)) problems.push("doctype must be first");
if (!html.includes('<html lang="zh-CN" data-theme="light">')) problems.push("html lang/theme contract missing");
for (const marker of [CSS_PLACEHOLDER, JS_PLACEHOLDER, "__INLINE_CSS__", "__INLINE_JS__", "__ASTAND_BUILD_DISPLAY__"]) {
  if (html.includes(marker)) problems.push(`unreplaced marker remained: ${marker}`);
}
if (/<script[^>]*\btype\s*=\s*["']module["']/i.test(html)) problems.push('unexpected <script type="module">');
if (/<script[^>]+src\s*=/i.test(html)) problems.push("external <script src> found");
if (/<link[^>]+href\s*=/i.test(html)) problems.push("<link href> found (must be fully inline)");
if (/@import\s/i.test(cssCode)) problems.push("@import found in CSS");
if (/url\(\s*["']?https?:\/\//i.test(cssCode)) problems.push("external url() found in CSS");
if (!html.includes(info.display)) problems.push(`baked build display missing: ${info.display}`);

const countTag = (name) => (html.match(new RegExp(`<${name}\\b`, "gi")) || []).length;
const countClose = (name) => (html.match(new RegExp(`</${name}>`, "gi")) || []).length;
for (const tag of ["html", "head", "body"]) {
  if (countTag(tag) !== 1 || countClose(tag) !== 1) problems.push(`unbalanced <${tag}> tags`);
}
if ((template.match(/<script\b/gi) || []).length !== 1 || (template.match(/<style\b/gi) || []).length !== 1) {
  problems.push("template must own exactly one <script> and one <style> block");
}

if (problems.length) fail(`integrity check failed:\n - ${problems.join("\n - ")}`);

fs.mkdirSync(DIST_DIR, { recursive: true });
fs.writeFileSync(OUT_FILE, html, "utf8");

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
console.log(
  `[build-desktop-ui] wrote ${path.relative(ROOT, OUT_FILE)} — ${kb(Buffer.byteLength(html))} ` +
    `(css ${kb(Buffer.byteLength(cssCode))}, js ${kb(Buffer.byteLength(jsCode))}, ${Date.now() - startedAt}ms, Vite IIFE verified OK) — build ${info.display}`
);
