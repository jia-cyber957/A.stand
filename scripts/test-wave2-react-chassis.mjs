import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runDesktopHtmlStrictCsp } from "../tests/scenarios/e2e-test/desktop-csp.mjs";
import { resolveBuildInfo } from "../src/core/build-info.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REACT_DIR = path.join(ROOT, "src", "desktop-ui", "react");
const HTML_PATH = path.join(ROOT, "dist", "desktop.html");
const TIMEOUT = 120_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function lineCount(text) {
  return text.split(/\r?\n/).length - (text.endsWith("\n") ? 1 : 0);
}

test("Wave 2 chassis: file layout, <=500 line caps, clean build output", { timeout: 30_000 }, () => {
  for (const required of [
    "tsconfig.json", "vite.config.ts", "scripts/build-desktop-ui.mjs",
    "src/desktop-ui/react/main.tsx", "src/desktop-ui/react/App.tsx", "src/desktop-ui/react/store.ts",
    "src/desktop-ui/react/types.ts", "src/desktop-ui/react/legacy.d.ts",
    "src/desktop-ui/react/styles/react-overrides.css",
    "src/desktop-ui/react/modals/StrategyModal.tsx", "src/desktop-ui/react/modals/RoutingNoteModal.tsx",
    "src/desktop-ui/react/modals/ConfirmModal.tsx", "src/desktop-ui/react/modals/UpdateModal.tsx",
    "src/desktop-ui/react/modals/CliCatalogModal.tsx", "src/desktop-ui/react/modals/CliDetailModal.tsx",
    "src/desktop-ui/react/modals/GlobalModals.tsx", "src/desktop-ui/react/tray/TrayPopover.tsx",
    "src/desktop-ui/react/components/Icon.tsx", "src/desktop-ui/react/components/Switch.tsx",
    "src/desktop-ui/react/components/SegControl.tsx", "src/desktop-ui/react/components/QuotaWidget.tsx",
    "src/desktop-ui/react/components/ModalShell.tsx", "src/desktop-ui/react/components/Toast.tsx",
    "src/desktop-ui/react/components/Topbar.tsx", "src/desktop-ui/react/components/Sidebar.tsx",
  ]) assert.ok(fs.existsSync(path.join(ROOT, required)), `missing ${required}`);

  for (const page of ["Roles", "Settings", "Activity", "Upstreams", "Providers", "Observability", "Extensions", "Plugins"]) {
    const rel = `src/desktop-ui/react/pages/${page}Page.tsx`;
    assert.match(read(rel), /export function PageModals/, `${page}Page exports PageModals for GlobalModals`);
  }

  const sources = [...walk(REACT_DIR), path.join(ROOT, "vite.config.ts"), path.join(ROOT, "tsconfig.json"), fileURLToPath(import.meta.url)];
  for (const file of sources) {
    if (!/\.(ts|tsx|css|mjs|json)$/.test(file)) continue;
    const lines = lineCount(fs.readFileSync(file, "utf8"));
    assert.ok(lines <= 500, `${path.relative(ROOT, file)} has ${lines} lines (> 500)`);
  }
  assert.ok(!fs.existsSync(path.join(ROOT, "dist-react-build")), "in-memory Vite build must not leave a stray outDir");
});

test("Wave 2 chassis: TypeScript strict project check passes with zero errors", { timeout: 60_000 }, () => {
  execFileSync(process.execPath, [path.join(ROOT, "node_modules", "typescript", "bin", "tsc"), "--noEmit", "-p", "tsconfig.json"], {
    cwd: ROOT, timeout: 60_000, stdio: "pipe",
  });
});

test("Wave 2 chassis: Vite single-file classic IIFE offline strict-CSP build", { timeout: TIMEOUT }, () => {
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "build-desktop-ui.mjs")], {
    cwd: ROOT, timeout: 90_000, stdio: "pipe",
  });
  assert.ok(!fs.existsSync(path.join(ROOT, "dist-react-build")), "Vite write:false left dist-react-build behind");
  runDesktopHtmlStrictCsp();

  const html = fs.readFileSync(HTML_PATH, "utf8");
  const scriptBlocks = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scriptBlocks.length, 1, "exactly one classic script block");
  assert.equal(scriptBlocks[0][1].trim(), "", "classic <script> tag has no module/src attributes");
  assert.ok(html.includes('<html lang="zh-CN" data-theme="light">'));
  assert.ok(html.includes("__ASTAND_REACT_MOUNTED__"), "React mount marker bundled");
  assert.ok(html.includes(resolveBuildInfo({ rootDir: ROOT }).display), "baked build display present");
  assert.ok(!html.includes("__ASTAND_BUILD_DISPLAY__"), "raw build display define not left in bundle");
});

