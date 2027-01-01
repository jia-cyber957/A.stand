import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HTML_PATH = path.join(ROOT, "dist", "desktop.html");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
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

test("Wave 2 P1 static contracts: native React, <=500 line caps, forbidden elements absent", { timeout: 20_000 }, () => {
  const pageFiles = [
    "src/desktop-ui/react/pages/RolesPage.tsx",
    "src/desktop-ui/react/pages/SettingsPage.tsx",
    ...walk(path.join(ROOT, "src/desktop-ui/react/pages/roles")),
    ...walk(path.join(ROOT, "src/desktop-ui/react/pages/settings")),
  ].filter((f) => /\.(ts|tsx)$/.test(f));

  for (const file of pageFiles) {
    const src = fs.readFileSync(file, "utf8");
    const lines = src.split(/\r?\n/).length - (src.endsWith("\n") ? 1 : 0);
    assert.ok(lines <= 500, `${path.relative(ROOT, file)} has ${lines} lines (> 500)`);
    assert.ok(!src.includes("LegacyMarkup"), `${path.relative(ROOT, file)} must not reference LegacyMarkup`);
    assert.ok(!src.includes("https://") && !/<script[^>]+src\s*=/i.test(src), `${path.relative(ROOT, file)} must not reference external URLs`);
  }

  const rolesPage = read("src/desktop-ui/react/pages/RolesPage.tsx");
  const settingsPage = read("src/desktop-ui/react/pages/SettingsPage.tsx");
  assert.ok(!rolesPage.includes("renderRolesPage") && !settingsPage.includes("renderSettingsPage"), "no legacy HTML renderers imported");
  assert.ok(!settingsPage.includes("跟随系统"), "no Follow-system theme option in SettingsPage");
  assert.ok(!settingsPage.includes('"v2"') && !settingsPage.includes("'v2'"), "no v2 branding literal in version display");

  const rolesDir = fs.readdirSync(path.join(ROOT, "src/desktop-ui/react/pages/roles"))
    .map((name) => read(`src/desktop-ui/react/pages/roles/${name}`)).join("\n");
  for (const forbidden of ["①", "②", "③", "首选", "跟随系统"]) {
    assert.ok(!rolesDir.includes(forbidden), `Roles helpers must not contain ${forbidden}`);
  }
  assert.ok(rolesDir.includes('"entry:" + JSON.stringify(['), "canonical concurrency key formula present");
  assert.ok(settingsPage.includes("presets={[1, 2, 3, 4, 6]}"), "defaultEntryConcurrency pure-digit presets [1,2,3,4,6]");
  assert.ok(!read("src/desktop-ui/react/pages/settings/PricingCard.tsx").includes('disabled={mode === "raw"}'), "pricing inputs never disabled in raw mode");
});

