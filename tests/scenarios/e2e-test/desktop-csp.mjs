/**
 * Scenario: the offline strict-CSP guard for `dist/desktop.html`.
 *
 * The bundled desktop UI must stay fully offline (no external script/style/
 * image origin), must ship a strict CSP, and must not resurrect a retired v1
 * marker.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DESKTOP_HTML } from "../../fixtures/paths.mjs";

export function runDesktopHtmlStrictCsp() {
  assert.ok(fs.existsSync(DESKTOP_HTML), "dist/desktop.html missing — run npm run build first");
  const html = fs.readFileSync(DESKTOP_HTML, "utf8");

  const doctypeCount = (html.match(/<!doctype html>/gi) || []).length;
  assert.equal(doctypeCount, 1, `Expected exactly 1 doctype, found ${doctypeCount}`);
  assert.ok(!html.includes("/*__INLINE_JS__*/"), "Unreplaced JS placeholder!");
  assert.ok(!html.includes("/*__INLINE_CSS__*/"), "Unreplaced CSS placeholder!");
  assert.ok(!html.includes('<script type="module">'), 'Unexpected type="module" script tag!');

  const csp = html.match(/<meta[^>]+http-equiv="Content-Security-Policy"[^>]+content="([^"]+)"/i)?.[1] || "";
  assert.ok(csp, "dist/desktop.html must ship a Content-Security-Policy meta tag");
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'unsafe-inline'/);
  assert.match(csp, /style-src 'unsafe-inline'/);
  assert.match(csp, /base-uri 'none'/);
  assert.match(csp, /form-action 'none'/);
  assert.ok(!/script-src[^;]*https?:/i.test(csp), "CSP must never whitelist a remote script origin");
  assert.ok(!/style-src[^;]*https?:/i.test(csp), "CSP must never whitelist a remote style origin");

  const externalReferences = [
    [/<script\b[^>]*\bsrc\s*=\s*["']?(?:https?:)?\/\//i, "external <script src>"],
    [/<link\b[^>]*\bhref\s*=\s*["']?(?:https?:)?\/\//i, "external <link href>"],
    [/<img\b[^>]*\bsrc\s*=\s*["']?(?:https?:)?\/\//i, "external <img src>"],
    [/<iframe\b[^>]*\bsrc\s*=\s*["']?(?:https?:)?\/\//i, "external <iframe src>"],
    [/@import\s+(?:url\()?["']?(?:https?:)?\/\//i, "external CSS @import"],
    [/@font-face[\s\S]{0,400}?url\(\s*["']?(?:https?:)?\/\//i, "external @font-face url()"],
    [/(?:^|[^\w$.])url\(\s*["']?https?:\/\//i, "external CSS url()"],
  ];
  for (const [pattern, label] of externalReferences) {
    assert.ok(!pattern.test(html), `dist/desktop.html must stay fully offline: ${label}`);
  }

  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => match[1]);
  assert.ok(scripts.length >= 1, "Missing <script> block in dist/desktop.html");
  const jsBody = scripts.join("\n");
  assert.ok(jsBody.length > 5000, "Bundled desktop UI JS unexpectedly short");
  const styles = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((match) => match[1]);
  assert.ok(styles.length >= 1, "Missing <style> block in dist/desktop.html");
  assert.ok(styles.join("").length > 1000, "Inlined desktop UI CSS unexpectedly short");

  const tmpJs = path.join(os.tmpdir(), `ar-desktop-check-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(tmpJs, jsBody, "utf8");
  try {
    execFileSync(process.execPath, ["--check", tmpJs], { stdio: "pipe", timeout: 20_000 });
  } finally {
    fs.rmSync(tmpJs, { force: true });
  }

  for (const marker of [
    "agent_relay_ui_",
    "ui://agent-relay/console.html",
    "@modelcontextprotocol/ext-apps",
    "ar-boot-status",
    "dist/server.mjs",
  ]) {
    assert.ok(!html.includes(marker), `dist/desktop.html still references a retired v1 marker: ${marker}`);
  }

  console.log(`dist/desktop.html offline strict-CSP check PASSED (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB, 0 external references).`);
}