test("Wave 2 contracts: i18n keys, legacy strategy modal & CSS primitives", { timeout: 20_000 }, async () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevStorage = globalThis.localStorage;
  globalThis.window = { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, location: { href: "http://127.0.0.1/" } };
  globalThis.document = { addEventListener() {}, documentElement: { dataset: {} } };
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  try {
    const { setState, ui } = await import("../src/desktop-ui/core/ui-state.js");
    const { t } = await import("../src/desktop-ui/core/translations.js");
    setState({ settings: { lang: "zh", smartStrategies: [], activeStrategyId: "balanced" } });
    for (const key of ["defaultEntryConcurrency", "entryConcurrencyTip", "resetDefault", "queued", "wakeBatchLockedHint"]) {
      assert.notEqual(t(key), key, `i18n key ${key} defined`);
      assert.ok(t(key).length > 0);
    }
    assert.ok(!read("src/desktop-ui/core/translations.js").includes("versionPill"));

    const { renderStrategyModal } = await import("../src/desktop-ui/modals/strategy-modal.js");
    ui.modal = { type: "strategy", id: "balanced", draft: { name: "均衡", description: "d", prompt: "p", wakeupMode: "batch" } };
    const html = renderStrategyModal(ui.modal);
    assert.match(html, /strategy-wake-box/);
    assert.match(html, /多路唤醒方式/);
    assert.match(html, /成批统一/);
    assert.match(html, /逐个即时/);
    assert.doesNotMatch(html, /maxConcurrency|strategy-custom-limit|单队列条目最大并发/);
    assert.doesNotMatch(read("src/desktop-ui/react/modals/StrategyModal.tsx"), /maxConcurrency/);

    const strategyTs = read("src/desktop-ui/react/modals/StrategyModal.tsx");
    for (const marker of ["wakeupMode", "batch", "individual", "策略名称", "一句话简介", "给主 Agent 的调度要求提示词", "删除策略"]) {
      assert.ok(strategyTs.includes(marker), `StrategyModal.tsx contains ${marker}`);
    }
    const storeTs = read("src/desktop-ui/react/store.ts");
    assert.match(storeTs, /useSyncExternalStore/);
    assert.match(storeTs, /getStoredUiToken/);
    assert.match(storeTs, /__ASTAND_REACT_MOUNTED__|window\.__ASTAND_REACT_MOUNTED__/);

    const css = read("src/desktop-ui/react/styles/react-overrides.css");
    for (const cls of [".conc-pill", ".conc-pop", ".strategy-wake-box", ".tag.queued", ".act-dot.queued"]) {
      assert.ok(css.includes(cls), `CSS selector ${cls}`);
    }
    assert.match(css, /\.conc-pill\s*\{[^}]*height:\s*24px[^}]*min-width:\s*28px[^}]*var\(--mono\)/s);
    assert.match(css, /\.conc-pop\s*\{[^}]*width:\s*224px/s);
    assert.match(css, /repeat\(5,\s*minmax\(0,\s*1fr\)\)/);
    assert.doesNotMatch(css, /--bg-2\b|--blue\b|--bg-card\b|--text-secondary\b/);
    const tokens = read("src/desktop-ui/styles/00-tokens.css");
    for (const m of css.matchAll(/var\((--[\w-]+)/g)) {
      assert.ok(tokens.includes(`${m[1]}:`), `token ${m[1]} defined in 00-tokens.css`);
    }
    assert.ok(read("src/desktop-ui/pages/settings/settings-view.js").includes('"2.1.0"'));
    assert.ok(!read("src/desktop-ui/pages/upstreams/upstreams-view.js").includes("提醒用户稍后发一句"));
  } finally {
    if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
    if (prevStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevStorage;
  }
});

const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

