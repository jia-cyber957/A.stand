import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const HTML_PATH = path.join(ROOT, "dist", "desktop.html");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const lineCount = (text) => text.split(/\r?\n/).length - (text.endsWith("\n") ? 1 : 0);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const EXT_FILES = [
  "src/desktop-ui/react/pages/ExtensionsPage.tsx",
  "src/desktop-ui/react/pages/extensions/shared.ts",
  "src/desktop-ui/react/pages/extensions/fields.tsx",
  "src/desktop-ui/react/pages/extensions/ExtensionEditorModal.tsx",
  "src/desktop-ui/react/pages/extensions/BatchImportModal.tsx",
];
const PLUGIN_FILES = [
  "src/desktop-ui/react/pages/PluginsPage.tsx",
  "src/desktop-ui/react/pages/plugins/plugin-model.ts",
  "src/desktop-ui/react/pages/plugins/plugin-data.ts",
  "src/desktop-ui/react/pages/plugins/plugin-actions.ts",
  "src/desktop-ui/react/pages/plugins/PluginOverlay.tsx",
  "src/desktop-ui/react/pages/plugins/PluginManageDrawer.tsx",
  "src/desktop-ui/react/pages/plugins/PluginImportModal.tsx",
  "src/desktop-ui/react/pages/plugins/PluginModals.tsx",
];
test("Wave 2 extensions: native React page, 3 tabs, disabled switch contrast, batch import modal", { timeout: 30_000 }, () => {
  for (const rel of EXT_FILES) {
    const text = read(rel);
    assert.ok(!/LegacyMarkup/.test(text), `${rel} has no LegacyMarkup`);
    assert.ok(!/dangerouslySetInnerHTML/.test(text), `${rel} has no raw HTML injection`);
    assert.ok(!/https?:\/\//i.test(text), `${rel} has no external URLs`);
    assert.ok(lineCount(text) <= 500, `${rel} <= 500 lines`);
  }
  for (const rel of PLUGIN_FILES) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `missing ${rel}`);
    const text = read(rel);
    assert.ok(!/LegacyMarkup/.test(text), `${rel} has no LegacyMarkup`);
    assert.ok(!/dangerouslySetInnerHTML/.test(text), `${rel} has no raw HTML injection`);
    assert.ok(!/https?:\/\//i.test(text), `${rel} has no external URLs`);
    assert.ok(lineCount(text) <= 500, `${rel} <= 500 lines`);
  }
  const extPage = read(EXT_FILES[0]);
  const shared = read(EXT_FILES[1]);
  const fields = read(EXT_FILES[2]);
  const editor = read(EXT_FILES[3]);
  const batch = read(EXT_FILES[4]);
  assert.match(extPage, /export default function ExtensionsPage/);
  assert.match(extPage, /export function PageModals/);
  assert.match(extPage, /loadVisiblePanel\("extensions"\)/);
  assert.match(extPage, /loadVisiblePanel\("extensions", true\)/);
  assert.match(extPage, /role="tablist"/);
  assert.match(extPage, /ext-tab-count/);
  assert.match(extPage, /type="search"/);
  assert.match(extPage, /tab === "skill"\s*\?[\s\S]{0,320}导入本地 Skill/);
  assert.ok(shared.includes('KIND_TABS = ["skill", "mcp", "template"]'));
  for (const label of ["Skill 技能", "子 Agent MCP", "模板与产物"]) assert.ok(shared.includes(label), `tab label ${label}`);
  assert.match(extPage, /card-list ext-list muted/);
  assert.ok(extPage.includes("已停用"));
  assert.match(extPage, /ext-card/);
  assert.match(extPage, /ext-open/);
  assert.match(extPage, /ext-actions/);
  assert.match(extPage, /<Switch/);
  assert.match(extPage, /method: "PATCH"/);
  assert.match(extPage, /enabled: !item\.enabled/);
  assert.match(read("src/desktop-ui/react/components/Switch.tsx"), /event\.stopPropagation\(\);\s*onChange\(!checked\)/);
  for (const marker of [
    "toDraft", "const creating = !draft.id", "新建扩展", "编辑扩展",
    "mountMode", "inject", "path_index", "http", "stdio", "url", "command", "args", "envKeys",
    "normalizeExtensionBody", "/api/extensions", 'method: "PATCH"', 'method: "DELETE"', "roles.size ? [...roles] : [role]",
  ]) assert.ok(editor.includes(marker), `ExtensionEditorModal contains ${marker}`);
  assert.match(editor, /const body = normalizeExtensionBody\(draft\)/);
  assert.match(editor, /method: "POST"/);
  assert.match(fields, /role === "oracle"/);
  assert.match(fields, /ext-chip/);
  assert.match(batch, /SCAN_DEBOUNCE_MS = 450/);
  for (const marker of [
    "/api/extensions/scan-local", "/api/extensions/pick-path", "/api/extensions/import-batch",
    "seqRef", "mountedRef", "clearTimeout", "timerRef", "alreadyExists", "已存在", "全选", "仅选新增",
    "导入已选 (", "auto", "MOUNT_OPTIONS", "res?.items?.length", "res?.updated", "closeModal()",
  ]) assert.ok(batch.includes(marker), `BatchImportModal contains ${marker}`);
  assert.ok(batch.includes("selected: !row.alreadyExists"));
  assert.match(batch, /pickPath\("file"\)/);
  assert.match(batch, /pickPath\("folder"\)/);
  assert.match(batch, /body: \{ kind \}/);
  assert.ok(batch.includes("disabled={busy || picked === 0}"));
  assert.ok(batch.includes("已导入 ${imported} 个 Skill（其中 ${updated} 个覆盖更新）"));
  assert.match(batch, /saving: boolean|useState\(false\)/);
  const css = read("src/desktop-ui/styles/31-extensions-batch.css");
  assert.match(css, /\.ext-list\.muted\s+\.ext-open\s*\{[^}]*opacity:\s*0\.65/s);
  assert.match(css, /\.ext-list\.muted\s+\.ext-card\s*\{[^}]*opacity:\s*1/s);
  assert.match(css, /\.ext-list\.muted\s+\.ext-card\s+\.ext-actions,\s*\.ext-list\.muted\s+\.ext-card\s+\.switch\s*\{[^}]*opacity:\s*1/s);
});
test("Wave 2 plugins: native minimal list, manage drawer, import & permission modals", { timeout: 30_000 }, () => {
  const page = read(PLUGIN_FILES[0]);
  const data = read(PLUGIN_FILES[2]);
  const actions = read(PLUGIN_FILES[3]);
  const overlay = read(PLUGIN_FILES[4]);
  const drawer = read(PLUGIN_FILES[5]);
  const importer = read(PLUGIN_FILES[6]);
  const modals = read(PLUGIN_FILES[7]);
  assert.match(page, /export default function PluginsPage/);
  assert.match(page, /export function PageModals/);
  assert.match(page, /domainVersions\?\.quotas/);
  assert.match(page, /\[quotaVersion\]/);
  assert.ok(page.includes("已启用 ${enabledCount} / 共 ${total} 个 · 仅本地加载"));
  assert.match(page, /t\("pluginsSyncAll"\)/);
  assert.ok(page.includes("+ 导入本地插件"));
  for (const marker of ["plugin-row", "is-off", "PluginShield", "plugin-source", "plugin-pill", "去授权", "管理", "<Switch", "plugin-note"]) {
    assert.ok(page.includes(marker), `PluginsPage contains ${marker}`);
  }
  assert.ok((page.match(/stopPropagation/g) || []).length >= 2, "row inner buttons stop propagation");
  assert.match(data, /api\("\/api\/plugins"\)/);
  assert.match(data, /useSyncExternalStore/);
  assert.match(data, /inFlight/);
  assert.match(data, /queuedReload/);
  for (const marker of [
    "/api/plugins/sync", "id ? { pluginId: id } : {}", "/enable", "/authorize", "/cancel-authorization",
    "/test", "/credentials/", "/api/plugins/pick-path", 'method: "DELETE"', "result?.path || result?.file",
    "previewToken", "confirmed: true", "confirmedSpecial: true", "remaining", "options.length > 1",
    "quickAuthorizePlugin", "已导入插件，可通过开关启用", "请输入凭据", "插件正在运行",
  ]) assert.ok(actions.includes(marker), `plugin-actions contains ${marker}`);
  assert.match(overlay, /overlay plugin-overlay/);
  assert.match(overlay, /plugin-drawer modal-body drawer-panel/);
  assert.match(overlay, /keydown/);
  assert.match(overlay, /event\.target === event\.currentTarget/);
  assert.match(overlay, /"Escape"/);
  for (const marker of [
    "privacyMask", "••••••", 'type="password"', 'value={secrets[slot.id] || ""}',
    "savePluginCredential(p.id, slotId, { value: secrets[slotId] || \"\" })", 'pickPluginPath("info")',
    "savePluginCredential(p.id, slotId, { file })", "{ remove: true }", "lastError", "pluginDiagnostic",
    "allowedDomains", "securityNote", "cancelPluginAuthorization", "testPlugin", "syncPlugins",
    'revealPlugin("remove"', "controls", "secrets",
  ]) assert.ok(drawer.includes(marker), `PluginManageDrawer contains ${marker}`);
  assert.match(drawer, /useState<Record<string, string>>/);
  assert.match(importer, /"\/api\/plugins\/preview"/);
  assert.match(importer, /\{ path: target \}/);
  assert.match(importer, /requiresSpecialConfirmation/);
  assert.match(importer, /revealPlugin\("permission", \{ preview \}\)/);
  assert.match(importer, /installPlugin\(preview\)/);
  assert.ok(importer.includes('pickPluginPath(kind)'));
  assert.ok(importer.includes("请选择文件夹或 .zip 文件"));
  for (const marker of ['modal.form === "manage"', 'modal.form === "import"', 'modal.form === "authorize"', 'modal.form === "remove"', 'modal.form === "permission"', "remaining", "nextPermission(remaining, null)", "installPlugin(preview, true)", "closeModal()"]) {
    assert.ok(modals.includes(marker), `PluginModals contains ${marker}`);
  }
  const css = read("src/desktop-ui/styles/32-plugins.css");
  assert.match(css, /\.plugin-row\.is-off\s*\{\s*opacity:\s*\.64;\s*\}/);
  assert.match(css, /\.plugin-icon\s*\{[^}]*width:\s*34px[^}]*height:\s*34px/s);
  assert.match(css, /\.plugin-drawer\.modal-body\s*\{[^}]*flex:\s*0 1 400px/s);
  assert.ok(css.includes(".plugin-pill"));
  assert.ok(css.includes(".plugin-source"));
});

