import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

const PAGE_FILES = [
  "src/desktop-ui/react/pages/ProvidersPage.tsx",
  "src/desktop-ui/react/modals/CliCatalogModal.tsx",
  "src/desktop-ui/react/modals/CliDetailModal.tsx",
  "src/desktop-ui/react/pages/ObservabilityPage.tsx",
];

test("Wave 2 P3 static gates: native JSX only, <=500 lines, no LegacyMarkup or external URLs", { timeout: 20_000 }, () => {
  const allNew = [
    ...PAGE_FILES.map((f) => path.join(ROOT, f)),
    ...walkFiles(path.join(ROOT, "src/desktop-ui/react/pages/providers")),
    ...walkFiles(path.join(ROOT, "src/desktop-ui/react/pages/observability")),
    ...walkFiles(path.join(ROOT, "src/desktop-ui/react/modals/cli")),
  ];
  for (const file of allNew) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).length;
    assert.ok(lines <= 500, `${path.relative(ROOT, file)} has ${lines} lines (> 500)`);
  }
  for (const rel of PAGE_FILES) {
    const text = read(rel);
    assert.ok(!text.includes("LegacyMarkup"), `${rel} must not reference LegacyMarkup`);
    assert.ok(!/<a\b[^>]*href=["']https?:/i.test(text), `${rel} must not link external URLs`);
    assert.ok(!/https?:\/\//.test(text), `${rel} must not embed external http(s) URLs`);
  }
  assert.match(read(PAGE_FILES[0]), /export function PageModals/);
  assert.match(read(PAGE_FILES[0]), /modal\.type === "channel"/);
  assert.match(read("src/desktop-ui/react/pages/ObservabilityPage.tsx"), /export function PageModals[\s\S]*?return null;/);
  assert.ok(read("src/desktop-ui/react/pages/ProvidersPage.tsx").includes("bindPointerSort"));
  assert.ok(read("src/desktop-ui/react/modals/cli/CliAccountsSection.tsx").includes("bindPointerSort"));
  assert.ok(read("src/desktop-ui/react/modals/cli/AccountRow.tsx").includes("QuotaWidget"));
  assert.ok(read("src/desktop-ui/react/pages/providers/ProviderCard.tsx").includes("QuotaWidget"));
  const runsTsx = read("src/desktop-ui/react/pages/observability/RecentRuns.tsx");
  assert.ok(!/\b(?:task|perf|row)\.error\b/.test(runsTsx), "RecentRuns must never read raw task/perf/row error");
  assert.ok(runsTsx.includes("row.diag"), "RecentRuns expands redacted diag");
});

test("Wave 2 P3 pure helpers: 50 Monday-aligned heatmap weeks", { timeout: 20_000 }, async () => {
  const prevWindow = globalThis.window, prevDocument = globalThis.document;
  globalThis.window = { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, location: { href: "http://127.0.0.1/" } };
  globalThis.document = { addEventListener() {}, documentElement: { dataset: {} } };
  try {
    const { weekWindow, heatmapCells } = await import("../src/desktop-ui/pages/observability/obs-metrics.js");
    const heat = heatmapCells([], weekWindow(Date.now(), 50), "tokens", { defaultCacheRatio: 0.1, models: {} });
    assert.equal(heat.weeks, 50);
    assert.equal(heat.cells.length, 350);
  } finally {
    if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
  }
});

function makeMock() {
  const now = Date.now();
  const isoNow = new Date(now - 5 * 60_000).toISOString();
  const state = {
    settings: {
      enabled: true, lang: "zh", usageMode: "effective", activeStrategyId: "balanced", maxConcurrency: 4, defaultEntryConcurrency: 1,
      cliConcurrencyLimits: {}, customCliEngines: [], channels: [{
        id: "ch1", name: "MockAPI", providerId: "deepseek", baseUrl: "http://127.0.0.1:9/v1", maskedApiKey: "sk-••••abcd",
        hasApiKey: true, enabled: true, models: [{ id: "m-old", modelName: "m-old" }],
      }, { id: "dsh-ro", name: "DSH只读", providerId: "deepseek", source: "dsh", readOnly: true, baseUrl: "只读挂载", enabled: true, models: [{ id: "ds-1", modelName: "ds-1" }] }],
      models: [{ id: "cli:codex:gpt-5", modelName: "gpt-5", engine: "codex", mode: "cli" }],
      pricing: { defaultCacheMultiplier: 0.1, models: [] },
      smartStrategies: [{ id: "balanced", name: "均衡主力", nameEn: "Balanced", description: "d", descriptionEn: "d", prompt: "p", wakeupMode: "batch", builtin: true }],
      roles: {
        oracle: { modelId: "cli:codex:gpt-5", queue: ["cli:codex:gpt-5"], queueTiers: {}, effort: "medium", customRules: "" },
        hephaestus: { modelId: "", queue: [], queueTiers: {}, effort: "medium", customRules: "" },
      },
    },
    providers: [{ id: "deepseek", nameZh: "DeepSeek", nameEn: "DeepSeek", baseUrl: "http://127.0.0.1:9/v1", placeholderModel: "deepseek-chat" }],
    clients: [{ id: "c1", label: "Antigravity", customName: "", icon: "generic", connected: true, enabled: true, status: "connected", lastSeenAt: isoNow, callCount: 5 }],
    engines: {
      codex: { installed: true, status: "ready", loggedIn: true, version: "1.0.0", protocol: "native" },
      "deepseek-harness": { installed: true, status: "ready", loggedIn: true, protocol: "acp" },
      minimax: { installed: true, status: "ready", loggedIn: true },
      doubao: { installed: true, status: "ready", loggedIn: true },
      qoder: { installed: true, status: "ready", loggedIn: true },
      kimi: { installed: true, status: "unauthenticated", loggedIn: false },
    },
    cliEnginePresets: [{ id: "qwen", labelZh: "Qwen Code", labelEn: "Qwen Code", protocol: "headless", installCmd: "npm install -g qwen-code", inAppInstallable: true }],
    cliEnginesMeta: {
      codex: { labelZh: "OpenAI Codex", labelEn: "OpenAI Codex", protocol: "native", extensible: false },
      "deepseek-harness": { labelZh: "DeepSeek (dsh)", labelEn: "DeepSeek (dsh)", protocol: "acp", extensible: false },
      minimax: { labelZh: "MiniMax CLI", labelEn: "MiniMax CLI", extensible: true, dualRegion: true, regions: [{ id: "cn", labelZh: "标准版", labelEn: "Standard" }, { id: "global", labelZh: "国际版", labelEn: "Global" }] },
      doubao: { labelZh: "豆包 CLI", labelEn: "Doubao CLI", extensible: true },
      qoder: { labelZh: "Qoder 国际版", labelEn: "Qoder", extensible: true },
      kimi: { labelZh: "Kimi Code", labelEn: "Kimi Code", extensible: true },
    },
    cliAccounts: {
      codex: { loggedIn: true, status: "ready", email: "main@example.com", checkedAt: "2027-01-01T00:00:00Z" },
      "deepseek-harness": { loggedIn: true, status: "ready", checkedAt: "2027-01-01T00:00:00Z" },
      minimax: { loggedIn: true, status: "ready", checkedAt: "2027-01-01T00:00:00Z" },
      doubao: { loggedIn: true, status: "ready", checkedAt: "2027-01-01T00:00:00Z" },
      qoder: { loggedIn: true, status: "ready", checkedAt: "2027-01-01T00:00:00Z" },
      kimi: { loggedIn: false, status: "logged_out" },
    },
    cliAccountProfiles: {
      codex: [{ id: "default", enabled: true, isDefault: true, loggedIn: true, note: "主号" }, { id: "p2", enabled: true, label: "备用二", loggedIn: true }],
      "deepseek-harness": [{ id: "default", enabled: true, isDefault: true, loggedIn: true }],
      minimax: [{ id: "default", enabled: true, isDefault: true, loggedIn: true }],
      doubao: [{ id: "default", enabled: true, isDefault: true, loggedIn: true }],
      qoder: [{ id: "default", enabled: true, isDefault: true, loggedIn: true }],
    },
    codexModels: [{ id: "cli:codex:gpt-5", modelName: "gpt-5", displayName: "gpt-5" }],
    cliSubModels: {
      codex: [
        { id: "cli:codex:gpt-5", modelName: "gpt-5", displayName: "gpt-5", displayNameZh: "gpt-5" },
        { id: "hy4flash-free", modelName: "hy4flash-free", displayName: "Hy4 flash", displayNameZh: "Hy4 flash", cacheMultiplier: 0 },
        { id: "hy4flash", modelName: "hy4flash", displayName: "Hy4 flash", displayNameZh: "Hy4 flash", cacheMultiplier: 0.03 },
      ],
    },
    cliModelWhitelist: { codex: ["cli:codex:gpt-5", "hy4flash"] },
    accountCooldowns: [{ modelId: "cli:codex:gpt-5", profileId: "default", kind: "auth", reason: "account_auth_failed", diagnostic: "REDACTED_COOLDOWN_DIAG", untilMs: null }],
    cliLogins: {}, cliInstalls: {}, cooldowns: {}, sessions: [],
    dshChannels: [{ id: "dsh-ro", providerId: "deepseek", source: "dsh", readOnly: true, baseUrl: "", authType: "account", models: [{ id: "ds-1", modelName: "ds-1" }] }],
    dshModels: [{ id: "ds-1", modelName: "ds-1", name: "ds-1", authType: "account", providerId: "deepseek-account" }],
    processPool: { total: 4, limit: 4, active: 1, hotSticky: 2, warmRestorable: 1, coldDisposable: 1, watermark: { level: "green", freeGb: 6.5, freePct: 52 } },
    daemon: { host: "203.0.113.50", loopbackAddress: "203.0.113.50:3426", port: 3426, startedAt: 1 },
    domainVersions: { quotas: 1, jobs: 1 },
  };
  const quotaItems = [
    { engineId: "codex", provider: "codex", profileId: "default", inQueue: true, accountLabel: "main@example.com", displayMode: "dual_ring", windows: [{ windowDurationMins: 300, remainingPercent: 80 }, { windowDurationMins: 10080, remainingPercent: 90 }] },
    { engineId: "deepseek-harness", provider: "deepseek", profileId: "default", displayMode: "value_only", valueText: "¥42.8", windows: [{ remaining: 42.8, unit: "CNY" }] },
    { engineId: "minimax", provider: "minimax", profileId: "default", displayMode: "single_ring", windows: [{ windowDurationMins: 1440, remainingPercent: 66 }] },
    { engineId: "minimax", provider: "minimax", profileId: "p-global", source: "plugin", pluginId: "plg", displayMode: "single_ring", windows: [{ windowDurationMins: 1440, remainingPercent: 55 }] },
    { engineId: "doubao", provider: "doubao", profileId: "default", source: "plugin", pluginId: "plg2", displayMode: "single_ring", windows: [{ windowDurationMins: 1440, remainingPercent: 74 }] },
  ];
  const byDay = [];
  for (let i = 0; i < 60; i += 1) {
    const d = new Date(now - i * 86400000);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    byDay.push({ date: key, turns: (i % 5) + 1, reportedTurns: (i % 5) + 1, byModel: { "cli:codex:gpt-5": { engine: "codex", turns: 2, reportedTurns: 2, totalInputTokens: 50000 * ((i % 5) + 1), cachedInputTokens: 30000 * ((i % 5) + 1), outputTokens: 10000 } } });
  }
  const telemetry = {
    recent: [{ ts: new Date(now - 600_000).toISOString(), engine: "codex", modelId: "cli:codex:gpt-5", modelName: "gpt-5", role: "oracle", totalInputTokens: 248000, cachedInputTokens: 182000, outputTokens: 186000, cacheReported: true }],
    perf: { recent: [{ ts: isoNow, engine: "codex", modelName: "gpt-5.3", role: "oracle", status: "completed", elapsedMs: 840, firstActivityMs: 320, jobId: "job-ok" }] },
    byDay,
  };
  const jobs = [{ jobId: "job-err", engine: "codex", role: "hephaestus", modelName: "gpt-5", status: "failed", failureClass: "circuit", startedAt: now - 120_000, finishedAt: now - 60_000, diagnostic: "server-redacted-secret-DIAG", error: "RAW_UNSAFE_TASK_ERROR_LEAK" }];
  const seen = { calls: [], telemetry: 0, jobs: 0 };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const pathOnly = u.pathname;
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const parsed = body ? JSON.parse(body) : {};
      seen.calls.push({ method: req.method, path: pathOnly, body: parsed });
      if (pathOnly === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write(": ok\n\n");
        return;
      }
      res.setHeader("Content-Type", pathOnly.startsWith("/api/") ? "application/json" : "text/html; charset=utf-8");
      const send = (data) => res.end(JSON.stringify(data));
      if (pathOnly === "/api/state") return send({ ...state, codexRateLimits: {} });
      if (pathOnly === "/api/quotas") return send({ ok: true, items: quotaItems });
      if (pathOnly === "/api/telemetry") { seen.telemetry += 1; return send(telemetry); }
      if (pathOnly === "/api/jobs") { seen.jobs += 1; return send({ items: jobs, total: jobs.length }); }
      if (pathOnly === "/api/pricing") return send({ defaultCacheMultiplier: 0.1, models: [] });
      if (pathOnly === "/api/fetch-models" && req.method === "POST") return send({ ok: true, models: ["m-alpha", "m-beta"] });
      if (pathOnly === "/api/test-connection") return send({ ok: true, latencyMs: 35 });
      if (pathOnly === "/api/channels" && req.method === "POST") {
        state.settings.channels.push({ id: "ch-new", name: parsed.name || "New", providerId: parsed.providerId, baseUrl: parsed.baseUrl, enabled: true, models: (parsed.modelNames || []).map((id) => ({ id, modelName: id })) });
        return send({ ok: true, state });
      }
      if (pathOnly.match(/^\/api\/channels\/[^/]+\/enable$/) && req.method === "POST") {
        const ch = state.settings.channels.find((c) => c.id === pathOnly.split("/")[3]);
        if (ch) ch.enabled = parsed.enabled !== false;
        return send({ ok: true, state });
      }
      if (pathOnly === "/api/clear-logs") {
        telemetry.perf.recent = [];
        jobs.length = 0;
        return send({ ok: true });
      }
      if (pathOnly === "/api/cooldowns/clear") { state.accountCooldowns = []; return send({ ok: true }); }
      const accMatch = pathOnly.match(/^\/api\/cli-engines\/([^/]+)\/accounts$/);
      if (accMatch && req.method === "POST") {
        const eid = accMatch[1];
        const profile = { id: "p-new", enabled: true, label: "新账号", loggedIn: false };
        state.cliAccountProfiles[eid] = [...(state.cliAccountProfiles[eid] || []), profile];
        return send({ ok: true, profile, profiles: state.cliAccountProfiles[eid] });
      }
      if (accMatch && req.method === "GET") {
        const eid = accMatch[1];
        const profiles = (state.cliAccountProfiles[eid] || [{ id: "default", enabled: true }]).map((p) => ({
          ...p, loggedIn: eid !== "kimi", email: p.id === "default" ? "acct@example.com" : "", status: eid === "kimi" ? "logged_out" : "ready",
        }));
        return send({ ok: true, engineId: eid, supportsMultiAccountIsolation: true, profiles, account: state.cliAccounts[eid] });
      }
      const refreshMatch = pathOnly.match(/^\/api\/cli-engines\/([^/]+)\/models\/refresh$/);
      if (refreshMatch && req.method === "POST") {
        const nextSub = [...state.cliSubModels.codex, { id: "m-new-fresh", modelName: "fresh-model", displayName: "fresh-model", displayNameZh: "fresh-model" }];
        state.cliSubModels.codex = nextSub;
        return send({ ok: true, status: "updated", count: nextSub.length, engineId: "codex", state: { ...state } });
      }
      if (pathOnly.endsWith("/login/reopen")) return send({ ok: true });
      if (pathOnly.endsWith("/login/cancel")) { for (const k of Object.keys(state.cliLogins)) state.cliLogins[k].status = "cancelled"; return send({ ok: true, state }); }
      if (pathOnly.endsWith("/login") && req.method === "POST") {
        const eid = pathOnly.split("/")[3];
        state.cliLogins[eid] = { status: "waiting_browser", region: parsed.region, profileId: parsed.profileId || "default", authUrl: "http://127.0.0.1:PORT/auth-code", startedAt: Date.now() };
        return send({ ok: true, state, login: { mode: "browser", authUrl: "http://127.0.0.1:PORT/auth-code" } });
      }
      if (pathOnly.endsWith("/install/cancel")) { for (const k of Object.keys(state.cliInstalls)) state.cliInstalls[k] = { status: "cancelled" }; return send({ ok: true }); }
      if (pathOnly.endsWith("/install") && req.method === "POST") {
        const eid = pathOnly.split("/")[3];
        state.cliInstalls[eid] = { status: "running", percent: 42, mode: parsed.mode || "install", message: "下载中", startedAt: Date.now() };
        return send({ ok: true });
      }
      if (pathOnly.startsWith("/api/")) return send({ ok: true, state });
      return res.end(fs.readFileSync(HTML_PATH));
    });
  });
  return { server, seen };
}