function makeMockState() {
  const strategies = Array.from({ length: 6 }, (_, i) => ({
    id: `s${i + 1}`, name: `策略${i + 1}`, nameEn: `S${i + 1}`, description: `策略说明 ${i + 1}`, descriptionEn: `D${i + 1}`,
    prompt: "优先使用健康模型", wakeupMode: "batch", builtin: i < 3,
  }));
  const models = ["doubao:m1", "m3", "m4", "m5", "doubao:m9"].map((id) => ({
    id, name: `Model ${id}`, modelName: id, engine: "doubao", mode: "cli", modelNameRaw: id,
  }));
  return {
    settings: {
      enabled: true, lang: "zh", maxConcurrency: 12, defaultEntryConcurrency: 2,
      cliConcurrencyLimits: {}, activeStrategyId: "s1", smartStrategies: strategies,
      temporaryNote: "优先使用 T2", strategyRevision: 4, usageMode: "effective",
      silentCheckinMin: 5, longRunCheckinMin: 30, retentionDays: 30,
      autoFallbackOnLimit: true, memoryProtectionEnabled: false,
      allowWorktreeParallelWrite: false, allowHephaestusFullAccess: false, asyncBackgroundMode: true,
      inspectorEnabled: false, codexKeepOfficePlugins: false,
      apiFallbacks: { T1: "ch-model-1" },
      channels: [{
        id: "ch1", name: "本地渠道", baseUrl: "http://127.0.0.1:9999/v1", enabled: true,
        models: [{ id: "ch-model-1", modelName: "ChannelModelOne" }, { id: "ch-model-2", modelName: "ChannelModelTwo" }],
      }],
      models,
      roles: {
        oracle: { modelId: "doubao:m1", queue: ["doubao:m1", "dsh:m2", "m3", "m4", "m5"], queueTiers: { "doubao:m1": "T2" }, effort: "medium", customRules: "" },
        hephaestus: { modelId: "doubao:m1", queue: ["doubao:m1", "dsh:m2"], queueTiers: { "doubao:m1": "T2" }, effort: "high", customRules: "" },
      },
    },
    hardwareConcurrency: { recommended: 8, cpus: 16, totalMemGb: 32 },
    buildInfo: { display: "2.1.0 (be66f15 · build)" },
    cliModelWhitelist: {},
    cliAccountProfiles: { doubao: [{ id: "default", label: "主账号", enabled: true, isDefault: true }] },
    engines: { doubao: { installed: true, status: "ready", loggedIn: true }, codex: { installed: true, status: "ready", loggedIn: true } },
    cliSubModels: {}, codexModels: [],
    dshModels: [{ id: "dsh:m2", modelName: "dsh-m2", displayName: "DSH Model Two", authType: "account" }],
    cooldowns: {}, activeCooldowns: 0, accountCooldowns: [{ modelId: "m3", profileId: "default", kind: "circuit", failStreak: 3, reason: "quota", diagnostic: "HTTP 429 raw detail" }], activeJobs: [], sessions: [], clients: [], plugins: [], extensions: { items: [] },
    daemon: { host: "127.0.0.1", port: 3426, startedAt: 1700000000000 },
    domainVersions: { quotas: 1 },
  };
}

async function startMockServer() {
  const state = makeMockState();
  let pricing = {
    defaultCacheMultiplier: 0.1,
    models: [{ modelId: "doubao:m1", inputPer1M: 2, outputPer1M: 8, cacheReadPer1M: 0.2 }],
  };
  const log = { settings: [], syncs: [], clears: [], pricingGets: 0, pricingPuts: [], diag: [] };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://localhost");
    if (u.pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(": ok\n\n");
      return;
    }
    res.setHeader("Content-Type", u.pathname.startsWith("/api/") ? "application/json" : "text/html; charset=utf-8");
    if (u.pathname === "/api/state") return res.end(JSON.stringify(state));
    if (u.pathname === "/api/quotas") {
      return res.end(JSON.stringify({ ok: true, items: [{ engineId: "doubao", profileId: "default", inQueue: true, displayMode: "single_ring", windows: [{ windowDurationMins: 300, remainingPercent: 75 }] }] }));
    }
    if (u.pathname === "/api/system/paths") return res.end(JSON.stringify({ dataDir: "C:\\AstandData" }));
    if (u.pathname === "/api/pricing" && req.method === "GET") {
      log.pricingGets += 1;
      return res.end(JSON.stringify({ ok: true, ...pricing }));
    }
    if (u.pathname === "/api/pricing" && req.method === "PUT") {
      return collectBody(req, (body) => {
        const patch = JSON.parse(body || "{}");
        log.pricingPuts.push(patch);
        if (patch.defaultCacheMultiplier != null) pricing.defaultCacheMultiplier = patch.defaultCacheMultiplier;
        for (const [id, row] of Object.entries(patch.models || {})) {
          const list = pricing.models;
          const cur = list.find((r) => r.modelId === id) || { modelId: id };
          if (!list.includes(cur)) list.push(cur);
          Object.assign(cur, row);
        }
        res.end(JSON.stringify({ ok: true, pricing }));
      });
    }
    if (u.pathname === "/api/settings" && req.method === "POST") {
      return collectBody(req, (body) => {
        const patch = JSON.parse(body || "{}");
        log.settings.push(patch);
        if (patch.strategy?.op === "move") {
          const list = state.settings.smartStrategies;
          const idx = list.findIndex((s) => s.id === patch.strategy.id);
          if (idx >= 0) {
            const [item] = list.splice(idx, 1);
            const beforeIdx = patch.strategy.beforeId ? list.findIndex((s) => s.id === patch.strategy.beforeId) : -1;
            list.splice(beforeIdx >= 0 ? beforeIdx : list.length, 0, item);
          }
        }
        if (patch.cliConcurrencyLimits) {
          const clean = {};
          for (const [k, v] of Object.entries(patch.cliConcurrencyLimits)) if (v != null && v > 0) clean[k] = v;
          state.settings.cliConcurrencyLimits = clean;
        }
        for (const [k, v] of Object.entries(patch)) {
          if (k === "strategy" || k === "cliConcurrencyLimits") continue;
          if (k === "roles" && v) {
            for (const [r, rv] of Object.entries(v)) {
              state.settings.roles[r] = { ...state.settings.roles[r], ...rv, queueTiers: { ...(state.settings.roles[r]?.queueTiers || {}), ...(rv.queueTiers || {}) } };
            }
          } else if (k === "apiFallbacks") {
            state.settings.apiFallbacks = { ...state.settings.apiFallbacks, ...v };
          } else {
            state.settings[k] = v;
          }
        }
        state.settings.strategyRevision += 1;
        return res.end(JSON.stringify({ ok: true }));
      });
    }
    if (u.pathname === "/api/roles/sync-queue") {
      return collectBody(req, (body) => {
        const { fromRole } = JSON.parse(body || "{}");
        log.syncs.push({ fromRole });
        const toRole = fromRole === "oracle" ? "hephaestus" : "oracle";
        state.settings.roles[toRole] = JSON.parse(JSON.stringify(state.settings.roles[fromRole]));
        res.end(JSON.stringify({ ok: true, toRole, count: state.settings.roles[toRole].queue.length, state }));
      });
    }
    if (u.pathname === "/api/cooldowns/clear") {
      log.clears.push(true);
      state.accountCooldowns = [];
      return res.end(JSON.stringify({ ok: true, state }));
    }
    if (u.pathname === "/api/clear-logs") {
      log.clears.push("logs");
      return res.end(JSON.stringify({ ok: true }));
    }
    if (u.pathname === "/api/diagnostics/export") {
      log.diag.push("export");
      return res.end(JSON.stringify({ ok: true, fileName: "diag.zip", sizeBytes: 2048 }));
    }
    if (u.pathname === "/api/diagnostics/open-logs") {
      log.diag.push("open-logs");
      return res.end(JSON.stringify({ ok: true }));
    }
    if (u.pathname.startsWith("/api/")) return res.end(JSON.stringify({ ok: true }));
    return res.end(fs.readFileSync(HTML_PATH));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port, state, log };
}

