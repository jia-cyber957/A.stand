import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * #33 / #31 — shell-level regression guards.
 *
 * The console is a single-page document; the topbar must stay one 38px line with one `<header>`,
 * a native drag region and (in Tauri only) the Windows-style window controls. The tray popover
 * must no longer hard-code a 520px floor, and the daemon-hosted page must be allowed to use the
 * window plugin commands (remote capability).
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TIMEOUT = 5_000;

const read = (relative) => fs.readFileSync(path.join(ROOT, relative), "utf8");

// `ui-runtime` touches `window.matchMedia` at module scope; the render helper itself is pure.
globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};
const { renderTopbar } = await import("../src/desktop-ui/core/shell-view.js");

test("browser topbar: drag strip, tools, disabled window controls, no breadcrumb", { timeout: TIMEOUT }, () => {
  delete globalThis.window.__TAURI_INTERNALS__;
  const html = renderTopbar();
  assert.doesNotMatch(html, /<header/i, "shell-view must never nest a second header");
  assert.doesNotMatch(html, /crumb|breadcrumb/i, "breadcrumb row must stay gone");
  assert.match(html, /<div class="topbar-drag" data-tauri-drag-region aria-hidden="true"><\/div>/);
  assert.match(html, /data-action="check-updates"/);
  assert.match(html, /data-action="toggle-privacy-mask"/);
  assert.match(html, /data-action="set-lang"/);
  assert.match(html, /data-action="cycle-theme"/);
  // Layout parity is kept, but a browser has no native window: the controls are disabled and
  // `tauriWindowCall` silently no-ops (no navigation, no daemon shutdown).
  assert.match(html, /topbar-divider/);
  for (const action of ["win-minimize", "win-toggle-maximize", "win-hide"]) {
    assert.match(html, new RegExp(`data-action="${action}" disabled aria-disabled="true"`));
  }
  assert.match(html, /仅桌面客户端可用/);
});

test("Tauri topbar: tools, 1px divider and window controls outside the drag region", { timeout: TIMEOUT }, () => {
  globalThis.window.__TAURI_INTERNALS__ = {
    invoke: async () => {},
    metadata: { currentWindow: { label: "main" } },
  };
  const html = renderTopbar();
  assert.match(html, /topbar-divider/);
  const dragAt = html.indexOf("data-tauri-drag-region");
  assert.ok(dragAt >= 0);
  const dragEnd = html.indexOf("</div>", dragAt);
  for (const action of ["win-minimize", "win-toggle-maximize", "win-hide"]) {
    const at = html.indexOf(`data-action="${action}"`);
    assert.ok(at > dragEnd, `${action} must sit outside the drag region`);
  }
  assert.match(html, /class="win-btn close" data-action="win-hide"/);
  assert.match(html, /隐藏到系统托盘/);
  assert.doesNotMatch(html, /disabled aria-disabled/);
  assert.doesNotMatch(html, /仅桌面客户端可用/);
  delete globalThis.window.__TAURI_INTERNALS__;
});

test("app shell mounts exactly one topbar header", { timeout: TIMEOUT }, () => {
  const app = read("src/desktop-ui/app.js");
  assert.equal((app.match(/<header class="topbar"/g) || []).length, 1);
  assert.match(app, /case "win-minimize"/);
  assert.match(app, /case "win-toggle-maximize"/);
  assert.match(app, /case "win-hide"/);
  assert.match(app, /plugin:window\|\$\{command\}/);
  const shell = read("src/desktop-ui/core/shell-view.js")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(shell, /<header/);
});

test("activity task pane head is not a second header", { timeout: TIMEOUT }, () => {
  const pane = read("src/desktop-ui/pages/activity/pane-view.js")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(pane, /<header/i, "the activity detail pane must use a non-header element");
  assert.match(pane, /<div class="act-head">/);
  assert.doesNotMatch(pane, /<\/header>/i);
});

test("topbar CSS is one 38px line with edge-flush window controls", { timeout: TIMEOUT }, () => {
  const shell = read("src/desktop-ui/styles/01-shell.css");
  const canvas = read("src/desktop-ui/styles/02-main-canvas.css");
  assert.match(shell, /--topbar-h:\s*38px/);
  assert.match(canvas, /\.topbar\s*\{[^}]*height:\s*var\(--topbar-h,\s*38px\)/s);
  assert.match(canvas, /\.win-btn\s*\{/);
  assert.match(canvas, /\.win-btn\.close:hover\s*\{[^}]*var\(--red-soft\)/s);
  assert.doesNotMatch(canvas, /topbar-crumb|crumb-group|crumb-sep|crumb-current/);
});

test("tray popover no longer reserves a 520px empty band", { timeout: TIMEOUT }, () => {
  const rust = read("desktop/src-tauri/src/tray.rs");
  const css = read("src/desktop-ui/styles/34-tray-popover.css");
  const conf = JSON.parse(read("desktop/src-tauri/tauri.conf.json"));
  assert.match(rust, /const POPOVER_HEIGHT: f64 = 300\.0;/);
  assert.doesNotMatch(rust, /520\.0/);
  assert.doesNotMatch(css, /min\(520px/);
  assert.match(css, /html\[data-shell="browser"\] \.tray-popover\s*\{[^}]*min-height:\s*100vh/s);
  assert.match(rust, /fn content_height_payload_deserializes_as_a_logical_size/);
  const popover = conf.app.windows.find((window) => window.label === "tray-popover");
  assert.equal(popover.height, 300);
});

test("Tauri windows and remote console capability are wired", { timeout: TIMEOUT }, () => {
  const conf = JSON.parse(read("desktop/src-tauri/tauri.conf.json"));
  const main = conf.app.windows.find((window) => window.label === "main");
  assert.equal(main.decorations, false);
  const local = JSON.parse(read("desktop/src-tauri/capabilities/default.json"));
  // The daemon-hosted console is a remote origin for Tauri IPC; the drag region and window
  // controls only work if a remote capability grants exactly those window commands.
  const remote = JSON.parse(read("desktop/src-tauri/capabilities/remote-console.json"));
  assert.deepEqual(remote.remote.urls, ["http://127.0.0.1:3426", "http://localhost:3426"]);
  assert.equal(remote.local, false);
  assert.deepEqual(remote.windows, ["main", "tray-popover"]);
  const permissions = new Set([...local.permissions, ...remote.permissions]);
  for (const permission of [
    "core:window:allow-minimize",
    "core:window:allow-maximize",
    "core:window:allow-toggle-maximize",
    "core:window:allow-internal-toggle-maximize",
    "core:window:allow-hide",
    "core:window:allow-start-dragging",
    "core:window:allow-set-size",
  ]) {
    assert.ok(permissions.has(permission), `missing ${permission}`);
  }
  assert.ok(remote.permissions.includes("core:window:allow-start-dragging"));
  assert.ok(remote.permissions.includes("core:window:allow-set-size"));
});
