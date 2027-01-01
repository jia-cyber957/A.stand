import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HTML_PATH = path.join(ROOT, "dist", "desktop.html");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PAGE_DIR = path.join(ROOT, "src", "desktop-ui", "react", "pages");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function read(rel) { return fs.readFileSync(path.join(ROOT, rel), "utf8"); }
function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

test("Wave 2 Activity/Upstreams static gates: pure JSX, line caps, offline & copy contracts", { timeout: 30_000 }, () => {
  const act = read("src/desktop-ui/react/pages/ActivityPage.tsx");
  const up = read("src/desktop-ui/react/pages/UpstreamsPage.tsx");
  assert.doesNotMatch(act, /LegacyMarkup|renderPage\(/);
  assert.doesNotMatch(up, /LegacyMarkup|renderClientsPage|renderSetupModal|renderClientDrawer/);
  assert.match(act, /PageModals/);
  assert.doesNotMatch(read("src/desktop-ui/react/pages/activity/ActivityPane.tsx"), /<header\b/);

  const files = [act, up, ...walk(path.join(PAGE_DIR, "activity")), ...walk(path.join(PAGE_DIR, "upstreams"))]
    .filter((f) => /\.(ts|tsx)$/.test(f));
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split(/\r?\n/).length - (text.endsWith("\n") ? 1 : 0);
    assert.ok(lines <= 500, `${path.basename(file)} has ${lines} lines (>500)`);
    assert.doesNotMatch(text, /LegacyMarkup/, `${path.basename(file)} uses no LegacyMarkup`);
    assert.doesNotMatch(text, /https?:\/\/(?!127\.0\.0\.1|localhost)/i, `${path.basename(file)} has no external URLs`);
    assert.doesNotMatch(text, /提醒用户稍后发一句|发一句「继续」|发一句继续/, `${path.basename(file)} drops obsolete wake text`);
  }
});