test("Wave 2 docs: DESIGN.md <=60 lines without v2 branding, INTERACTIONS.md synced", { timeout: 20_000 }, () => {
  const design = read("docs/design/DESIGN.md");
  const lines = lineCount(design);
  assert.ok(lines > 0 && lines <= 60, `DESIGN.md has ${lines} lines (must be <= 60)`);
  assert.ok(!/v2/i.test(design), "DESIGN.md must not contain v2 branding");
  assert.ok(design.includes("# A.stand"));
  for (const marker of [
    "React + TypeScript + Vite", "dist/desktop.html", "CSP", "浅色", "深色",
    "#astand-tooltip-portal", "dual_ring", "single_ring", "value_only", "none",
    ".conc-pill", ".conc-pop", "严禁出现 `×`", "独/默", "StrategyModal", "唤醒方式", "maxConcurrency",
    "defaultEntryConcurrency", "queued", "modelDisplayName", "prototype/04-plugins/plugins.html",
    "CDN", "外链字体", "eval", "new Function", "onclick", "跟随系统",
  ]) assert.ok(design.includes(marker), `DESIGN.md contains ${marker}`);

  const inter = read("docs/design/INTERACTIONS.md");
  assert.equal(inter.split(/\r?\n/)[0], "# A.stand 增量页面交互与黑盒验收清单（INTERACTIONS.md）");
  assert.ok(inter.includes("provider-detail-modal-v2.html"), "interactions keeps prototype filename");
  for (const marker of [
    "## 模块 2", "## 模块 3", "## 模块 4", "## 模块 7", "## 模块 11", "模块 15",
    "服务端锁定", "batch", "individual", "多路唤醒方式", "并发控件已彻底移除",
    "纯数字并发胶囊", "跨角色共享并发上限", "窄屏两步选择器",
    "queued", "queuePosition", "modelDisplayName", "modelId",
    "defaultEntryConcurrency",
  ]) assert.ok(inter.includes(marker), `INTERACTIONS.md contains ${marker}`);
});