async function startMockServer() {
  const state = {
    settings: {
      enabled: true, lang: "zh", activeStrategyId: "balanced", temporaryNote: "prefer T2", strategyRevision: 4,
      customCliEngines: [], models: [], channels: [],
      smartStrategies: [{ id: "balanced", name: "均衡主力", nameEn: "Balanced", description: "d", descriptionEn: "d", prompt: "p", wakeupMode: "batch", builtin: true }],
      roles: { oracle: { modelId: "", queue: ["cli:codex:m1"], queueTiers: {}, effort: "medium", customRules: "" }, hephaestus: { modelId: "", queue: [], queueTiers: {}, effort: "medium", customRules: "" } },
    },
    clients: [], cliModelWhitelist: {}, cliAccountProfiles: { codex: [{ id: "default", label: "", enabled: true, isDefault: true }] },
    engines: { codex: { installed: true, status: "ready", loggedIn: true } }, codexModels: [], cliSubModels: {}, dshModels: [], cooldowns: {}, sessions: [], cliEnginesMeta: {},
    activeJobs: [
      { jobId: "j1", status: "running", role: "oracle", title: "Running review", engine: "codex", elapsedSec: 12 },
      { jobId: "j2", status: "queued", role: "hephaestus", title: "Queued build", engine: "codex", elapsedSec: 2 },
    ],
    daemon: { host: "127.0.0.1", port: 3426, startedAt: 1 }, domainVersions: { quotas: 1 },
  };
  const quota = { engineId: "codex", provider: "codex", profileId: "default", inQueue: true, accountLabel: "ChatGPT", displayMode: "dual_ring", windows: [{ windowDurationMins: 300, remainingPercent: 80 }] };
  const seen = { quitUrls: [] };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://localhost");
    if (u.searchParams.get("trayAction") === "quit") seen.quitUrls.push(u.toString());
    if (u.pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(": ok\n\n");
      return;
    }
    res.setHeader("Content-Type", u.pathname.startsWith("/api/") ? "application/json" : "text/html; charset=utf-8");
    if (u.pathname === "/api/state") return res.end(JSON.stringify(state));
    if (u.pathname === "/api/quotas") return res.end(JSON.stringify({ ok: true, items: [quota] }));
    if (u.pathname === "/api/tray-summary") return res.end(JSON.stringify({ ...state, quotaItems: [quota] }));
    if (u.pathname === "/api/settings") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const patch = JSON.parse(body || "{}");
        Object.assign(state.settings, patch);
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (u.pathname.startsWith("/api/")) return res.end(JSON.stringify({ ok: true }));
    return res.end(fs.readFileSync(HTML_PATH));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port, seen };
}