async function connectCdp(profileDir) {
  const deadline = Date.now() + 15_000;
  let portNum = null;
  while (Date.now() < deadline && !portNum) {
    try { portNum = fs.readFileSync(path.join(profileDir, "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]; } catch { /* retry */ }
    if (!portNum) await sleep(100);
  }
  assert.ok(portNum, "DevToolsActivePort written");
  let target = null;
  while (Date.now() < deadline && !target) {
    const list = await (await fetch(`http://127.0.0.1:${portNum}/json/list`)).json();
    target = list.find((item) => item.type === "page");
    if (!target) await sleep(120);
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const pending = new Map();
  const exceptions = [];
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    else if (msg.method === "Runtime.exceptionThrown") exceptions.push(JSON.stringify(msg.params).slice(0, 500));
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error(`CDP timeout: ${method}`)), 10_000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expression) => {
    const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    assert.ok(!res.result?.exceptionDetails, `evaluate threw: ${JSON.stringify(res.result.exceptionDetails)}`);
    return res.result?.result?.value;
  };
  const waitFor = async (expr, label) => {
    const end = Date.now() + 12_000;
    while (Date.now() < end) { if (await evalJs(expr).catch(() => false)) return; await sleep(120); }
    const debug = await evalJs(`({ text: document.body.innerText.slice(0, 400) })`).catch(() => null);
    throw new Error(`Timed out: ${label} ${JSON.stringify(debug)} exceptions=${exceptions.join(" | ")}`);
  };
  await send("Runtime.enable");
  await send("Page.enable");
  return { ws, send, evalJs, waitFor, exceptions };
}

test("Wave 2 P3 browser E2E: Providers, ChannelForm, Catalog, Detail & Observability native React", { timeout: 120_000, skip: !fs.existsSync(EDGE_PATH) }, async () => {
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "build-desktop-ui.mjs")], { cwd: ROOT, timeout: 90_000, stdio: "pipe" });
  const { server, seen } = makeMock();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "astand-p3-edge-"));
  const { spawn } = await import("node:child_process");
  const child = spawn(EDGE_PATH, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--window-size=1440,1000", `--user-data-dir=${profile}`, "--remote-debugging-port=0", `http://127.0.0.1:${port}/?uiToken=tok`], { stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.resume();
  child.stderr.resume();
  let cdp = null;
  try {
    cdp = await connectCdp(profile);
    const { evalJs, waitFor, send } = cdp;
    await waitFor(`Boolean(document.querySelector('.sidebar .nav-item'))`, "sidebar mounted");
    const clickText = (sel, text) => `[...document.querySelectorAll(${JSON.stringify(sel)})].find(b => b.textContent.includes(${JSON.stringify(text)}))?.click()`;
    await evalJs(clickText(".nav-item", "模型供应商"));
    await waitFor(`document.querySelectorAll('.pv-card').length >= 5`, "providers cards rendered");

    // 1. Three dynamic zones + badges + dedupe + no grey placeholder circles on no-quota cards.
    const pv = await evalJs(`(() => {
      const q = document.querySelector('[data-pv-node="zone:queue"]');
      const s = document.querySelector('[data-pv-node="zone:signed"]');
      const so = document.querySelector('[data-pv-node="zone:signed-out"]');
      const nq = document.querySelector('.pv-card[data-quota="no"]');
      const badges = [...document.querySelectorAll('.pv-source-badge')].map(b => b.textContent);
      const qText = q?.innerText || '', sText = s?.innerText || '', soText = so?.innerText || '';
      return {
        queueCount: q?.querySelectorAll('.pv-card').length || 0, queueTitle: qText.slice(0, 20),
        codexInSigned: Boolean(s?.querySelector('[data-pv-node="card:codex"]')),
        codexInQueue: Boolean(q?.querySelector('[data-pv-node="card:codex"]')),
        hasDivider: (s?.querySelector('.pv-quota-divider')?.textContent || '').includes('以下已登录 · 无额度接口'),
        badges, noQuotaCircles: nq ? nq.querySelectorAll('.qw, .qw-circle').length : -1,
        noQuotaIcon36: nq?.querySelector('.pv-card-icon svg')?.getAttribute('width'),
        icon42: q?.querySelector('.pv-card[data-quota="yes"] .pv-card-icon svg')?.getAttribute('width'),
        signedOutHasPill: soText.includes('查看详情') && !soText.includes('0 个模型') && !soText.includes('默') && !soText.includes('#'),
        gridCols: getComputedStyle(document.querySelector('.pv-card-grid')).gridTemplateColumns.split(' ').length,
      };
    })()`);
    assert.equal(pv.queueCount, 1);
    assert.ok(pv.queueTitle.includes("队列在用"));
    assert.equal(pv.codexInQueue, true);
    assert.equal(pv.codexInSigned, false);
    assert.equal(pv.hasDivider, true);
    for (const b of ["原生", "原生+插件", "插件"]) assert.ok(pv.badges.includes(b), `badge ${b} present in ${pv.badges}`);
    assert.equal(pv.noQuotaCircles, 0);
    assert.equal(pv.noQuotaIcon36, "36");
    assert.equal(pv.icon42, "42");
    assert.equal(pv.signedOutHasPill, true);
    assert.equal(pv.gridCols, 3);

    // 2. Channel test / toggle + ChannelFormModal create flow.
    await evalJs(`document.querySelector('button[title="测试"]')?.click()`);
    await waitFor(`[...document.querySelectorAll('.channel-row-test')].some(x => x.textContent.includes('连接正常'))`, "channel test ok");
    await evalJs(`document.querySelector('.channel-row-actions .switch')?.click()`);
    for (let i = 0; i < 40 && !seen.calls.some((c) => c.path === "/api/channels/ch1/enable"); i++) await sleep(100);
    assert.ok(seen.calls.some((c) => c.path === "/api/channels/ch1/enable" && c.body.enabled === false), "POST /api/channels/:id/enable called");
    assert.equal(await evalJs(`document.querySelector('.channel-row.readonly .switch')?.disabled && document.querySelector('.channel-row.readonly .switch')?.classList.contains('on')`), true);

    await evalJs(clickText("button", "添加 API 渠道"));
    await waitFor(`Boolean(document.querySelector('.channel-form-modal'))`, "ChannelFormModal open");
    assert.equal(await evalJs(`document.querySelector('.channel-note')?.textContent.includes('DeepSeek (dsh)')`), true);
    const setInput = (sel, val) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(el, ${JSON.stringify(val)}); el.dispatchEvent(new Event('input', { bubbles: true })); })()`;
    await evalJs(setInput(".channel-form-modal input[placeholder*='接口'], .channel-form-modal input.mono", "http://127.0.0.1:9/v1"));
    await evalJs(`(() => { const ins = [...document.querySelectorAll('.channel-form-modal input')]; const key = ins.find(i => i.type === 'password'); const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(key, 'sk-test-key'); key.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await evalJs(clickText(".channel-form-modal button", "自动拉取模型"));
    await waitFor(`document.querySelectorAll('.channel-form-modal .model-option').length >= 2`, "fetched models options");
    await evalJs(setInput(".channel-form-modal .field-row input", "m-manual-added"));
    await evalJs(clickText(".channel-form-modal button", "加入"));
    await waitFor(`[...document.querySelectorAll('.channel-form-modal .model-option')].some(b => b.textContent.includes('m-manual-added'))`, "manual model added");
    await evalJs(clickText(".channel-form-modal button", "保存渠道"));
    await waitFor(`!document.querySelector('.channel-form-modal')`, "ChannelFormModal saved & closed");
    const savedCh = seen.calls.find((c) => c.path === "/api/channels" && c.method === "POST");
    assert.ok(savedCh && savedCh.body.modelNames.includes("m-alpha") && savedCh.body.modelNames.includes("m-manual-added"));

    // 3. CLI detail modal: accounts, auth status exclusivity, diag, whitelist disambiguation & refresh keeps dirty checks.
    await evalJs(`document.querySelector('[data-pv-node="card:codex"] .pv-card-top')?.click()`);
    await waitFor(`document.querySelectorAll('[data-cd-sec="accounts"] [data-cd-acc-row]').length >= 2`, "detail accounts rows");
    const authInfo = await evalJs(`(() => { const r = document.querySelector('[data-cd-acc-row="default"]'); return { status: r.querySelector('.status-pill')?.textContent, green: Boolean(r.querySelector('.status-pill.on')), relogin: [...r.querySelectorAll('button')].some(b => b.textContent.includes('重新登录')), pos: r.querySelector('.cd-acc-pos')?.textContent, widget: Boolean(r.querySelector('.qw')) }; })()`);
    assert.equal(authInfo.status.includes("鉴权失效"), true);
    assert.equal(authInfo.green, false);
    assert.equal(authInfo.relogin, true);
    assert.equal(authInfo.pos, "主");
    assert.equal(authInfo.widget, true);
    await evalJs(`[...document.querySelector('[data-cd-acc-row="default"]').querySelectorAll('button')].find(b => b.textContent.includes('查看原始报错'))?.click()`);
    await waitFor(`document.body.innerText.includes('REDACTED_COOLDOWN_DIAG')`, "cooldown redacted diagnostic visible");

    const modelCheck = await evalJs(`(() => { const pills = [...document.querySelectorAll('.cli-model-pill')].map(b => b.textContent); return { tabs: [...document.querySelectorAll('[data-cd-tab]')].map(b => b.textContent), labels: pills.filter(t => t.includes('Hy4 flash')) }; })()`);
    assert.ok(modelCheck.tabs.some((t) => t.includes("全部")) && modelCheck.tabs.some((t) => t.includes("已选")));
    assert.ok(modelCheck.labels.some((t) => t.includes("x0.00")) && modelCheck.labels.some((t) => t.includes("x0.03")), `dedupe labels ${modelCheck.labels}`);

    // Uncheck an initially-selected model (dirty), then refresh models -> dirty choice preserved + fresh model appears.
    await evalJs(`document.querySelector('.cli-model-pill[data-model="hy4flash"]')?.click()`);
    await evalJs(`document.querySelector('[data-cd-refresh-models]')?.click()`);
    await waitFor(`Boolean(document.querySelector('.cli-model-pill[data-model="m-new-fresh"]'))`, "refreshed model added");
    assert.equal(await evalJs(`document.querySelector('.cli-model-pill[data-model="hy4flash"]')?.getAttribute('aria-pressed')`), "false");
    await evalJs(clickText("button", "保存白名单"));
    await waitFor(`!document.querySelector('.cli-detail-modal')`, "detail closed after whitelist save");
    assert.ok(seen.calls.some((c) => c.path === "/api/cli-engines/codex/whitelist" && Array.isArray(c.body.modelIds) && !c.body.modelIds.includes("hy4flash")));

    // 4. Login region picker + browser login bars (minimax dual region).
    await evalJs(`document.querySelector('[data-pv-node="card:minimax"] .pv-card-top')?.click()`);
    await waitFor(`Boolean(document.querySelector('.cli-detail-modal'))`, "minimax detail open");
    // Toggle minimax account loggedIn false via unbind? Use 重新登录 only appears on auth fail; open add-profile region or simulate login through API helper via click on add account region picker.
    await evalJs(`document.querySelector('.cli-detail-add-btn')?.click()`);
    await waitFor(`Boolean(document.querySelector('.cli-detail-add-form'))`, "add account region picker");
    await evalJs(clickText(".cli-detail-add-form button", "国际版"));
    await evalJs(clickText(".cli-detail-add-form button", "创建并登录"));
    const loginDeadline = Date.now() + 6000;
    while (Date.now() < loginDeadline && !seen.calls.some((c) => c.path === "/api/cli-engines/minimax/login" && c.body.region === "global")) await sleep(120);
    assert.ok(seen.calls.some((c) => c.path === "/api/cli-engines/minimax/login" && c.body.region === "global"), "login called with global region");
    await evalJs(`document.querySelector('.modal-head .icon-btn')?.click()`);
    await waitFor(`!document.querySelector('.cli-detail-modal')`, "detail closed");

    // 5. CliCatalogModal: presets tab, install + cancel bar, custom tab ID validation & save.
    await evalJs(clickText("button", "添加 CLI"));
    await waitFor(`Boolean(document.querySelector('.cli-catalog-modal'))`, "catalog open");
    await evalJs(setInput(".cli-catalog-modal input[type=search]", "Qwen"));
    await waitFor(`document.querySelectorAll('.cli-preset-row').length === 1`, "catalog search filters presets");
    await evalJs(`document.querySelector('.cli-preset-row button')?.click()`);
    await waitFor(`Boolean(document.querySelector('[data-install-bar="qwen"]'))`, "install bar running");
    await evalJs(`document.querySelector('[data-install-bar="qwen"] button')?.click()`);
    await waitFor(`!document.querySelector('[data-install-bar="qwen"]')`, "install cancelled bar hidden");
    assert.ok(seen.calls.some((c) => c.path === "/api/cli-engines/qwen/install/cancel"));
    await evalJs(clickText(".cli-catalog-modal .seg-btn", "自定义"));
    await evalJs(setInput(".cli-catalog-modal input[placeholder='my-cli']", "Bad ID!"));
    await evalJs(clickText(".cli-catalog-modal button", "保存引擎"));
    await sleep(200);
    assert.ok(await evalJs(`document.querySelector('.cli-catalog-modal')?.textContent.includes('2-32 位小写字母')`));
    await evalJs(setInput(".cli-catalog-modal input[placeholder='my-cli']", "my-custom-cli"));
    await evalJs(setInput(".cli-catalog-modal input[placeholder*='自定义 CLI'], .cli-catalog-modal input[maxlength='60']", "My Agent CLI"));
    await evalJs(setInput(".cli-catalog-modal input[placeholder='mycli']", "mycli"));
    await evalJs(clickText(".cli-catalog-modal button", "保存引擎"));
    await waitFor(`!document.querySelector('.cli-catalog-modal')`, "custom CLI saved & modal closed");
    assert.ok(seen.calls.some((c) => c.path === "/api/cli-engines" && c.body.id === "my-custom-cli"));

    // 6. Observability page: lazy panel, 4 KPIs, 3-box chain loopback, 50-week heatmap, redacted diagnostic only.
    await evalJs(clickText(".nav-item", "观测"));
    await waitFor(`Boolean(document.querySelector('.obs-kpi-grid'))`, "observability KPI grid loaded");
    const obs = await evalJs(`(() => ({
      kpis: [...document.querySelectorAll('.obs-kpi-grid .kpi-card')].map(c => c.innerText.replace(/\\n/g, ' ')),
      flowBoxes: document.querySelectorAll('.obs-flow .obs-flow-box').length,
      addr: document.querySelector('.obs-hub-addr')?.textContent,
      hubText: document.querySelector('.obs-flow-hub')?.innerText || '',
      pool: Boolean(document.querySelector('.obs-pool-strip')),
      heatCols: getComputedStyle(document.querySelector('.obs-heat-grid')).gridTemplateColumns.split(' ').length,
      heatCells: document.querySelectorAll('.obs-heat-grid > .obs-heat-cell').length,
      legend: document.querySelectorAll('.obs-heat-legend .obs-heat-cell').length,
      runCols: document.querySelectorAll('.obs-run-head6 > span').length,
      engineRows: document.querySelectorAll('.obs-engine-row').length,
    }))()`);
    assert.equal(obs.kpis.length, 4);
    assert.ok(obs.kpis[0].includes("有效总消耗") && obs.kpis[0].includes("入") && obs.kpis[0].includes("出") && obs.kpis[0].includes("缓"));
    assert.ok(obs.kpis[1].includes("预估费用") && obs.kpis[1].includes("¥"));
    assert.ok(obs.kpis[2].includes("平均缓存命中率"));
    assert.ok(obs.kpis[3].includes("请求数") && obs.kpis[3].includes("切备") && obs.kpis[3].includes("报错"));
    assert.equal(obs.flowBoxes, 3);
    assert.equal(obs.addr, "127.0.0.1:3426");
    assert.ok(!obs.hubText.includes("203.0.113") && obs.pool);
    assert.equal(obs.heatCols, 50);
    assert.equal(obs.heatCells, 350);
    assert.equal(obs.legend, 5);
    assert.equal(obs.runCols, 6);
    assert.ok(seen.telemetry > 0 && seen.jobs > 0, "lazy panel fetched telemetry and jobs");

    // Redacted diagnostic expansion: click failed run row and assert raw task.error never enters DOM.
    await evalJs(`document.querySelector('.obs-run-row6.clickable')?.click()`);
    await waitFor(`Boolean(document.querySelector('.obs-run-diag'))`, "run diagnostic expanded");
    assert.equal(await evalJs(`document.querySelector('.obs-run-diag').textContent.includes('server-redacted-secret-DIAG')`), true);
    assert.equal(await evalJs(`document.documentElement.outerHTML.includes('RAW_UNSAFE_TASK_ERROR_LEAK') || document.body.innerText.includes('RAW_UNSAFE_TASK_ERROR_LEAK')`), false);

    // Heat mode toggle + custom range presets + clear logs confirm modal.
    await evalJs(`document.querySelector('.obs-heat .seg-btn[data-mode="cost"]')?.click()`);
    assert.equal(await evalJs(`document.querySelector('.obs-heat')?.dataset.heatMode`), "cost");
    await evalJs(`document.querySelector('.obs-range-bar .seg-btn[data-range="custom"]')?.click()`);
    await waitFor(`document.querySelectorAll('.obs-calendar input[type="datetime-local"]').length === 2`, "custom range datetime inputs");
    assert.ok(await evalJs(`['昨天','本月','上月','近90天'].every(x => [...document.querySelectorAll('.obs-calendar-presets button')].some(b => b.textContent === x))`));
    await evalJs(`document.querySelector('.obs-calendar-presets button')?.click()`);
    await evalJs(`document.querySelector('.obs-run-head6')?.parentElement.querySelector('.btn.danger')?.click()`);
    await waitFor(`Boolean(document.querySelector('.overlay'))`, "clear logs confirm modal");
    await evalJs(clickText(".overlay button", "清空日志"));
    const clearDeadline = Date.now() + 6000;
    while (Date.now() < clearDeadline && !seen.calls.some((c) => c.path === "/api/clear-logs" && c.method === "POST")) await sleep(100);
    assert.ok(seen.calls.some((c) => c.path === "/api/clear-logs" && c.method === "POST"));

    // Hub strategy pill navigates to Roles; Statistics settings navigates to Settings #settings-observability.
    await evalJs(`document.querySelector('.obs-policy-pill')?.click()`);
    await sleep(300);
    assert.ok(await evalJs(`[...document.querySelectorAll('.nav-item')].some(b => b.classList.contains('active') && b.textContent.includes('角色'))`));
    await evalJs(clickText(".nav-item", "观测"));
    await waitFor(`Boolean(document.querySelector('[data-action="obs-goto-pricing"]'))`, "back on observability");
    await evalJs(`document.querySelector('[data-action="obs-goto-pricing"]')?.click()`);
    await sleep(300);
    assert.equal(await evalJs(`location.hash`), "#settings-observability");

    assert.deepEqual(cdp.exceptions, [], `no uncaught exceptions: ${cdp.exceptions.join(" | ")}`);
    await send("Browser.close").catch(() => {});
  } finally {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    if (!child.killed) child.kill();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    for (let i = 0; i < 20; i++) {
      try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(150); }
    }
  }
});