function collectBody(req, cb) {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => cb(body));
}

async function connectCdp(profileDir, timeoutMs = 15_000) {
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
    target = list.find((item) => item.type === "page" && item.url.startsWith("http"));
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
    const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    assert.ok(!res.result?.exceptionDetails, `evaluate threw: ${JSON.stringify(res.result?.exceptionDetails)}`);
    return res.result?.result?.value;
  };
  const waitFor = async (expr, label) => {
    const end = Date.now() + 12_000;
    while (Date.now() < end) { if (await evalJs(expr)) return; await sleep(120); }
    const debug = await evalJs(`({ text: document.body.innerText.slice(0, 500) })`).catch(() => null);
    throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(debug)} exceptions=${exceptions.join(" | ")}`);
  };
  await send("Runtime.enable");
  await send("Page.enable");
  return { ws, send, evalJs, waitFor, exceptions };
}

const escPress = async (send) => {
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
};

test("Wave 2 P1 browser E2E: Roles concurrency, pickers, strategy overflow & Settings defaultEntryConcurrency/pricing raw", { timeout: 120_000, skip: !fs.existsSync(EDGE_PATH) }, async () => {
  assert.ok(fs.existsSync(HTML_PATH), "dist/desktop.html built before running E2E");
  const { server, port, state, log } = await startMockServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "astand-wave2-p1-edge-"));
  const { spawn } = await import("node:child_process");
  const child = spawn(EDGE_PATH, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--window-size=1440,1000", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    `http://127.0.0.1:${port}/?uiToken=p1-token`,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.resume();
  child.stderr.resume();
  let cdp = null;
  try {
    cdp = await connectCdp(profile);
    const { evalJs, send, waitFor } = cdp;
    await waitFor(`Boolean(document.querySelector('[data-react-roles-page]'))`, "native Roles page mount");

    // --- Strategy bar: top 5, 更多 (1) ▾ overflow, no concurrency chips ---
    assert.deepEqual(await evalJs(`(() => {
      const card = document.querySelector('.strategy-card');
      return {
        topCount: card.querySelectorAll('.strategy-pill-top').length,
        moreText: card.querySelector('.strategy-more > button')?.textContent.trim(),
        concPills: card.querySelectorAll('.conc-pill').length,
        desc: card.querySelector('.strategy-preview')?.textContent.trim(),
      };
    })()`), { topCount: 5, moreText: "更多 (1) ▾", concPills: 0, desc: "策略说明 1" });

    await evalJs(`document.querySelector('.strategy-more > button').click()`);
    await waitFor(`!document.getElementById('strategy-overflow').hidden`, "strategy overflow popover open");
    assert.ok(await evalJs(`Boolean(document.querySelector('[data-strategy-row="s6"]'))`));
    await escPress(send);
    await waitFor(`document.getElementById('strategy-overflow').hidden`, "Escape closes strategy overflow");

    await evalJs(`document.querySelector('.strategy-edit-btn').click()`);
    await waitFor(`Boolean(document.querySelector('.strategy-wake-box'))`, "StrategyModal native open");
    assert.equal(await evalJs(`document.querySelector('.overlay').innerText.includes('最大并发')`), false);
    await escPress(send);
    await waitFor(`!document.querySelector('.overlay')`, "StrategyModal closed via Escape");

    // Cross-slot pointer drag reorder via global strategy-bar PointerEvents -> POST strategy.move.
    const rects = await evalJs(`(() => {
      const a = document.querySelector('.strategy-pill-top[data-strategy="s1"]').getBoundingClientRect();
      const b = document.querySelector('.strategy-pill-top[data-strategy="s3"]').getBoundingClientRect();
      return { ax: a.left + a.width / 2, ay: a.top + a.height / 2, bx: b.left + b.width / 2, by: b.top + b.height / 2 };
    })()`);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: rects.ax, y: rects.ay, button: "left", buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 6; i++) {
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rects.ax + ((rects.bx - rects.ax) * i) / 6, y: rects.ay + ((rects.by - rects.ay) * i) / 6, button: "left", buttons: 1 });
      await sleep(30);
    }
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rects.bx, y: rects.by, button: "left", buttons: 0, clickCount: 1 });
    const dragDeadline = Date.now() + 5000;
    while (!log.settings.some((p) => p.strategy?.op === "move" && p.strategy.id === "s1") && Date.now() < dragDeadline) await sleep(100);
    const movePost = log.settings.find((p) => p.strategy?.op === "move" && p.strategy.id === "s1");
    assert.ok(movePost && typeof movePost.expectedStrategyRevision === "number", `strategy move POST with expectedStrategyRevision: ${JSON.stringify(movePost)}`);

    // --- Mid strip: note modal & API fallback picker ---
    assert.ok(await evalJs(`document.querySelector('.routing-strip').innerText.includes('临时小纸条')`));
    assert.equal(await evalJs(`document.querySelectorAll('.tier-trigger').length`), 3);
    await evalJs(`document.querySelector('[data-edit-note]').click()`);
    await waitFor(`Boolean(document.querySelector('.overlay textarea'))`, "RoutingNoteModal open");
    await escPress(send);
    await waitFor(`!document.querySelector('.overlay')`, "RoutingNoteModal closed via Escape");

    await evalJs(`document.querySelector('.tier-trigger[data-tier="T2"]').click()`);
    await waitFor(`Boolean(document.querySelector('.model-picker[data-model-picker="fallback"]'))`, "fallback picker open");
    await escPress(send);
    await waitFor(`!document.querySelector('.model-picker')`, "fallback picker closes on Escape");

    // --- Queue rows: pure number pills, 4+expand, no rank badges ---
    const initialRows = await evalJs(`({
      oracleRows: document.querySelectorAll('[data-role-card="oracle"] .queue-item-wrap[data-queue-row]').length,
      concTexts: [...document.querySelectorAll('.conc-pill')].map(b => b.textContent.trim()),
      bodyHasRank: /首选|①|②|③/.test(document.querySelector('.card-grid.two').innerText),
    })`);
    assert.equal(initialRows.oracleRows, 4);
    assert.ok(initialRows.concTexts.every((t) => /^\d+$/.test(t)), `pure digit conc pills: ${JSON.stringify(initialRows.concTexts)}`);
    assert.equal(initialRows.bodyHasRank, false);
    await evalJs(`document.querySelector('[data-expand-queue="oracle"]').click()`);
    await waitFor(`document.querySelectorAll('[data-role-card="oracle"] .queue-item-wrap[data-queue-row]').length === 5`, "expand shows 5 rows");

    // --- Cross-role shared concurrency: override in oracle reflects in hephaestus ---
    const canonical = 'entry:["","default","doubao:m1"]';
    const concExpr = (role) => `document.querySelector('[data-role-card="${role}"] [data-queue-row="doubao:m1"] .conc-pill').textContent.trim()`;
    assert.equal(await evalJs(concExpr("hephaestus")), "2");

    await evalJs(`document.querySelector('[data-role-card="oracle"] [data-queue-row="doubao:m1"] .conc-pill').click()`);
    await waitFor(`Boolean(document.querySelector('.conc-pop.open'))`, "concurrency popover open");
    assert.deepEqual(await evalJs(`[...document.querySelectorAll('.conc-pop.open .seg-row .seg-btn')].map(b => b.textContent.trim())`), ["1", "2", "3", "4", "6"]);
    await evalJs(`document.querySelector('.conc-pop.open [data-conc-preset="4"]').click()`);
    await waitFor(`${concExpr("hephaestus")} === "4" && ${concExpr("oracle")} === "4"`, "both roles show concurrency 4");
    await waitFor(`document.querySelectorAll('.conc-pop.open').length === 0`, "popover closed after select");
    assert.equal(state.settings.cliConcurrencyLimits[canonical], 4, "canonical override saved on mock server");

    // Custom 1-16 input via popover then reset via 恢复默认 (null override).
    await evalJs(`document.querySelector('[data-role-card="oracle"] [data-queue-row="doubao:m1"] .conc-pill').click()`);
    await waitFor(`Boolean(document.querySelector('.conc-pop.open'))`, "popover reopened");
    await evalJs(`(() => {
      const input = document.querySelector('.conc-pop.open [data-conc-custom]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '7');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await evalJs(`document.querySelector('.conc-pop.open [data-conc-custom]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await waitFor(`${concExpr("hephaestus")} === "7"`, "custom input 7 applied cross-role");

    await evalJs(`document.querySelector('[data-role-card="hephaestus"] [data-queue-row="doubao:m1"] .conc-pill').click()`);
    await waitFor(`Boolean(document.querySelector('.conc-pop.open'))`, "popover open for reset");
    await evalJs(`document.querySelector('.conc-pop.open [data-conc-reset]').click()`);
    await waitFor(`${concExpr("oracle")} === "2" && ${concExpr("hephaestus")} === "2"`, "恢复默认 reverts both roles to defaultEntryConcurrency");
    assert.equal(state.settings.cliConcurrencyLimits[canonical], undefined, "server override deleted via null");

    // Tier cycle T2 -> T3.
    await evalJs(`document.querySelector('[data-role-card="oracle"] [data-queue-row="doubao:m1"] .queue-tier').click()`);
    await waitFor(`document.querySelector('[data-role-card="oracle"] [data-queue-row="doubao:m1"] .queue-tier').textContent.includes('T3')`, "tier cycles T2 -> T3");

    // Add-fallback picker: search hides left CLI column, footer hint, adds model at default concurrency.
    await evalJs(`document.querySelector('[data-add-fallback="oracle"]').click()`);
    await waitFor(`Boolean(document.querySelector('.model-picker[data-model-picker="oracle"]'))`, "add picker open");
    assert.ok(await evalJs(`document.querySelector('.model-picker[data-model-picker="oracle"]').innerText.includes('勾选即按默认并发 2 入队')`));
    assert.ok(await evalJs(`document.querySelectorAll('.model-picker .picker-account-head').length > 0`), "account groups with quota heads");
    await evalJs(`(() => {
      const input = document.querySelector('.model-picker [data-picker-search]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'doubao:m9');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor(`!document.querySelector('.model-picker .cascade-left') && Boolean(document.querySelector('.model-picker [data-picker-model="doubao:m9"]'))`, "search hides left CLI column");
    await evalJs(`document.querySelector('.model-picker [data-picker-model="doubao:m9"]').click()`);
    await waitFor(`Boolean(document.querySelector('[data-queue-row$="doubao:m9"] .conc-pill'))`, "picked model added to oracle queue");
    assert.equal(await evalJs(`document.querySelector('[data-queue-row$="doubao:m9"] .conc-pill').textContent.trim()`), "2");
    await escPress(send);
    await waitFor(`!document.querySelector('.model-picker')`, "picker closes on Escape");

    // Cooldown banner, diagnostic fold & clear-cooldown API.
    await waitFor(`Boolean(document.querySelector('[data-queue-row="m3"] .role-cd-sub'))`, "cooldown banner rendered for m3");
    await evalJs(`document.querySelector('[data-queue-row="m3"] [data-clear-cooldown]').click()`);
    await waitFor(`!document.querySelector('[data-queue-row="m3"] .role-cd-sub')`, "cooldown banner cleared via API");
    assert.ok(log.clears.includes(true), "POST /api/cooldowns/clear called");

    // Reasoning effort + collapsible custom rules save.
    await evalJs(`document.querySelector('[data-role-card="oracle"] [data-role-effort="max"]').click()`);
    await waitFor(`document.querySelector('[data-role-card="oracle"] [data-role-effort="max"]').getAttribute('aria-pressed') === 'true'`, "effort max active");
    assert.equal(state.settings.roles.oracle.effort, "max");
    await evalJs(`document.querySelector('[data-toggle-rules="oracle"]').click()`);
    await waitFor(`Boolean(document.querySelector('[data-rules-textarea="oracle"]'))`, "rules textarea open");
    await evalJs(`(() => {
      const ta = document.querySelector('[data-rules-textarea="oracle"]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, 'Always review diffs');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await evalJs(`[...document.querySelectorAll('[data-role-card="oracle"] button')].find(b => b.textContent.includes('保存守则')).click()`);
    const rDeadline = Date.now() + 5000;
    while (state.settings.roles.oracle.customRules !== "Always review diffs" && Date.now() < rDeadline) await sleep(100);
    assert.equal(state.settings.roles.oracle.customRules, "Always review diffs", "custom rules persisted");

    // --- Settings page ---
    await evalJs(`[...document.querySelectorAll('.nav .nav-item')].find(b => b.textContent.includes('设置')).click()`);
    await waitFor(`Boolean(document.querySelector('[data-react-settings-page]'))`, "native Settings page mount");
    await waitFor(`document.querySelectorAll('[data-price-model]').length > 0`, "pricing catalog inputs mounted");

    const order = await evalJs(`(() => {
      const maxRow = document.querySelector('[data-setting-row="maxConcurrency"]');
      const defRow = document.querySelector('[data-setting-row="defaultEntryConcurrency"]');
      return {
        adjacent: maxRow.nextElementSibling === defRow,
        presets: [...defRow.querySelectorAll('[data-setting-preset]')].map(b => b.textContent.trim()),
        warn: Boolean(maxRow.querySelector('.setting-warn-hint')),
        pageHasSystem: document.querySelector('[data-react-settings-page]').innerText.includes('跟随系统'),
        build: document.querySelector('[data-build-version-row]').innerText,
      };
    })()`);
    assert.equal(order.adjacent, true, "单模型默认并发 immediately below 最大并发数");
    assert.deepEqual(order.presets, ["1", "2", "3", "4", "6"]);
    assert.equal(order.warn, true, "hardware over-recommendation warning shown");
    assert.equal(order.pageHasSystem, false, "no 跟随系统 in Settings");
    assert.ok(!order.build.includes("v2"), `build display has no v2: ${order.build}`);

    // Set per-entry override before changing default to prove overrides are preserved.
    state.settings.cliConcurrencyLimits = { 'entry:["","default","keep-me"]': 5 };
    await evalJs(`document.querySelector('[data-setting-preset="defaultEntryConcurrency"][data-value="4"]').click()`);
    await waitFor(`document.querySelector('[data-setting-row="defaultEntryConcurrency"] [data-setting-number]').value === '4'`, "defaultEntryConcurrency preset 4 applied");
    assert.equal(state.settings.defaultEntryConcurrency, 4);
    assert.equal(state.settings.cliConcurrencyLimits['entry:["","default","keep-me"]'], 5, "existing per-entry overrides untouched");

    await evalJs(`(() => {
      const input = document.querySelector('[data-setting-number="defaultEntryConcurrency"]');
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '9');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    const deadline = Date.now() + 5000;
    while (state.settings.defaultEntryConcurrency !== 9 && Date.now() < deadline) await sleep(100);
    assert.equal(state.settings.defaultEntryConcurrency, 9, "defaultEntryConcurrency custom input 9 persisted");

    // Switch usageMode to raw; multiplier + pricing inputs stay 100% opaque & editable.
    await evalJs(`document.querySelector('[data-usage-mode="raw"]').click()`);
    await waitFor(`document.querySelector('[data-usage-mode="raw"]').getAttribute('aria-pressed') === 'true'`, "usageMode switched to raw");
    assert.ok(log.pricingGets >= 1, "GET /api/pricing auto-loaded on mount");
    await evalJs(`(() => {
      const t = document.querySelector('.pricing-table'); t.open = true;
      for (const d of document.querySelectorAll('.pricing-cli')) d.open = true;
    })()`);
    const rawEditable = await evalJs(`(() => {
      const cell = document.querySelector('[data-price-model="doubao:m1"][data-price-field="input"]');
      const ratio = document.querySelector('[data-cache-multiplier-row] input');
      return { cellDisabled: cell.disabled, cellOpacity: getComputedStyle(cell).opacity, ratioDisabled: ratio.disabled, ratioOpacity: getComputedStyle(ratio).opacity };
    })()`);
    assert.deepEqual(rawEditable, { cellDisabled: false, cellOpacity: "1", ratioDisabled: false, ratioOpacity: "1" }, "pricing & multiplier 100% editable in raw mode");

    await evalJs(`(() => {
      const cell = document.querySelector('[data-price-model="doubao:m1"][data-price-field="input"]');
      cell.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(cell, '3.5');
      cell.dispatchEvent(new Event('input', { bubbles: true }));
      cell.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      cell.blur();
      cell.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    })()`);
    const pDeadline = Date.now() + 5000;
    while (!log.pricingPuts.some((p) => p.models?.["doubao:m1"]?.inputPer1M === 3.5) && Date.now() < pDeadline) await sleep(100);
    assert.ok(log.pricingPuts.some((p) => p.models?.["doubao:m1"]?.inputPer1M === 3.5), `PUT /api/pricing persisted edited price: ${JSON.stringify(log.pricingPuts)}`);

    // Theme light/dark only & clear-logs confirm modal & diagnostics.
    await evalJs(`document.querySelector('[data-set-theme="dark"]').click()`);
    await waitFor(`document.documentElement.dataset.theme === 'dark'`, "dark theme applied");
    await evalJs(`document.querySelector('[data-set-theme="light"]').click()`);
    await waitFor(`document.documentElement.dataset.theme === 'light'`, "light theme restored");
    // Sync role queue button posts fromRole to /api/roles/sync-queue.
    await evalJs(`[...document.querySelectorAll('.nav .nav-item')].find(b => b.textContent.includes('角色')).click()`);
    await waitFor(`Boolean(document.querySelector('[data-react-roles-page]'))`, "back on Roles page");
    await evalJs(`document.querySelector('[data-sync-role="oracle"]').click()`);
    const sDeadline = Date.now() + 5000;
    while (!log.syncs.length && Date.now() < sDeadline) await sleep(100);
    assert.deepEqual(log.syncs, [{ fromRole: "oracle" }], "sync-role-queue posts fromRole");

    await evalJs(`[...document.querySelectorAll('.nav .nav-item')].find(b => b.textContent.includes('设置')).click()`);
    await waitFor(`Boolean(document.querySelector('[data-react-settings-page]'))`, "back on Settings page");
    await evalJs(`document.querySelector('[data-diag-export]').click()`);
    await waitFor(`Boolean(document.querySelector('[data-diag-result]'))`, "diagnostics export result shown");
    await evalJs(`document.querySelector('[data-clear-logs]').click()`);
    await waitFor(`Boolean(document.querySelector('.overlay'))`, "clear logs confirm modal opens");
    await evalJs(`[...document.querySelectorAll('.overlay button')].find(b => b.classList.contains('danger')).click()`);
    const cDeadline = Date.now() + 5000;
    while (!log.clears.includes("logs") && Date.now() < cDeadline) await sleep(100);
    assert.ok(log.clears.includes("logs"), "confirm modal run posts POST /api/clear-logs");
    assert.deepEqual(cdp.exceptions, [], `no uncaught exceptions: ${cdp.exceptions.join("; ")}`);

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