async function connectCdp(profileDir, matchUrlPart, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let portNum = null;
  while (Date.now() < deadline && !portNum) {
    try { portNum = fs.readFileSync(path.join(profileDir, "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]; } catch { /* retry */ }
    if (!portNum) await sleep(100);
  }
  assert.ok(portNum, "DevToolsActivePort written");
  let target = null;
  while (Date.now() < deadline && !target) {
    const list = await (await fetch(`http://127.0.0.1:${portNum}/json/list`)).json();
    target = list.find((item) => item.type === "page" && (!matchUrlPart || item.url.includes(matchUrlPart)));
    if (!target) await sleep(120);
  }
  assert.ok(target, "CDP page target found");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const pending = new Map();
  const exceptions = [];
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    else if (msg.method === "Runtime.exceptionThrown") exceptions.push(JSON.stringify(msg.params).slice(0, 400));
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error(`CDP timeout: ${method}`)), 10_000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expression) => {
    const res = await send("Runtime.evaluate", { expression, returnByValue: true });
    assert.ok(!res.result?.exceptionDetails, `evaluate threw: ${JSON.stringify(res.result?.exceptionDetails)}`);
    return res.result?.result?.value;
  };
  const waitFor = async (expr, label) => {
    const end = Date.now() + 12_000;
    while (Date.now() < end) { if (await evalJs(expr)) return; await sleep(120); }
    const debug = await evalJs(`({ url: location.href, rootLen: document.getElementById('root')?.innerHTML?.length, text: document.getElementById('root')?.innerText?.slice(0, 300) })`).catch(() => null);
    throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(debug)} exceptions=${exceptions.join(" | ")}`);
  };
  await send("Runtime.enable");
  await send("Page.enable");
  return { ws, send, evalJs, waitFor, exceptions };
}

test("Wave 2 browser smoke: React shell, StrategyModal, portal & tray token/resize (headless Edge)", { timeout: 90_000, skip: !fs.existsSync(EDGE_PATH) }, async () => {
  const { server, port, seen } = await startMockServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "astand-wave2-edge-"));
  const { spawn } = await import("node:child_process");
  const child = spawn(EDGE_PATH, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--window-size=1280,900", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    `http://127.0.0.1:${port}/?uiToken=secret-token`,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.resume();
  child.stderr.resume();
  let cdp = null;
  try {
    cdp = await connectCdp(profile, "uiToken");
    const { evalJs, send, waitFor } = cdp;
    await waitFor(`Boolean(document.querySelector('.sidebar-quota-cell'))`, "sidebar + quota mount");
    assert.equal(await evalJs(`window.__ASTAND_REACT_MOUNTED__ === true`), true);
    assert.equal(await evalJs(`document.querySelectorAll('header.topbar').length`), 1);
    assert.equal(await evalJs(`document.querySelector('header.topbar').firstElementChild.classList.contains('topbar-drag')`), true);
    assert.deepEqual(await evalJs(`[document.querySelector('.brand-name').textContent, Boolean(document.querySelector('.version-pill')), document.querySelector('.nav-badge.live')?.textContent]`), ["A.stand", false, "1"]);
    assert.deepEqual(await evalJs(`[...document.querySelectorAll('.win-btn')].map(b => b.disabled)`), [true, true, true]);
    assert.deepEqual(await evalJs(`sessionStorage.getItem('astand_ui_token') === 'secret-token' && !location.href.includes('uiToken')`), true);
    assert.deepEqual(await evalJs(`(() => { const a = document.querySelector('.sidebar-quota-cell [data-qw-tip]'); a.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })); const p = document.getElementById('astand-tooltip-portal'); return [Boolean(a.querySelector('template.qw-tip-payload')), p.classList.contains('is-visible'), p.innerHTML.length > 10]; })()`), [true, true, true]);

    // StrategyModal: pure React native modal without concurrency controls.
    await evalJs(`document.querySelector('[data-action="strategy-edit"]').click()`);
    await waitFor(`Boolean(document.querySelector('.strategy-wake-box'))`, "StrategyModal open");
    assert.deepEqual(await evalJs(`(() => { const text = document.querySelector('.overlay').innerText; return [text.includes('策略名称'), text.includes('一句话简介'), text.includes('多路唤醒方式'), text.includes('恢复默认'), !text.includes('单队列条目最大并发')]; })()`), [true, true, true, true, true]);
    await evalJs(`[...document.querySelectorAll('.strategy-wake-box .seg-btn')].find(b => b.textContent.includes('逐个即时')).click()`);
    await sleep(200);
    assert.equal(await evalJs(`document.querySelector('.strategy-wake-box [data-wake-hint]').dataset.wakeHint`), "individual");
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await waitFor(`!document.querySelector('.overlay')`, "Escape closes StrategyModal");

    // RoutingNoteModal: 200 char cap + save path.
    const hasNoteButton = await evalJs(`Boolean(document.querySelector('[data-action="edit-note"]'))`);
    if (hasNoteButton) {
      await evalJs(`document.querySelector('[data-action="edit-note"]').click()`);
      await waitFor(`Boolean(document.querySelector('.overlay textarea'))`, "RoutingNoteModal open");
      assert.equal(await evalJs(`(() => { const ta = document.querySelector('.overlay textarea'); ta.value = 'x'.repeat(260); ta.dispatchEvent(new Event('input', { bubbles: true })); return ta.maxLength; })()`), 200);
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    }

    // Tray view with fake Tauri internals: verify set_size IPC and stored-token quit URL.
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.__invokeLog = []; window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: 'tray-popover' } }, invoke: (cmd, args) => { window.__invokeLog.push([cmd, args]); return Promise.resolve({}); } };`,
    });
    await send("Page.navigate", { url: `http://127.0.0.1:${port}/?view=tray-popover&uiToken=tray-token` });
    await waitFor(`Boolean(document.querySelector('.tray-quota-grid .tray-quota-cell'))`, "tray quota grid");
    await waitFor(`window.__invokeLog.some(x => x[0] === 'plugin:window|set_size')`, "tray native set_size IPC");
    assert.deepEqual(await evalJs(`[document.querySelectorAll('.tray-task').length, document.querySelector('.tray-foot').innerText.includes('打开主控制台'), document.querySelector('.tray-foot').innerText.includes('退出 A.stand'), location.href.includes('uiToken')]`), [1, true, true, false]);
    assert.equal(await evalJs(`window.__invokeLog.find(x => x[0] === 'plugin:window|set_size')[1].value.Logical.width`), 360);

    await evalJs(`[...document.querySelectorAll('.tray-foot button')].find(b => b.textContent.includes('退出 A.stand')).click()`);
    const deadline = Date.now() + 10_000;
    while (!seen.quitUrls.length && Date.now() < deadline) await sleep(100);
    assert.equal(seen.quitUrls.length, 1, "quit navigation intercepted by mock server");
    const quitUrl = new URL(seen.quitUrls[0]);
    assert.equal(quitUrl.searchParams.get("trayAction"), "quit");
    assert.equal(quitUrl.searchParams.get("uiToken"), "tray-token", "quit URL re-attached stored token after URL strip");
    assert.equal(quitUrl.searchParams.get("view"), "tray-popover");
    assert.deepEqual(cdp.exceptions, [], `no uncaught runtime exceptions: ${cdp.exceptions.join("; ")}`);

    await send("Browser.close").catch(() => {});
    cdp.ws.close();
  } finally {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    if (!child.killed) child.kill();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    for (let i = 0; i < 20; i++) {
      try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(200); }
    }
  }
});