async function startMockServer() {
  const extItems = [
    { id: "s1", kind: "skill", name: "防作弊护栏", description: "检查测试完整性", roles: ["oracle"], enabled: true, mountMode: "inject", content: "rule" },
    { id: "s2", kind: "skill", name: "旧版规则", description: "已停用规则", roles: ["hephaestus"], enabled: false, mountMode: "path_index" },
    { id: "m1", kind: "mcp", name: "MCP 服务", description: "本地 MCP 元数据", roles: ["oracle", "hephaestus"], enabled: true, transport: "http", url: "127.0.0.1:3000/mcp" },
    { id: "t1", kind: "template", name: "评审模板", description: "模板内容", roles: ["oracle", "hephaestus"], enabled: true, mountMode: "inject", content: "tpl" },
  ];
  const pluginRows = [
    { id: "quota-local", nameZh: "本地额度", nameEn: "Local Quota", version: "1.2.3", descriptionZh: "读取本地额度", descriptionEn: "Reads local quota", enabled: true, sourceBound: true, sourcePath: "C:\\plugins\\quota", allowedDomains: ["api.example.test"], credentials: [{ id: "token", label: "Token", fileExtension: ".info" }], configuredSlots: ["token"], authorization: false, status: "ready", accountLabels: ["acct-1"], lastError: { messageZh: "读取异常", messageEn: "read failed", slot: "token", host: "api.example.test", httpStatus: 401, code: "http_401" } },
    { id: "auth-plugin", nameZh: "授权插件", nameEn: "Auth Plugin", version: "0.9.0", descriptionZh: "需要浏览器授权", descriptionEn: "Needs browser auth", enabled: true, authorization: true, authorizationOptions: [{ id: "cn", label: "中国大陆" }, { id: "intl", label: "国际" }], configuredSlots: [], status: "unauthenticated", accountLabels: ["acct-2"] },
    { id: "disabled-plugin", nameZh: "停用插件", nameEn: "Disabled Plugin", version: "0.1.0", descriptionZh: "尚未启用", descriptionEn: "Not enabled", enabled: false, allowedDomains: [], credentials: [], configuredSlots: [] },
  ];
  const counts = () => ({ skill: extItems.filter((x) => x.kind === "skill").length, mcp: extItems.filter((x) => x.kind === "mcp").length, template: extItems.filter((x) => x.kind === "template").length });
  const state = {
    settings: { enabled: true, lang: "zh", activeStrategyId: "balanced", temporaryNote: "", strategyRevision: 4, customCliEngines: [], models: [], channels: [],
      smartStrategies: [{ id: "balanced", name: "均衡主力", nameEn: "Balanced", description: "d", descriptionEn: "d", prompt: "p", wakeupMode: "batch", builtin: true }],
      roles: { oracle: { modelId: "", queue: [], queueTiers: {}, effort: "medium", customRules: "" }, hephaestus: { modelId: "", queue: [], queueTiers: {}, effort: "medium", customRules: "" } } },
    clients: [], cliModelWhitelist: {}, cliAccountProfiles: { codex: [{ id: "default", label: "", enabled: true, isDefault: true }] },
    engines: { codex: { installed: true, status: "ready", loggedIn: true } }, codexModels: [], cliSubModels: {}, dshModels: [], cooldowns: {}, sessions: [], cliEnginesMeta: {}, activeJobs: [],
    daemon: { host: "127.0.0.1", port: 3426, startedAt: 1 }, domainVersions: { quotas: 1, extensions: 1 },
  };
  const seen = { extPatches: [], extScan: [], extImport: [], pluginSync: [], pluginEnable: [], pluginAuth: [], pluginCred: [], pluginTest: [], pluginRemove: [], pluginInstall: [], pluginPick: [] };
  const preview = (id) => id === "special"
    ? { previewToken: "tok-special", requiresSpecialConfirmation: true, plugin: { id: "special", nameZh: "特殊插件", nameEn: "Special Plugin", version: "2.0.0", allowedDomains: ["api.special.test"], credentials: [{ id: "sign", label: "本地签名", localSign: true }], configuredSlots: [], crossCli: true, authorization: false } }
    : { previewToken: "tok-normal", plugin: { id: "new-plugin", nameZh: "新插件", nameEn: "New Plugin", version: "1.0.0", allowedDomains: ["api.new.test"], credentials: [], configuredSlots: [], authorization: false } };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://localhost");
    if (u.pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(": ok\n\n");
      return;
    }
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      let body = {};
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; } catch { body = {}; }
      const method = req.method || "GET";
      res.setHeader("Content-Type", u.pathname.startsWith("/api/") ? "application/json" : "text/html; charset=utf-8");
      if (!u.pathname.startsWith("/api/")) return res.end(fs.readFileSync(HTML_PATH));
      if (u.pathname === "/api/state") return res.end(JSON.stringify(state));
      if (u.pathname === "/api/quotas") return res.end(JSON.stringify({ ok: true, items: [] }));
      if (u.pathname === "/api/tray-summary") return res.end(JSON.stringify({ ...state, quotaItems: [] }));
      if (u.pathname === "/api/extensions" && method === "GET") return res.end(JSON.stringify({ items: extItems, counts: counts() }));
      if (u.pathname === "/api/extensions/scan-local" && method === "POST") {
        seen.extScan.push(body);
        return res.end(JSON.stringify({ truncated: false, items: [
          { name: "新技能A", relativePath: "new-a/SKILL.md", charCount: 320, recommendedMountMode: "inject", alreadyExists: false, sourcePath: "C:\\skills\\new-a\\SKILL.md" },
          { name: "旧技能B", relativePath: "old-b/SKILL.md", charCount: 1500, recommendedMountMode: "path_index", alreadyExists: true, sourcePath: "C:\\skills\\old-b\\SKILL.md" },
        ] }));
      }
      if (u.pathname === "/api/extensions/import-batch" && method === "POST") {
        seen.extImport.push(body);
        return res.end(JSON.stringify({ items: (body.paths || []).map((_, i) => ({ id: `imp-${i}` })), updated: 1 }));
      }
      const extMatch = u.pathname.match(/^\/api\/extensions\/([^/]+)$/);
      if (extMatch && method === "PATCH") {
        const id = decodeURIComponent(extMatch[1]), item = extItems.find((x) => x.id === id);
        seen.extPatches.push({ id, body });
        if (item && typeof body.enabled === "boolean") item.enabled = body.enabled;
        return res.end(JSON.stringify({ ok: true }));
      }
      if (u.pathname === "/api/plugins" && method === "GET") return res.end(JSON.stringify({ plugins: pluginRows }));
      if (u.pathname === "/api/plugins/sync" && method === "POST") {
        seen.pluginSync.push(body);
        return res.end(JSON.stringify({ results: [] }));
      }
      if (u.pathname === "/api/plugins/preview" && method === "POST") {
        if (body.pluginId) return res.end(JSON.stringify({ previewToken: `tok-${body.pluginId}`, plugin: pluginRows.find((x) => x.id === body.pluginId) || preview("normal").plugin }));
        return res.end(JSON.stringify(preview(String(body.path || "").includes("special") ? "special" : "normal")));
      }
      if (u.pathname === "/api/plugins/install" && method === "POST") {
        seen.pluginInstall.push(body);
        return res.end(JSON.stringify({ ok: true }));
      }
      if (u.pathname === "/api/plugins/pick-path" && method === "POST") {
        seen.pluginPick.push(body);
        return res.end(JSON.stringify(body.kind === "info" ? { file: "C:\\picked\\token.info" } : { path: "C:\\picked\\plugin" }));
      }
      const pluginAction = u.pathname.match(/^\/api\/plugins\/([^/]+)\/(enable|authorize|cancel-authorization|test)$/);
      if (pluginAction && method === "POST") {
        const id = decodeURIComponent(pluginAction[1]), action = pluginAction[2], p = pluginRows.find((x) => x.id === id);
        if (action === "enable") { seen.pluginEnable.push({ id, body }); if (p && typeof body.enabled === "boolean") p.enabled = body.enabled; }
        else if (action === "authorize") seen.pluginAuth.push({ id, body });
        else if (action === "test") seen.pluginTest.push({ id, body });
        return res.end(JSON.stringify({ ok: true }));
      }
      const credMatch = u.pathname.match(/^\/api\/plugins\/([^/]+)\/credentials\/([^/]+)$/);
      if (credMatch && method === "POST") {
        seen.pluginCred.push({ id: decodeURIComponent(credMatch[1]), slot: decodeURIComponent(credMatch[2]), body });
        return res.end(JSON.stringify({ ok: true }));
      }
      const pluginDelete = u.pathname.match(/^\/api\/plugins\/([^/]+)$/);
      if (pluginDelete && method === "DELETE") {
        seen.pluginRemove.push({ id: decodeURIComponent(pluginDelete[1]) });
        return res.end(JSON.stringify({ ok: true }));
      }
      return res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port, seen };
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
    target = list.find((item) => item.type === "page" && item.url.includes("uiToken"));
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
    const debug = await evalJs(`({ text: document.getElementById('root')?.innerText?.slice(0, 400) })`).catch(() => null);
    throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(debug)} exceptions=${exceptions.join(" | ")}`);
  };
  await send("Runtime.enable");
  await send("Page.enable");
  return { ws, send, evalJs, waitFor, exceptions };
}

test("Wave 2 browser smoke: Extensions tabs/disabled contrast/batch import + Plugins list/drawer/import (headless Edge)", { timeout: 120_000, skip: !fs.existsSync(EDGE_PATH) }, async () => {
  const { server, port, seen } = await startMockServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "astand-wave2-extplug-edge-"));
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
    cdp = await connectCdp(profile);
    const { evalJs, send, waitFor } = cdp;
    const clickText = (sel, text) => evalJs(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(sel)})].find(x => x.textContent.includes(${JSON.stringify(text)})); if (!b) return false; b.click(); return true; })()`);
    const setValue = (sel, value) => evalJs(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    const waitSeen = async (fn, label) => {
      const end = Date.now() + 12_000;
      while (Date.now() < end) { if (fn()) return; await sleep(100); }
      throw new Error(`Timed out waiting for ${label}`);
    };
    const pressEscape = async () => {
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    };

    await waitFor(`Boolean(document.querySelector('.sidebar-foot'))`, "sidebar mount");
    // Extensions page
    assert.equal(await clickText(".nav-item", "技能与扩展"), true);
    await waitFor(`Boolean(document.querySelector('.ext-page')) && document.querySelectorAll('.ext-tabs .seg-btn').length === 3`, "extensions 3 tabs");
    assert.deepEqual(await evalJs(`[...document.querySelectorAll('.ext-tabs .seg-btn')].map(b => b.textContent.trim())`), ["Skill 技能2", "子 Agent MCP1", "模板与产物1"]);
    assert.equal(await clickText(".ext-tabs .seg-btn", "子 Agent MCP"), true);
    await waitFor(`document.querySelector('.ext-card .ext-name')?.textContent === 'MCP 服务'`, "MCP tab");
    assert.equal(await evalJs(`[...document.querySelectorAll('.ext-toolbar button')].some(b => b.textContent.includes('导入本地 Skill'))`), false);
    assert.equal(await clickText(".ext-tabs .seg-btn", "Skill 技能"), true);
    await waitFor(`document.querySelector('.ext-card .ext-name')?.textContent === '防作弊护栏'`, "Skill tab");
    assert.equal(await evalJs(`[...document.querySelectorAll('.ext-toolbar button')].some(b => b.textContent.includes('导入本地 Skill'))`), true);

    assert.equal(await clickText(".ext-collapse", "已停用"), true);
    await waitFor(`Boolean(document.querySelector('.ext-list.muted .ext-card'))`, "disabled fold");
    assert.deepEqual(await evalJs(`(() => { const card = document.querySelector('.ext-list.muted .ext-card'); return [getComputedStyle(document.querySelector('.ext-list.muted .ext-open')).opacity, getComputedStyle(document.querySelector('.ext-list.muted .switch')).opacity, getComputedStyle(card).opacity]; })()`), ["0.65", "1", "1"]);
    await evalJs(`document.querySelector('.ext-list.muted .switch').click()`);
    await waitSeen(() => seen.extPatches.length === 1, "extension PATCH");
    assert.deepEqual(seen.extPatches[0], { id: "s2", body: { enabled: true } });
    await waitFor(`document.querySelectorAll('.ext-list:not(.muted) .ext-card').length === 2`, "reenabled card moves up");

    assert.equal(await clickText(".ext-toolbar button", "导入本地 Skill"), true);
    await waitFor(`Boolean(document.querySelector('.overlay .ext-path-input'))`, "batch import modal");
    assert.equal(await setValue(".ext-path-input", "C:\\skills"), true);
    await waitFor(`document.querySelectorAll('.ext-scan-row').length === 2`, "debounced scan results");
    assert.deepEqual(await evalJs(`[...document.querySelectorAll('.ext-scan-row')].map(r => [r.querySelector('input[type=checkbox]').checked, Boolean(r.querySelector('.ext-scan-exists'))])`), [[true, false], [false, true]]);
    assert.ok(await evalJs(`document.querySelector('.ext-scan-list').innerText.includes('已存在')`));
    assert.equal(await clickText(".overlay button", "仅选新增"), true);
    assert.ok(await evalJs(`[...document.querySelectorAll('.overlay .modal-foot button')].some(b => b.textContent.includes('导入已选 (1)'))`));
    assert.equal(await clickText(".overlay button", "全选"), true);
    await waitFor(`[...document.querySelectorAll('.overlay .modal-foot button')].some(b => b.textContent.includes('导入已选 (2)'))`, "select all");
    assert.equal(await clickText(".overlay .modal-foot button", "导入已选 (2)"), true);
    await waitSeen(() => seen.extImport.length === 1, "extensions import-batch");
    await waitFor(`!document.querySelector('.overlay')`, "batch modal close");
    assert.deepEqual(seen.extImport[0], { paths: ["C:\\skills\\new-a\\SKILL.md", "C:\\skills\\old-b\\SKILL.md"], roles: ["oracle", "hephaestus"] });
    assert.ok((await evalJs(`document.querySelector('.toast')?.textContent || ''`)).includes("已导入 2 个 Skill（其中 1 个覆盖更新）"));

    assert.equal(await clickText(".ext-toolbar button", "新建"), true);
    await waitFor(`Boolean(document.querySelector('.overlay .ext-textarea'))`, "extension editor modal");
    assert.deepEqual(await evalJs(`[...document.querySelector('.overlay .ext-seg').querySelectorAll('.seg-btn')].map(b => b.textContent.trim())`), ["Skill 技能", "子 Agent MCP", "模板与产物"]);
    assert.equal(await clickText(".overlay .ext-chip", "白泽"), true);
    assert.equal(await clickText(".overlay .ext-chip", "祝融"), true);
    assert.deepEqual(await evalJs(`[...document.querySelectorAll('.overlay .ext-chip')].map(b => [b.textContent.trim(), b.getAttribute('aria-pressed')])`), [["白泽", "false"], ["祝融", "true"]]);
    await pressEscape();
    await waitFor(`!document.querySelector('.overlay')`, "editor Escape close");

    // Plugins page
    assert.equal(await evalJs(`(() => { const b = [...document.querySelectorAll('.nav-item')].find(x => x.textContent.trim() === '插件'); b.click(); return true; })()`), true);
    await waitFor(`document.querySelectorAll('.plugin-row').length === 3`, "plugins list");
    assert.ok((await evalJs(`document.querySelector('.plugin-head span').textContent`)).includes("已启用 2 / 共 3 个 · 仅本地加载"));
    assert.deepEqual(await evalJs(`(() => { const icon = document.querySelector('.plugin-icon'); return [document.querySelectorAll('.plugin-row.is-off').length, document.querySelectorAll('.plugin-source').length, document.querySelectorAll('.plugin-pill').length, [...document.querySelectorAll('.plugin-row button')].filter(b => b.textContent.includes('去授权')).length, icon.getBoundingClientRect().width, icon.getBoundingClientRect().height, icon.classList.contains('warn')]; })()`), [1, 1, 3, 1, 34, 34, true]);

    assert.equal(await clickText(".plugin-row button", "去授权"), true);
    await waitFor(`document.querySelectorAll('.plugin-overlay .plugin-controls .btn.primary').length === 2`, "authorize picker");
    assert.deepEqual(await evalJs(`[...document.querySelectorAll('.plugin-overlay .plugin-controls .btn.primary')].map(b => b.textContent.trim())`), ["浏览器授权 · 中国大陆", "浏览器授权 · 国际"]);
    assert.equal(await clickText(".plugin-overlay .plugin-controls .btn.primary", "中国大陆"), true);
    await waitSeen(() => seen.pluginAuth.length === 1, "authorize POST");
    await waitFor(`!document.querySelector('.plugin-overlay')`, "authorize modal close");
    assert.deepEqual(seen.pluginAuth[0], { id: "auth-plugin", body: { option: "cn" } });

    assert.equal(await clickText(".topbar-btn", "账号打码"), true);
    await waitFor(`[...document.querySelectorAll('.topbar-btn')].some(b => b.textContent.includes('已打码'))`, "privacy mask on");
    assert.equal(await evalJs(`document.querySelector('.plugin-row .plugin-manage').click() || true`), true);
    await waitFor(`Boolean(document.querySelector('.plugin-drawer.modal-body.drawer-panel'))`, "manage drawer");
    const drawerText = await evalJs(`document.querySelector('.plugin-drawer').innerText`);
    for (const piece of ["状态", "本地来源", "白名单域名", "api.example.test", "••••••", "token · api.example.test · HTTP 401 · http_401", "凭据与安全"]) assert.ok(drawerText.includes(piece), `drawer includes ${piece}`);
    assert.ok(!drawerText.includes("acct-1"));
    assert.equal(await setValue(".plugin-drawer input[type=password]", "keep-me"), true);
    assert.equal(await clickText(".plugin-drawer button", "测试读取"), true);
    await waitSeen(() => seen.pluginTest.length === 1, "plugin test POST");
    await waitFor(`document.querySelector('.plugin-drawer input[type=password]')?.value === 'keep-me' && !document.querySelector('.plugin-drawer .plugin-credential button').disabled`, "controlled input survives refresh");
    assert.equal(await clickText(".plugin-drawer .plugin-credential button", "保存"), true);
    await waitSeen(() => seen.pluginCred.length === 1, "credential save POST");
    assert.deepEqual(seen.pluginCred[0], { id: "quota-local", slot: "token", body: { value: "keep-me" } });
    await waitFor(`document.querySelector('.plugin-drawer input[type=password]')?.value === '' && ![...document.querySelectorAll('.plugin-drawer .plugin-credential button')].some(b => b.disabled)`, "secret cleared");
    assert.equal(await clickText(".plugin-drawer .plugin-credential button", "导入 .info"), true);
    await waitSeen(() => seen.pluginPick.length === 1 && seen.pluginCred.length === 2, "info import POST");
    assert.deepEqual(seen.pluginPick[0], { kind: "info" });
    assert.deepEqual(seen.pluginCred[1].body, { file: "C:\\picked\\token.info" });
    await waitFor(`![...document.querySelectorAll('.plugin-drawer .plugin-credential button')].some(b => b.disabled)`, "credential buttons idle");
    assert.equal(await clickText(".plugin-drawer .plugin-credential button", "移除凭据"), true);
    await waitSeen(() => seen.pluginCred.length === 3, "credential remove POST");
    assert.deepEqual(seen.pluginCred[2].body, { remove: true });
    await pressEscape();
    await waitFor(`!document.querySelector('.plugin-overlay')`, "drawer Escape close");

    assert.equal(await evalJs(`document.querySelector('.plugin-row .plugin-manage').click() || true`), true);
    await waitFor(`Boolean(document.querySelector('.plugin-drawer'))`, "drawer reopen");
    assert.equal(await clickText(".plugin-drawer button", "卸载"), true);
    await waitFor(`Boolean(document.querySelector('.plugin-overlay .plugin-modal')) && document.querySelector('.plugin-overlay').innerText.includes('卸载 本地额度 并删除其凭据')`, "uninstall confirm");
    assert.equal(await clickText(".plugin-overlay .plugin-modal .btn.danger", "卸载"), true);
    await waitSeen(() => seen.pluginRemove.length === 1, "plugin DELETE");
    await waitFor(`!document.querySelector('.plugin-overlay')`, "remove modal close");
    assert.deepEqual(seen.pluginRemove[0], { id: "quota-local" });

    assert.equal(await clickText(".plugin-head button", "+ 导入本地插件"), true);
    await waitFor(`Boolean(document.querySelector('.modal.narrow.plugin-modal #plugin-path'))`, "import modal");
    assert.equal(await setValue("#plugin-path", "C:\\plugins\\new"), true);
    assert.equal(await clickText(".plugin-modal .plugin-controls button", "导入"), true);
    await waitSeen(() => seen.pluginInstall.length === 1, "normal install POST");
    await waitFor(`!document.querySelector('.plugin-overlay')`, "import modal close");
    assert.deepEqual(seen.pluginInstall[0], { previewToken: "tok-normal", confirmed: true });
    assert.ok((await evalJs(`document.querySelector('.toast')?.textContent || ''`)).includes("已导入插件，可通过开关启用"));

    assert.equal(await clickText(".plugin-head button", "+ 导入本地插件"), true);
    await waitFor(`Boolean(document.querySelector('#plugin-path'))`, "import modal special");
    assert.equal(await setValue("#plugin-path", "C:\\plugins\\special"), true);
    assert.equal(await clickText(".plugin-modal .plugin-controls button", "导入"), true);
    await waitFor(`Boolean(document.querySelector('.plugin-overlay .plugin-modal')) && document.querySelector('.plugin-overlay').innerText.includes('api.special.test')`, "permission modal");
    assert.ok(await evalJs(`document.querySelector('.plugin-overlay').innerText.includes('本地签名') && document.querySelector('.plugin-overlay').innerText.includes('跨 CLI 访问')`));
    assert.equal(await clickText(".plugin-overlay .plugin-modal button", "允许并导入"), true);
    await waitSeen(() => seen.pluginInstall.length === 2, "special install POST");
    await waitFor(`!document.querySelector('.plugin-overlay')`, "permission modal close");
    assert.deepEqual(seen.pluginInstall[1], { previewToken: "tok-special", confirmed: true, confirmedSpecial: true });

    assert.equal(await clickText(".plugin-head button", "同步本地目录"), true);
    await waitSeen(() => seen.pluginSync.length === 1, "plugin sync POST");
    assert.deepEqual(seen.pluginSync[0], {});
    await waitFor(`![...document.querySelectorAll('.plugin-row .switch')].some(b => b.disabled)`, "plugin page idle");
    await evalJs(`[...document.querySelectorAll('.plugin-row')].find(r => r.innerText.includes('停用插件')).querySelector('.switch').click()`);
    await waitSeen(() => seen.pluginEnable.length === 1, "plugin enable POST");
    assert.deepEqual(seen.pluginEnable[0], { id: "disabled-plugin", body: { enabled: true } });
    await waitFor(`[...document.querySelectorAll('.plugin-row')].find(r => r.innerText.includes('停用插件'))?.classList.contains('is-off') === false`, "disabled row enabled");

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