async function startMockServer() {
  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 3600_000).toISOString();
  const clients = [
    { id: "c1", label: "Antigravity", iconKey: "antigravity", enabled: true, connected: true, lastSeenAt: nowIso, totalCalls: 12, leadTier: "strong", transport: "http" },
    { id: "c2", label: "Codex", iconKey: "codex", hasClientIcon: true, enabled: true, connected: false, lastSeenAt: oldIso, totalCalls: 3, leadTier: "normal", transport: "http" },
    { id: "c3", label: "Paused MCP", iconKey: "cursor", enabled: false, connected: false, lastSeenAt: oldIso, totalCalls: 5, leadTier: "strong", transport: "http" },
  ];
  const activeJobs = [
    { jobId: "j-run", status: "running", role: "oracle", title: "Running Codex review", engine: "codex", modelId: "cli:codex:internal", modelDisplayName: "GPT-5.2 Codex", resolvedModelName: "gpt-5.2-codex-2026-internal", cwd: "C:\\proj\\alpha", originCwd: "C:\\proj\\alpha", elapsedSec: 42, startedAt: nowIso, lastActivityAt: nowIso, sessionId: "sess-1", channelName: "OpenAI", fallbackChain: [{ fromEngine: "agy", toEngine: "codex", fromModelName: "Claude Sonnet 4.5", toModelName: "GPT-5.2 Codex", fromRawModelName: "claude-sonnet-4-5-raw", toRawModelName: "gpt-5.2-codex-2026-internal", reason: "429 quota", at: nowIso }] },
    { jobId: "j-q1", status: "queued", role: "hephaestus", title: "Queued Hephaestus build", engine: "agy", modelId: "cli:agy:internal", modelDisplayName: "Claude Sonnet 4.6", resolvedModelName: "internal-claude-4-6", queuePosition: 2, cwd: "C:\\proj\\alpha", originCwd: "C:\\proj\\alpha", elapsedSec: 3, startedAt: nowIso, lastActivityAt: nowIso },
    ...Array.from({ length: 4 }, (_, i) => ({ jobId: `j-active-${i}`, status: i % 2 ? "queued" : "running", role: "oracle", title: `Active job ${i}`, engine: "codex", modelDisplayName: "GPT-5.2 Codex", queuePosition: i + 3, cwd: `C:\\proj\\g${i}`, elapsedSec: 5, startedAt: nowIso })),
  ];
  const finished = Array.from({ length: 125 }, (_, i) => ({
    jobId: i === 0 ? "j-f1" : `j-h-${i}`, status: i === 0 ? "failed" : "completed", role: i % 2 ? "oracle" : "hephaestus",
    title: `History job ${i}`, engine: "codex", modelId: "cli:codex:internal", modelDisplayName: "GPT-5.2 Codex",
    cwd: i < 8 ? "C:\\proj\\alpha" : `C:\\proj\\other-${i % 4}`, originCwd: i < 8 ? "C:\\proj\\alpha" : `C:\\proj\\other-${i % 4}`,
    elapsedSec: 30 + i, startedAt: oldIso, lastActivityAt: new Date(Date.now() - (i + 10) * 60_000).toISOString(), finishedAt: oldIso,
  }));
  const state = {
    settings: { enabled: true, lang: "zh", activeStrategyId: "balanced", smartStrategies: [], roles: {}, retentionDays: 30 },
    clients, activeJobs, recentJobs: finished.slice(0, 20), interruptedJobs: [{ jobId: "j-int1", title: "Interrupted crashed job", status: "interrupted" }],
    daemon: { host: "127.0.0.1", port: 3426, startedAt: 12345 }, domainVersions: { jobs: 1, clients: 1 },
    engines: {}, sessions: [], cliAccountProfiles: {},
  };
  const detailFor = (jobId) => {
    const base = [...activeJobs, ...finished].find((j) => j.jobId === jobId) || { jobId, status: "completed", title: jobId };
    return {
      ...base, ok: undefined, prompt: "请审查以下改动并给出结构化结论。".repeat(24), supportsSteer: true,
      activities: [
        { id: "a1", kind: "thought", detail: "先分析上下文再执行" },
        { id: "a2", kind: "cmd", title: "node test.js", durationSec: 1.2, exitCode: 0, detail: "ok" },
        { id: "a3", kind: "output", detail: "中间结论 **加粗片段**" },
        ...(base.fallbackChain ? [{ id: "a4", kind: "fallback", summary: "模型故障切换已完成" }] : []),
      ],
      finalText: "## 审查结论\n\n最终 **加粗结果** 输出",
      ...(base.status === "failed" || base.jobId === "j-run" ? { diagnostic: "redacted diagnostic trace 123" } : {}),
    };
  };
  const hosts = [
    { id: "h-agy", label: "Antigravity", iconKey: "antigravity", status: "configured", installed: true },
    { id: "h-codex", label: "Codex", iconKey: "codex", status: "needs_update", installed: true },
    { id: "h-cursor", label: "Cursor", iconKey: "cursor", status: "conflict", installed: true, message: "已有非托管配置块" },
    { id: "h-claude", label: "Claude Code", iconKey: "claude-code", status: "not_configured", installed: true },
    { id: "h-wind", label: "Windsurf", iconKey: "windsurf", status: "not_installed", installed: false },
  ];
  const seen = { jobs: [], sessionActions: [], patches: [], posts: [], deletes: [], dismiss: [], icons: [], failNextLead: false, steerBodies: [] };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = {};
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; } catch { body = {}; }
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    const send = (code, obj) => { res.statusCode = code; res.end(JSON.stringify(obj)); };
    if (u.pathname === "/api/events") { res.statusCode = 200; res.setHeader("Content-Type", "text/event-stream"); return res.end(": ok\n\n"); }
    if (u.pathname === "/__fail-next-lead" && req.method === "POST") { seen.failNextLead = true; return send(200, { ok: true }); }
    if (u.pathname === "/api/state") return send(200, state);
    if (u.pathname === "/api/quotas") return send(200, { ok: true, items: [] });
    if (u.pathname === "/api/jobs") {
      const limit = Number(u.searchParams.get("limit") || 120);
      const offset = Number(u.searchParams.get("offset") || 0);
      seen.jobs.push(`${limit}:${offset}`);
      const items = finished.slice(offset, offset + limit);
      return send(200, { ok: true, items, hasMore: offset + limit < finished.length, limit, offset });
    }
    if (u.pathname.startsWith("/api/jobs/")) return send(200, { ok: true, job: detailFor(decodeURIComponent(u.pathname.split("/")[3])) });
    if (u.pathname === "/api/session-action") {
      seen.sessionActions.push(body);
      if (body.action === "steer") seen.steerBodies.push(body);
      return send(200, { ok: true, actionResult: { ok: true, steerMode: body.action === "steer" ? "native" : undefined } });
    }
    if (u.pathname === "/api/dismiss-interrupted") {
      seen.dismiss.push(body);
      state.interruptedJobs = body.jobId ? state.interruptedJobs.filter((j) => j.jobId !== body.jobId) : [];
      return send(200, { ok: true });
    }
    if (u.pathname === "/api/upstream-hosts") return send(200, { ok: true, hosts });
    const configureMatch = u.pathname.match(/^\/api\/upstream-hosts\/([^/]+)\/configure$/);
    if (configureMatch && req.method === "POST") {
      seen.posts.push({ path: u.pathname, body });
      if (configureMatch[1] === "h-codex") {
        hosts[1] = { ...hosts[1], status: "conflict", message: "Codex 配置存在非 A.stand 冲突项" };
        return send(409, { error: "Codex 配置存在非 A.stand 冲突项", host: hosts[1], fallbackRecommended: true });
      }
      return send(200, { ok: true, host: hosts.find((h) => h.id === configureMatch[1]) });
    }
    if (u.pathname === "/api/clients" && req.method === "POST") {
      seen.posts.push({ path: u.pathname, body });
      const created = { id: "c-new", label: "Codex", customName: "Codex Setup", iconKey: "codex", enabled: true, connected: false, totalCalls: 0, leadTier: "strong" };
      clients.push(created);
      return send(200, { ok: true, token: "tok-new-123456789", client: created, setup: { httpConfigJson: '{"mcpServers":{}}', stdioCommand: "node bridge.js", promptZh: "新接入 Prompt" } });
    }
    const iconMatch = u.pathname.match(/^\/api\/clients\/([^/]+)\/icon$/);
    if (iconMatch) {
      seen.icons.push(req.headers["x-astand-ui-token"] || "");
      res.statusCode = 200;
      res.setHeader("Content-Type", "image/svg+xml");
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>');
    }
    const setupMatch = u.pathname.match(/^\/api\/clients\/([^/]+)\/setup$/);
    if (setupMatch) {
      const id = decodeURIComponent(setupMatch[1]);
      return send(200, { ok: true, token: `tok-full-${id}-abcdef123456`, client: clients.find((c) => c.id === id), setup: {
        httpUrl: "http://127.0.0.1/mcp", promptZh: `接入 Prompt ${id}`, promptEn: `Prompt ${id}`,
        httpConfigJson: `{"url":"http://127.0.0.1/mcp/${id}"}`, stdioBridgeConfigJson: '{"command":"node"}', stdioCommand: "node bridge.js", disconnectPromptZh: "剥离",
      } });
    }
    const patchMatch = u.pathname.match(/^\/api\/clients\/([^/]+)$/);
    if (patchMatch && req.method === "PATCH") {
      const id = decodeURIComponent(patchMatch[1]);
      seen.patches.push({ id, body });
      const raw = clients.find((c) => c.id === id);
      if (raw && body.leadTier && seen.failNextLead) { seen.failNextLead = false; return send(500, { error: "模拟主脑档位写入失败" }); }
      if (raw && body.regenerateToken) return send(200, { ok: true, token: `tok-reset-${id}-99998888` });
      if (raw) Object.assign(raw, body);
      return send(200, { ok: true });
    }
    if (patchMatch && req.method === "DELETE") {
      seen.deletes.push(patchMatch[1]);
      const idx = clients.findIndex((c) => c.id === patchMatch[1]);
      if (idx >= 0) clients.splice(idx, 1);
      return send(200, { ok: true });
    }
    const removeMatch = u.pathname.match(/^\/api\/upstream-hosts\/([^/]+)\/remove$/);
    if (removeMatch && req.method === "POST") {
      seen.posts.push({ path: u.pathname, body });
      const idx = hosts.findIndex((h) => h.id === removeMatch[1]);
      if (idx >= 0) hosts[idx] = { ...hosts[idx], status: "not_configured" };
      return send(200, { ok: true, host: hosts[idx] });
    }
    if (u.pathname.startsWith("/api/")) return send(200, { ok: true });
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.end(fs.readFileSync(HTML_PATH));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port, seen, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }) };
}

async function connectCdp(profileDir, matchUrlPart, timeoutMs = 20_000) {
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
    target = list.find((item) => item.type === "page" && item.url.includes(matchUrlPart));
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
    const timer = setTimeout(() => reject(new Error(`CDP timeout: ${method}`)), 15_000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expression) => {
    const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    assert.ok(!res.result?.exceptionDetails, `evaluate threw: ${JSON.stringify(res.result?.exceptionDetails)}`);
    return res.result?.result?.value;
  };
  const waitFor = async (expr, label) => {
    const end = Date.now() + 15_000;
    while (Date.now() < end) { if (await evalJs(expr)) return; await sleep(120); }
    const debug = await evalJs(`({ url: location.href, text: document.getElementById('root')?.innerText?.slice(0, 400) })`).catch(() => null);
    throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(debug)} exceptions=${exceptions.join(" | ")}`);
  };
  const key = async (keyName, code, vk) => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: keyName, code, windowsVirtualKeyCode: vk });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: keyName, code, windowsVirtualKeyCode: vk });
  };
  await send("Runtime.enable");
  await send("Page.enable");
  return { ws, send, evalJs, waitFor, key, exceptions };
}

test("Wave 2 browser E2E: native ActivityPage + UpstreamsPage contracts (headless Edge)", {
  timeout: 150_000, skip: !fs.existsSync(EDGE_PATH),
}, async () => {
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "build-desktop-ui.mjs")], { cwd: ROOT, timeout: 90_000, stdio: "pipe" });
  const { server, port, seen, close } = await startMockServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "astand-wave2-au-"));
  const child = spawn(EDGE_PATH, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--window-size=1360,920", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    `http://127.0.0.1:${port}/?uiToken=wave2-token`,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.resume();
  child.stderr.resume();
  let cdp = null;
  try {
    cdp = await connectCdp(profile, "uiToken");
    const { evalJs, waitFor, key } = cdp;
    await waitFor(`Boolean(document.querySelector('.nav-item'))`, "shell nav");
    await evalJs(`[...document.querySelectorAll('.nav-item')].find(b => b.textContent.includes('已接上游')).click()`);

    // Upstreams page: client rows, disabled disclosure, host 5-state cards & icon fetch with token.
    await waitFor(`document.querySelectorAll('.client-row').length >= 3 && document.querySelectorAll('.host-row').length >= 4`, "client & host cards");
    assert.deepEqual(await evalJs(`(() => { const h = [...document.querySelectorAll('.hosts-card .hosts-list')].flatMap(l => [...l.querySelectorAll('.host-name')].map(e => e.parentElement.innerText)); return [h.some(x => x.includes('已配置')), h.some(x => x.includes('需更新')), h.some(x => x.includes('存在冲突')), h.some(x => x.includes('未配置')), document.querySelectorAll('.hosts-missing').length === 1]; })()`), [true, true, true, true, true]);
    await waitFor(`Boolean(document.querySelector('img[data-client-icon="c2"]'))`, "client icon loaded");
    assert.ok(seen.icons.includes("wave2-token"), "icon fetched with stored UI token");

    // Strong/normal lead tier toggle: optimistic switch, rollback on failure, never opens drawer.
    await evalJs(`document.querySelector('.client-row[data-client="c1"] .lead-tier-btn[data-tier="normal"]').click()`);
    await waitFor(`document.querySelector('.client-row[data-client="c1"] .lead-tier-btn[data-tier="normal"]').classList.contains('active')`, "optimistic normal tier");
    assert.equal(await evalJs(`!document.querySelector('.drawer-panel')`), true, "tier click did not open drawer");
    await fetch(`http://127.0.0.1:${port}/__fail-next-lead`, { method: "POST" });
    await evalJs(`document.querySelector('.client-row[data-client="c1"] .lead-tier-btn[data-tier="strong"]').click()`);
    await sleep(900);
    assert.deepEqual(await evalJs(`[document.querySelector('.client-row[data-client="c1"] .lead-tier-btn[data-tier="normal"]').classList.contains('active'), !document.querySelector('.drawer-panel')]`), [true, true]);

    // Enable switch does not open drawer either; row click opens ClientDrawer synced with card.
    await evalJs(`document.querySelector('.client-row[data-client="c1"] [role="switch"]').click()`);
    await sleep(300);
    assert.equal(await evalJs(`!document.querySelector('.drawer-panel')`), true, "switch click did not open drawer");
    await evalJs(`document.querySelector('.client-row[data-client="c1"] .client-name').click()`);
    await waitFor(`Boolean(document.querySelector('.drawer-panel'))`, "client drawer opens");
    assert.equal(await evalJs(`document.querySelector('.drawer-panel .lead-tier-btn.active').textContent.trim()`), "普通主脑");
    await evalJs(`document.querySelector('.drawer-panel .lead-tier-btn[data-tier="strong"]').click()`);
    await waitFor(`document.querySelector('.client-row[data-client="c1"] .lead-tier-btn[data-tier="strong"]').classList.contains('active')`, "drawer syncs outer card");

    // Rename, icon picker, token reveal/reset confirm.
    assert.equal(await evalJs(`document.querySelector('.drawer-panel input[maxlength="60"]').maxLength`), 60);
    await evalJs(`(() => { const el = document.querySelector('.drawer-panel input[maxlength="60"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '主脑工作台'); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await evalJs(`[...document.querySelectorAll('.drawer-panel button')].find(b => b.textContent.includes('保存名称')).click()`);
    await sleep(350);
    await evalJs(`document.querySelector('.drawer-panel .icon-choice[title="vscode"]').click()`);
    await sleep(350);
    assert.ok(seen.patches.some((p) => p.body.customName === "主脑工作台"), "rename PATCH sent");
    assert.ok(seen.patches.some((p) => p.body.customIconKey === "vscode"), "icon PATCH sent");

    await evalJs(`document.querySelector('.drawer-panel details.credential-details').open = true`);
    await waitFor(`Boolean(document.querySelector('.credential-token'))`, "token row visible");
    await evalJs(`[...document.querySelectorAll('.drawer-panel button')].find(b => b.textContent.trim() === '显示凭证').click()`);
    await sleep(250);
    assert.ok(String(await evalJs(`document.querySelector('.credential-token').textContent`)).includes("tok-full-c1-"), "token revealed");
    await evalJs(`[...document.querySelectorAll('.drawer-panel button')].find(b => b.textContent.includes('重置连接凭证')).click()`);
    await waitFor(`Boolean(document.querySelector('.modal.narrow'))`, "reset confirm modal");
    await evalJs(`document.querySelector('.modal.narrow .btn.danger').click()`);
    await waitFor(`Boolean(document.querySelector('.drawer-panel .credential-token') && document.querySelector('.credential-token').textContent.includes('tok-reset-c1-'))`, "token reset confirmed");

    // Delete flow opens confirmation and DELETEs client on confirm (then cancel check via Escape).
    await evalJs(`document.querySelector('.danger-zone .btn.danger').click()`);
    await waitFor(`Boolean(document.querySelector('.modal.narrow'))`, "delete confirm modal");
    await key("Escape", "Escape", 27);
    await waitFor(`!document.querySelector('.modal.narrow')`, "delete confirm cancelled");

    // Setup modal: quick host bar, 3 tabs, copy text, Codex updated note (no obsolete continue text).
    await evalJs(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('接入新上游') && b.closest('.clients-toolbar')).click()`);
    await waitFor(`Boolean(document.querySelector('.modal.wide .hosts-quick'))`, "setup modal + host strip");
    assert.deepEqual(await evalJs(`(() => { const m = document.querySelector('.modal.wide'); const tabs = [...m.querySelectorAll('[role="tab"]')].map(t => t.textContent.trim()); return [tabs.length, tabs.some(t => t.includes('AI 接入 Prompt')), tabs.some(t => t.includes('HTTP JSON')), tabs.some(t => t.includes('stdio 传话桥')), m.innerText.includes('agent_relay_poll'), !m.innerText.includes('发一句')]; })()`), [3, true, true, true, true, true]);
    await evalJs(`[...document.querySelectorAll('.modal.wide [role="tab"]')].find(t => t.textContent.includes('HTTP JSON')).click()`);
    assert.ok(String(await evalJs(`document.querySelector('.modal.wide .prompt-box').textContent`)).includes("mcpServers"));
    await evalJs(`[...document.querySelectorAll('.modal.wide [role="tab"]')].find(t => t.textContent.includes('stdio')).click()`);
    assert.ok(String(await evalJs(`document.querySelector('.modal.wide .prompt-box').textContent`)).includes("bridge"));
    await key("Escape", "Escape", 27);
    await waitFor(`!document.querySelector('.modal.wide')`, "setup modal closed");

    // Host 409 conflict: never overwrites, shows role=alert with Prompt fallback button -> opens prompt tab.
    await evalJs(`document.querySelector('.host-row[data-host-row="h-codex"] .host-configure-btn').click()`);
    await waitFor(`Boolean(document.querySelector('.host-row[data-host-row="h-codex"] [role="alert"]'))`, "409 conflict alert");
    assert.ok(seen.posts.some((p) => p.path === "/api/upstream-hosts/h-codex/configure" && p.body.transport === "http"));
    await evalJs(`document.querySelector('.host-row[data-host-row="h-codex"] .host-prompt-fallback-btn').click()`);
    await waitFor(`Boolean(document.querySelector('.modal.wide [role="tab"][aria-selected="true"]') && document.querySelector('.modal.wide [role="tab"][aria-selected="true"]').textContent.includes('AI 接入 Prompt'))`, "fallback opens prompt tab");
    await key("Escape", "Escape", 27);
    await waitFor(`!document.querySelector('.overlay')`, "modals closed");

    // Safe host removal confirm -> revokeClient:true, and client delete confirm -> DELETE.
    await evalJs(`[...document.querySelectorAll('.host-row[data-host-row="h-agy"] button')].find(b => b.textContent.includes('安全剥离')).click()`);
    await waitFor(`Boolean(document.querySelector('.modal.narrow'))`, "remove host confirm");
    await evalJs(`document.querySelector('.modal.narrow .btn.danger').click()`);
    await sleep(400);
    assert.ok(seen.posts.some((p) => p.path === "/api/upstream-hosts/h-agy/remove" && p.body.revokeClient === true), "host remove sends revokeClient:true");
    await evalJs(`document.querySelector('.client-row[data-client="c3"] .client-name').click()`);
    await waitFor(`Boolean(document.querySelector('.drawer-panel'))`, "c3 drawer open");
    await evalJs(`document.querySelector('.danger-zone .btn.danger').click()`);
    await waitFor(`Boolean(document.querySelector('.modal.narrow'))`, "c3 delete confirm");
    await evalJs(`document.querySelector('.modal.narrow .btn.danger').click()`);
    await waitFor(`!document.querySelector('.drawer-panel') && !document.querySelector('.client-row[data-client="c3"]')`, "c3 deleted and drawer closed");
    assert.ok(seen.deletes.includes("c3"), "DELETE /api/clients/c3 sent");

    // Activity page: queued in pinned + groups, model display name + raw hover, sticky groups, fold rules.
    await evalJs(`[...document.querySelectorAll('.nav-item')].find(b => b.textContent.includes('实时任务')).click()`);
    await waitFor(`Boolean(document.querySelector('.act-shell .act-pane div.act-head'))`, "activity master-detail mount");
    assert.deepEqual(await evalJs(`(() => { return [document.querySelectorAll('.act-rail-head .seg-btn').length, !document.querySelector('header.act-head'), document.querySelectorAll('.act-pin-sec .act-item.queued').length > 0, Boolean(document.querySelector('.act-pin-sec .act-dot.queued')), Boolean(document.querySelector('.act-pin-sec .tag.queued')), document.querySelector('.act-pin-sec').innerText.includes('排队 #2'), getComputedStyle(document.querySelector('.act-group-head')).position, getComputedStyle(document.querySelector('.act-group-head')).top]; })()`), [2, true, true, true, true, true, "sticky", "0px"]);
    assert.ok(seen.jobs.some((x) => x === "120:0"), "history lazy-loaded with limit=120&offset=0");

    // Load more history pages by offset (step 120).
    await evalJs(`document.querySelector('.act-foot-more')?.click()`);
    await sleep(600);
    assert.ok(seen.jobs.some((x) => x === "120:120"), `history second page offset=120 requested: ${seen.jobs.join(",")}`);

    const foldBefore = await evalJs(`(() => { const head = [...document.querySelectorAll('.act-group-head')].find(h => h.querySelector('.act-group-name')?.textContent === 'alpha'); const block = head.closest('.act-group-block'); const count = block.querySelectorAll('.act-group-body .act-item').length; const more = [...block.querySelectorAll('.act-more-btn')].find(b => b.textContent.includes('展开其余') && b.textContent.includes('条')); const label = more?.textContent.trim() || ''; more?.click(); return [count, label, head.getAttribute('aria-expanded')]; })()`);
    assert.deepEqual(foldBefore, [5, "展开其余 5 条 ▾", "true"]);
    await waitFor(`(() => { const head = [...document.querySelectorAll('.act-group-head')].find(h => h.querySelector('.act-group-name')?.textContent === 'alpha'); return head.closest('.act-group-block').querySelectorAll('.act-group-body .act-item').length === 10; })()`, "alpha history unfolded to 8 + 2 live");
    // Group header collapse/expand click.
    await evalJs(`[...document.querySelectorAll('.act-group-head')].find(h => h.querySelector('.act-group-name')?.textContent === 'alpha').click()`);
    await sleep(200);
    assert.equal(await evalJs(`[...document.querySelectorAll('.act-group-head')].find(h => h.querySelector('.act-group-name')?.textContent === 'alpha').getAttribute('aria-expanded')`), "false");

    // Select queued job j-q1: detail badge queued + position + stop cancels via session-action.
    await evalJs(`document.querySelector('.act-item[data-job="j-q1"]').click()`);
    await waitFor(`Boolean(document.querySelector('div.act-head .tag.queued') && document.querySelector('div.act-head .act-stop-btn'))`, "queued detail header");
    assert.ok(String(await evalJs(`document.querySelector('div.act-head').innerText`)).includes("排队 #2"));
    await evalJs(`document.querySelector('.act-stop-btn').click()`);
    await sleep(400);
    assert.ok(seen.sessionActions.some((x) => x.action === "interrupt" && x.jobId === "j-q1"), "queued cancel sent interrupt");

    // Select running j-run: model display + raw hover title, fallback ledger, IME-safe steer, copy/fold/jump.
    await evalJs(`document.querySelector('.act-item[data-job="j-run"]').click()`);
    await waitFor(`document.querySelector('.act-head-model')?.textContent === 'GPT-5.2 Codex' && document.querySelector('.act-head-model')?.getAttribute('title') === 'gpt-5.2-codex-2026-internal'`, "real model display + raw hover");
    assert.ok(await evalJs(`Boolean(document.querySelector('.act-engine-swap'))`), "engine swap avatar badge");
    assert.deepEqual(await evalJs(`(() => { const d = document.querySelector('details.act-diagnostic'); if (!d) return [false, false]; d.open = true; return [true, d.innerText.includes('redacted diagnostic trace')]; })()`), [true, true]);
    assert.deepEqual(await evalJs(`(() => { const d = document.querySelector('details.act-fallback'); if (!d) return [false]; d.open = true; const text = d.innerText; return [text.includes('Claude Sonnet 4.5') && text.includes('GPT-5.2 Codex'), Boolean(d.querySelector('[title="claude-sonnet-4-5-raw"]')), Boolean(d.querySelector('[title="gpt-5.2-codex-2026-internal"]'))]; })()`), [true, true, true]);

    await evalJs(`document.querySelector('.act-prompt .link-btn')?.click(); document.querySelector('.act-step-toggle')?.click(); document.querySelector('.act-thought-btn')?.click()`);
    await sleep(250);
    assert.ok(await evalJs(`Boolean(document.querySelector('.act-step-body') && document.querySelector('.act-thought-body') && document.querySelector('.act-final .act-prose strong'))`), "collapsible prompt/steps/thoughts & final markdown");
    await evalJs(`(() => { const el = document.querySelector('.act-composer-input'); el.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '纠偏测试'); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await evalJs(`document.querySelector('.act-composer-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, bubbles: true, cancelable: true, isComposing: true }))`);
    await sleep(300);
    assert.equal(seen.steerBodies.length, 0, "IME composition Enter does not send steer");
    await evalJs(`document.querySelector('.act-composer-input').focus()`);
    await key("Enter", "Enter", 13);
    await sleep(400);
    assert.equal(seen.steerBodies.length, 1, "Enter sends steer once");
    assert.deepEqual([seen.steerBodies[0].action, seen.steerBodies[0].jobId, seen.steerBodies[0].sessionId, seen.steerBodies[0].message], ["steer", "j-run", "sess-1", "纠偏测试"]);
    await evalJs(`document.querySelector('.act-jump-btn').click()`);

    // Crash banner dismiss.
    await evalJs(`document.querySelector('.act-crash .link-btn').click()`);
    await sleep(400);
    assert.equal(seen.dismiss.length, 1, "dismiss-interrupted POST sent");
    assert.equal(await evalJs(`!document.querySelector('.act-crash')`), true, "crash banner dismissed");

    assert.deepEqual(cdp.exceptions, [], `no uncaught exceptions: ${cdp.exceptions.join("; ")}`);
  } finally {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    if (!child.killed) child.kill();
    await close();
    for (let i = 0; i < 20; i++) {
      try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(200); }
    }
  }
});
