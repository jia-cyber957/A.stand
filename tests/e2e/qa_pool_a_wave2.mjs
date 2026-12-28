/**
 * Pool A black-box QA, wave 2 — modules 13.1–13.8 (#23–#28 frontend revamp).
 *
 * Real daemon + real headless Chrome/Edge over CDP, real clicks/inputs and real
 * reload() persistence checks. No request interception, no mocked API, no paid calls
 * (QA_ALLOW_PAID=0). Quota fixtures are produced by zero-network CLI stubs created by
 * qa_pool_a.mjs under ctx.paths.fakeBin; every assertion reads the shipped DOM.
 */
import fs from "node:fs";
import path from "node:path";

const q = JSON.stringify;
const T = (ms) => ms;

const QUOTA_MODELS = [
  { id: "qa-quota-agy", name: "QA Agy Quota", engine: "agy", modelName: "qa-agy" },
  { id: "qa-quota-grok", name: "QA Grok Quota", engine: "grok", modelName: "qa-grok" },
  { id: "qa-quota-amp", name: "QA Amp Quota", engine: "amp", modelName: "qa-amp" },
  { id: "qa-quota-codex", name: "QA Codex Quota", engine: "codex", modelName: "qa-codex" },
];

async function waitForExternalJobs(api, sleep, ids, timeoutMs = 22_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await api("/api/state");
    const jobs = Array.isArray(state?.recentJobs) ? state.recentJobs : [];
    if (ids.every((id) => jobs.some((job) => job.jobId === id))) return true;
    await sleep(250);
  }
  return false;
}

async function poll(fn, ok, { tries = 40, delay = 250, sleep } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    if (i < tries - 1) await sleep(delay);
  }
  return last;
}

/**
 * Zero-network npm / qoder stubs for the real #27 upgrade routes. The fake npm rewrites the fake
 * CLI's `--version` output, so the manager's post-exit version re-probe sees a real change and the
 * queue can reach `completed` without touching the registry.
 */
function writeBinStub(binDir, name, body) {
  fs.mkdirSync(binDir, { recursive: true });
  const script = path.join(binDir, `${name}.cjs`);
  fs.writeFileSync(script, body, "utf8");
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(binDir, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
  } else {
    const command = path.join(binDir, name);
    fs.writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, "utf8");
    fs.chmodSync(command, 0o700);
  }
}

function writeUpgradeFixtures(binDir) {
  writeBinStub(binDir, "npm", `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const nl = String.fromCharCode(10);
if (args.includes("--version") || args.includes("-v")) { process.stdout.write("10.0.0" + nl); process.exit(0); }
if (args[0] === "install") {
  const spec = args.find((a) => a.startsWith("@") && a.includes("/")) || "";
  const pkg = spec.slice(0, spec.lastIndexOf("@"));
  const map = {
    "@openai/codex": ["codex.cjs", 'const args=process.argv.slice(2);if(args.includes("login")){process.stdout.write("Open https://example.com/qa-codex-login"+String.fromCharCode(10));process.exit(0);}process.stdout.write("codex-cli 9.9.9-qa"+String.fromCharCode(10));'],
    "@qoder-ai/qodercli": ["qodercli.cjs", 'process.stdout.write("qodercli 9.9.9-qa"+String.fromCharCode(10));'],
  };
  const entry = map[pkg];
  if (entry) fs.writeFileSync(path.join(__dirname, entry[0]), entry[1] + nl);
  process.stdout.write("changed 1 package" + nl);
  process.exit(0);
}
process.exit(0);
`);
  writeBinStub(binDir, "qodercli", `process.stdout.write("qodercli 0.0.0-qa" + String.fromCharCode(10));\n`);
}

async function ensureModels(api) {
  for (const model of QUOTA_MODELS) {
    await api("/api/models", { method: "POST", body: { ...model, mode: "cli" } });
  }
}

async function setQueues(api) {
  const by = Object.fromEntries(QUOTA_MODELS.map((m) => [m.engine, m.id]));
  // Amp is headless and cannot be trusted for read-only Oracle work; it still counts as an
  // in-queue quota source through the Hephaestus queue.
  await api("/api/settings", {
    method: "POST",
    body: { roles: { oracle: { queue: [by.agy, by.grok, by.codex] }, hephaestus: { queue: [by.agy, by.grok, by.amp, by.codex] } } },
  });
  return by;
}

async function refreshQuota(api, provider) {
  await api("/api/quotas/refresh", {
    method: "POST",
    body: { provider, profileId: "default", region: "default", force: true },
  });
}

async function quotaModes(api) {
  const data = await api("/api/quotas");
  const byEngine = new Map();
  for (const item of data?.items || []) {
    if (!item?.engineId) continue;
    if (item.profileId && item.profileId !== "default") continue;
    if (!byEngine.has(item.engineId)) byEngine.set(item.engineId, item);
  }
  const detail = {};
  for (const id of ["agy", "grok", "amp", "codex"]) {
    const item = byEngine.get(id);
    detail[id] = item ? { mode: item.displayMode, status: item.status, error: item.lastRefreshError || item.error || null, windows: (item.windows || []).length } : null;
  }
  return {
    agy: byEngine.get("agy")?.displayMode || "",
    grok: byEngine.get("grok")?.displayMode || "",
    amp: byEngine.get("amp")?.displayMode || "",
    codex: byEngine.get("codex")?.displayMode || "",
    inQueue: (data?.items || []).filter((item) => item.inQueue).map((item) => item.engineId),
    detail,
  };
}

/* ------------------------------------------------------------------ 13.1 sidebar + widget */

async function module13Sidebar({ browser, j, reload, check, api, sleep }) {
  await ensureModels(api);
  await setQueues(api);
  await refreshQuota(api, "agy");
  await refreshQuota(api, "grok");
  await refreshQuota(api, "amp");
  const modes = await poll(() => quotaModes(api),
    (m) => m.agy === "dual_ring" && m.grok === "single_ring" && m.amp === "value_only" && m.codex === "none",
    { sleep, tries: 60, delay: 250 });
  check("M13.1a", "四态额度数据已由零网络 CLI 夹具真实产出",
    modes.agy === "dual_ring" && modes.grok === "single_ring" && modes.amp === "value_only" && modes.codex === "none",
    JSON.stringify(modes));

  await reload();
  await browser.waitFor(`document.querySelectorAll('.sidebar-quota-cell').length === 4`, T(15_000));
  const side = await j(`(() => {
    const foot = document.querySelector('.sidebar-foot');
    const cells = [...document.querySelectorAll('.sidebar-quota-cell')].map((cell) => {
      const qw = cell.querySelector('.qw');
      const tip = cell.querySelector('.qw-tip');
      const circle = cell.querySelector('.qw-circle');
      const cs = circle ? getComputedStyle(circle) : null;
      return {
        mode: qw?.dataset.qwMode || "",
        arcs: cell.querySelectorAll('.qw-rings circle.qw-arc').length,
        value: cell.querySelector('.qw-value')?.textContent.trim() || "",
        dot: !!cell.querySelector('.qw-dot'),
        tip: tip ? tip.textContent.replace(/\\s+/g, " ").trim() : "",
        border: cs?.borderTopWidth || "",
        bg: cs?.backgroundColor || "",
      };
    });
    return {
      text: foot.innerText,
      leaksGatewayIp: /127\\.0\\.0\\.1:/.test(foot.innerText),
      gatewayChip: !!foot.querySelector('.gateway-chip'),
      modes: cells.map((c) => c.mode).sort(),
      cells,
    };
  })()`);
  check("M13.1b", "左侧底栏彻底无 127.0.0.1 网关 IP / 网关芯片", !side.leaksGatewayIp && !side.gatewayChip, side.text.slice(0, 120));
  check("M13.1c", "底栏 4 格统一微件恰好覆盖 dual_ring / single_ring / value_only / none",
    side.cells.length === 4 && side.modes.join(",") === "dual_ring,none,single_ring,value_only", JSON.stringify(side.modes));
  const noBox = side.cells.every((c) => c.border === "0px" && /rgba\(0, 0, 0, 0\)|transparent/.test(c.bg));
  check("M13.1d", "四种形态均为圆形视觉、无方框描边或实色底", noBox, JSON.stringify(side.cells.map((c) => ({ mode: c.mode, border: c.border, bg: c.bg }))));

  const dual = side.cells.find((c) => c.mode === "dual_ring");
  const single = side.cells.find((c) => c.mode === "single_ring");
  const value = side.cells.find((c) => c.mode === "value_only");
  const none = side.cells.find((c) => c.mode === "none");
  check("M13.1e", "dual_ring 渲染外环+内环且胶囊气泡展示 82%/64% 精确剩余与重置时间",
    dual.arcs === 2 && /82%/.test(dual.tip) && /64%/.test(dual.tip) && /重置|resets/i.test(dual.tip), JSON.stringify(dual));
  check("M13.1f", "single_ring 单环 + 胶囊气泡展示 60% 剩余与重置时间",
    single.arcs === 1 && /60%/.test(single.tip) && /重置|resets/i.test(single.tip), JSON.stringify(single));
  check("M13.1g", "value_only 仅圆形余额数字（$42.8）且无悬停气泡",
    value.arcs === 0 && /\$42\.8/.test(value.value) && !value.tip && !value.dot, JSON.stringify(value));
  check("M13.1h", "none 仅品牌圆标且无假绿点、无进度圈、无悬停气泡（#42a 新契约）",
    none.arcs === 0 && !none.dot && !none.tip && !none.value, JSON.stringify(none));

  const hoverExpr = `document.querySelector('.sidebar-quota-cell .qw[data-qw-mode="dual_ring"]')`;
  await browser.hoverEl(hoverExpr);
  await browser.waitFor(`(() => {
    const tip = document.querySelector('.sidebar-quota-cell .qw[data-qw-mode="dual_ring"] .qw-tip');
    if (!tip) return false;
    const cs = getComputedStyle(tip);
    return cs.visibility === "visible" && Number(cs.opacity) > 0.9 && tip.getBoundingClientRect().width > 0;
  })()`, T(5000));
  const hoverTip = await j(`document.querySelector('.sidebar-quota-cell .qw[data-qw-mode="dual_ring"] .qw-tip').innerText`);
  check("M13.1i", "真实鼠标悬停后 dual_ring 胶囊气泡可见（visibility/opacity 实测）",
    /82%/.test(hoverTip) && /64%/.test(hoverTip), hoverTip.replace(/\s+/g, " ").slice(0, 160));
  await browser.hoverEl(`document.querySelector('.topbar')`);
}

/* ------------------------------------------------------------------ 13.2 tray popover */

async function module13Tray({ browser, j, check, base, sleep }) {
  const errs0 = browser.consoleErrors.length;
  const req0 = browser.failedRequests.length;
  await browser.goto(`${base}/?view=tray-popover`);
  await browser.waitFor(`!!document.querySelector('.tray-popover')`, T(15_000));
  await browser.waitFor(`document.querySelectorAll('.tray-quota-grid .tray-quota-cell').length === 4`, T(15_000));
  const tray = await j(`(() => {
    const root = document.querySelector('.tray-popover');
    return {
      text: root.innerText,
      leaksGatewayIp: /127\\.0\\.0\\.1:/.test(root.innerText),
      cells: root.querySelectorAll('.tray-quota-grid .tray-quota-cell').length,
      modes: [...root.querySelectorAll('.tray-quota-cell .qw')].map((e) => e.dataset.qwMode).sort(),
      master: !!root.querySelector('[data-action="tray-toggle-master"]'),
      running: /运行中任务|Running tasks/.test(root.innerText),
      openConsole: !!root.querySelector('[data-action="tray-open-console"]'),
      quit: !!root.querySelector('[data-action="tray-quit"]'),
    };
  })()`);
  check("M13.2a", "托盘紧凑浮窗渲染 4 格额度 + 全局调度 + 运行中任务 + 两个底部操作",
    tray.cells === 4 && tray.master && tray.running && tray.openConsole && tray.quit &&
    tray.modes.join(",") === "dual_ring,none,single_ring,value_only", JSON.stringify(tray));
  check("M13.2b", "托盘浮窗无 127.0.0.1 网关 IP", !tray.leaksGatewayIp, tray.text.slice(0, 120));
  check("M13.2c", "托盘视图零新增控制台报错与零 HTTP ≥400",
    browser.consoleErrors.length === errs0 && browser.failedRequests.length === req0,
    JSON.stringify({ errors: browser.consoleErrors.slice(errs0), failed: browser.failedRequests.slice(req0) }));

  await browser.goto(`${base}/`);
  await browser.waitFor(`!!document.querySelector('.sidebar-foot [data-action="toggle-master"]')`, T(20_000));
}

/* ------------------------------------------------------------------ 13.3 providers + detail */

async function module13Providers({ browser, j, reload, openPage, check, api, waitClosed, sleep }) {
  await reload();
  await openPage("providers", `!!document.querySelector('[data-action="cli-open-catalog"]')`);
  const top = await j(`(() => {
    const content = document.querySelector('.content');
    const head = content.querySelector('.content-inner > .section-head');
    return {
      text: content.innerText,
      headButtons: head ? [...head.querySelectorAll('button')].map((b) => b.innerText.replace(/\\s+/g, " ").trim()) : [],
      loginButtons: [...content.querySelectorAll('button')].filter((b) => /^\\s*登录\\s*$/.test(b.innerText)).length,
    };
  })()`);
  check("M13.3a", "供应商页顶部已移除『刷新检测』且无多余登录按钮",
    !/刷新检测/.test(top.text) && top.loginButtons === 0 &&
    top.headButtons.some((t) => t.includes("添加 API 渠道")) && top.headButtons.some((t) => t.includes("添加 CLI")),
    JSON.stringify({ headButtons: top.headButtons, loginButtons: top.loginButtons }));

  await browser.clickSelector('[data-action="cli-open-catalog"]');
  await browser.waitFor(`document.querySelectorAll('.cli-preset-row').length >= 8`, T(10_000));
  const icons = await j(`(() => {
    const labels = {
      copilot: ["GitHub Copilot CLI"],
      amp: ["Amp CLI"],
      grok: ["Grok CLI"],
      mimo: ["小米 MiMo CLI", "Xiaomi MiMo CLI"],
    };
    const rows = [...document.querySelectorAll('.cli-preset-row')];
    return Object.fromEntries(Object.entries(labels).map(([id, names]) => {
      const row = rows.find((r) => names.some((n) => r.innerText.includes(n)));
      return [id, { found: !!row, svg: !!row?.querySelector('.engine-avatar svg') }];
    }));
  })()`);
  check("M13.3b", "Copilot / Amp / Grok / MiMo 四家品牌 SVG 图标均存在",
    Object.values(icons).every((x) => x.found && x.svg), JSON.stringify(icons));
  await browser.clickSelector('.modal [data-action="close-modal"]');
  await waitClosed(`!document.querySelector('.modal')`, T(8000), "关闭 CLI 目录弹窗失败");

  await browser.clickSelector('[data-action="open-channel"]');
  await browser.waitFor(`!!document.querySelector('.channel-note')`, T(8000));
  const note = await j(`document.querySelector('.channel-note').innerText`);
  check("M13.3c", "『+ 添加 API 渠道』弹窗明确提示统一通过 DeepSeek (dsh) 引擎承载",
    /统一通过 DeepSeek/.test(note) && /dsh/.test(note), note.replace(/\s+/g, " ").slice(0, 160));
  await browser.clickSelector('.modal [data-action="close-modal"]');
  await waitClosed(`!document.querySelector('.modal')`, T(8000), "关闭 API 渠道弹窗失败");

  await browser.clickSelector('[data-action="cd-open"][data-engine="codex"]');
  await browser.waitFor(`!!document.querySelector('.cli-detail-acc-row')`, T(10_000));
  const detail = await j(`(() => {
    const modal = document.querySelector('.modal');
    const row = modal.querySelector('.cli-detail-acc-row');
    return {
      text: modal.innerText,
      hasTestConnection: /测试连通/.test(modal.innerText),
      toggle: !!row?.querySelector('[data-action="cd-toggle-default"]'),
      unbind: !!row?.querySelector('[data-action="cd-unbind-default"]'),
      checked: row?.querySelector('[data-action="cd-toggle-default"]')?.getAttribute('aria-checked') || "",
      pills: modal.querySelectorAll('.cli-model-pill').length,
    };
  })()`);
  check("M13.3d", "CLI 详情弹窗已移除『测试连通』，主账号 #1 具备启停开关与删除解绑按钮",
    !detail.hasTestConnection && detail.toggle && detail.unbind && detail.checked === "true", JSON.stringify(detail));

  const modelId = await j(`document.querySelector('.cli-model-pill')?.dataset.model || ""`);
  if (!modelId) throw new Error("codex detail exposed no model pill to toggle");
  const pillSel = `.cli-model-pill[data-model="${modelId}"]`;
  if (!(await j(`!!document.querySelector('${pillSel}.selected')`))) await browser.clickSelector(pillSel);
  await browser.clickSelector(pillSel);
  await browser.waitFor(`!document.querySelector('${pillSel}.selected')`, T(5000));
  await browser.clickSelector(pillSel);
  await browser.waitFor(`!!document.querySelector('${pillSel}.selected')`, T(5000));
  await browser.clickSelector('[data-action="cd-save-whitelist"]');
  await waitClosed(`!document.querySelector('.modal')`, T(10_000), "保存模型白名单后弹窗未关闭");
  const saved = await poll(() => api("/api/settings"), (s) => (s?.settings?.cliModelWhitelist?.codex || []).includes(modelId), { sleep, tries: 20 });
  check("M13.3e", "勾选模型保存后后端白名单真实落库", (saved?.settings?.cliModelWhitelist?.codex || []).includes(modelId),
    JSON.stringify(saved?.settings?.cliModelWhitelist?.codex));

  await reload();
  await openPage("providers", `!!document.querySelector('[data-action="cli-open-catalog"]')`);
  await browser.clickSelector('[data-action="cd-open"][data-engine="codex"]');
  await browser.waitFor(`!!document.querySelector('${pillSel}')`, T(10_000));
  const persisted = await j(`document.querySelector('${pillSel}')?.classList.contains('selected')`);
  check("M13.3f", "F5 刷新后详情弹窗仍保留已勾选模型", persisted === true, `model=${modelId} selected=${persisted}`);
  await browser.clickSelector('.modal [data-action="close-modal"]');
  await waitClosed(`!document.querySelector('.modal')`, T(8000), "关闭详情弹窗失败");
}

/* ------------------------------------------------------------------ 13.4 role queue ① delete */

async function module13Queue({ browser, j, reload, openPage, check, api, sleep }) {
  // M13.3 whitelisted codex down to its default model, so seed a fresh, fully admitted
  // three-row queue before exercising the ① delete / promote behaviour.
  await api("/api/settings", {
    method: "POST",
    body: { roles: { oracle: { queue: ["qa-quota-agy", "qa-quota-grok", "cli-codex-default"] } } },
  });
  await reload();
  await openPage("roles", `!!document.querySelector('.role-card.oracle')`);
  const beforeApi = await api("/api/settings");
  const beforeQueue = beforeApi?.settings?.roles?.oracle?.queue || [];
  const before = await j(`(() => {
    const card = document.querySelector('.role-card.oracle');
    return {
      names: [...card.querySelectorAll('.queue-model-name')].map((n) => n.textContent.trim()),
      firstRemoveDisabled: card.querySelector('.queue-item.primary [data-action="remove-model"]')?.disabled ?? true,
    };
  })()`);
  if (beforeQueue.length < 2 || before.names.length < 2) throw new Error(`oracle queue needs >=2 rows, got ${beforeQueue.length}/${before.names.length}`);
  check("M13.4a", "队列第 ① 行『首选』右侧 × 删除按钮可用（不再被禁用）", before.firstRemoveDisabled === false, JSON.stringify(before));
  await browser.clickSelector('.role-card.oracle .queue-item.primary [data-action="remove-model"]');
  await browser.waitFor(`document.querySelector('.role-card.oracle .queue-model-name')?.textContent.trim() === ${q(before.names[1])}`, T(8000));
  const after = await poll(() => api("/api/settings"), (s) => s?.settings?.roles?.oracle?.queue?.[0] === beforeQueue[1], { sleep, tries: 20 });
  check("M13.4b", "删除原 ① 后原第 ② 项自动递补为新 ① 首选",
    after?.settings?.roles?.oracle?.queue?.[0] === beforeQueue[1] && after.settings.roles.oracle.queue.length === beforeQueue.length - 1,
    JSON.stringify(after?.settings?.roles?.oracle?.queue));

  await reload();
  await openPage("roles", `!!document.querySelector('.role-card.oracle')`);
  const persisted = await j(`(() => {
    const card = document.querySelector('.role-card.oracle');
    return {
      first: card.querySelector('.queue-model-name')?.textContent.trim() || "",
      primary: card.querySelector('.queue-item')?.classList.contains('primary') || false,
      names: [...card.querySelectorAll('.queue-model-name')].map((n) => n.textContent.trim()),
    };
  })()`);
  check("M13.4c", "F5 刷新后新 ① 首选仍保持且队列长度正确",
    persisted.first === before.names[1] && persisted.primary && persisted.names.length === before.names.length - 1,
    JSON.stringify(persisted));
}

/* ------------------------------------------------------------------ 13.5 observability v2 */

async function module13Observability({ browser, j, openPage, check }) {
  await openPage("observability", `!!document.querySelector('.obs-kpi-grid')`);
  const page = await j(`(() => {
    const content = document.querySelector('.content');
    return {
      text: content.innerText,
      kpis: content.querySelectorAll('.obs-kpi-grid .kpi-card').length,
      // Observability v3 chain: three flow boxes (upstream / hub / downstream) inside .obs-flow.
      chainCols: content.querySelectorAll('.obs-chain .obs-flow-box').length,
      hub: content.querySelector('.obs-flow-hub')?.innerText || "",
      // The hub intentionally displays the local gateway address (titled 本地网关地址); sidebar/tray
      // zero-leak is asserted by M13.1b/M13.2b. Here the address element, when present, must be
      // exactly that intended loopback value — never an IP leaking elsewhere on the page.
      hubAddr: content.querySelector('.obs-hub-addr')?.innerText.trim() || "",
      heatCells: content.querySelectorAll('.obs-heat-grid .obs-heat-cell').length,
      engineRows: content.querySelectorAll('.obs-engine-list .obs-engine-row').length,
      engineMetrics: [...content.querySelectorAll('.obs-engine-row')].map((r) => r.querySelectorAll('.obs-engine-metrics > span').length),
      nan: /NaN|undefined|Infinity/.test(content.innerText),
    };
  })()`);
  check("M13.5a", "观测枢纽存在且显示本地网关地址（非空、仅回环 127.0.0.1:port）+ 4 KPI + 3 列调用链路",
    page.kpis === 4 && page.chainCols === 3 && /A\.stand/.test(page.hub) &&
    page.hubAddr.length > 0 && /^127\.0\.0\.1:\d+$/.test(page.hubAddr),
    JSON.stringify({ kpis: page.kpis, chainCols: page.chainCols, hub: page.hub, hubAddr: page.hubAddr }));
  // Restored gateway-visibility check for the unchanged observability surface (final-blockers #4):
  // besides the hub, no other loopback gateway address may appear anywhere on the page.
  const gatewayOccurrences = page.text.match(/127\.0\.0\.1:\d+/g) || [];
  check("M13.5d", "观测页网关地址仅在枢纽出现一次（页面其余区域无第二处回环网关地址）",
    gatewayOccurrences.length === 1 && gatewayOccurrences[0] === page.hubAddr,
    JSON.stringify({ occurrences: gatewayOccurrences, hubAddr: page.hubAddr }));
  check("M13.5b", "热力图与单列横向引擎消耗正常渲染",
    page.heatCells > 0 && page.engineRows > 0 && page.engineMetrics.every((n) => n === 4),
    JSON.stringify({ heatCells: page.heatCells, engineRows: page.engineRows, engineMetrics: page.engineMetrics }));

  for (const range of ["7d", "30d", "all", "today"]) {
    await browser.clickSelector(`[data-action="obs-range"][data-range="${range}"]`);
    await browser.waitFor(`document.querySelector('[data-action="obs-range"][data-range="${range}"]')?.classList.contains('active') === true`, T(5000));
  }
  await browser.clickSelector('[data-action="obs-range"][data-range="custom"]');
  await browser.waitFor(`!!document.querySelector('.obs-calendar')`, T(5000));
  await browser.clickSelector('[data-action="obs-custom-preset"][data-preset="yesterday"]');
  await browser.waitFor(`[...document.querySelectorAll('[data-obs-field]')].every((el) => el.value.length > 0)`, T(5000));
  await browser.clickSelector('[data-action="obs-range"][data-range="7d"]');
  await browser.waitFor(`!document.querySelector('.obs-calendar')`, T(5000));
  check("M13.5c", "时间分段（含自定义日历）切换无报错且不产生 NaN / undefined", !page.nan && browser.consoleErrors.length === 0,
    JSON.stringify({ nan: page.nan, errors: browser.consoleErrors.slice(-3) }));
}

/* ------------------------------------------------------------------ 13.6 settings pricing */

async function module13Pricing({ browser, j, reload, openPage, check, api, sleep }) {
  const codexModel = "cli-codex-default";
  await reload();
  await openPage("settings", `!!document.querySelector('[data-pricing-default]')`);
  const card = await j(`(() => {
    const root = document.querySelector('.content-inner');
    const titles = [...root.querySelectorAll(':scope > div > .section-head .section-title')].map((e) => e.textContent.trim());
    const input = document.querySelector('[data-pricing-default]');
    const table = document.querySelector('[data-pricing-table]');
    return {
      titles,
      pricingIndex: titles.indexOf("观测与统计"),
      ratio: input?.value || "",
      preset01: !!document.querySelector('[data-action="pricing-default-ratio"][data-value="0.1"].active'),
      tableClosed: !!table && !table.open,
      cliCount: document.querySelectorAll('[data-pricing-cli]').length,
    };
  })()`);
  check("M13.6a", "全局设置大分区顺序为 调度→自动化与安全→观测与统计→数据与记忆→外观与语言→诊断与日志→网关信息，且默认倍率 0.1x / 单价表默认收起",
    card.titles.join(",") === "调度,自动化与安全,观测与统计,数据与记忆,外观与语言,诊断与日志,网关信息" &&
    card.pricingIndex === 2 && card.ratio === "0.1" && card.preset01 && card.tableClosed && card.cliCount > 0,
    JSON.stringify(card));
  // Restored unchanged-surface gateway check (final-blockers #4): the settings gateway section
  // (untouched by this wave) must keep showing the local loopback address with its copy action.
  const gatewayInfo = await j(`(() => {
    const btn = document.querySelector('[data-action="copy-gateway"]');
    return { value: btn?.previousElementSibling?.textContent.trim() || "", hasCopy: !!btn };
  })()`);
  check("M13.6f", "设置页『网关信息』分区显示本机回环网关地址并带复制按钮（未改区可见性不回归）",
    /^https?:\/\/127\.0\.0\.1:\d+/.test(gatewayInfo.value) && gatewayInfo.hasCopy,
    JSON.stringify(gatewayInfo));

  await browser.clickSelector('[data-action="pricing-default-ratio"][data-value="0.25"]');
  await browser.waitFor(`document.querySelector('[data-pricing-default]')?.value === "0.25"`, T(8000));
  const ratioSaved = await poll(() => api("/api/pricing"), (p) => Number(p?.defaultCacheMultiplier) === 0.25, { sleep, tries: 30 });
  check("M13.6b", "修改默认倍率为 0.25x → 真实命中 PUT /api/pricing 并落盘",
    Number(ratioSaved?.defaultCacheMultiplier) === 0.25, JSON.stringify(ratioSaved?.defaultCacheMultiplier));

  await reload();
  await openPage("settings", `!!document.querySelector('[data-pricing-default]')`);
  await browser.waitFor(`document.querySelector('[data-pricing-default]')?.value === "0.25"`, T(10_000));
  const ratioPersisted = await j(`({ value: document.querySelector('[data-pricing-default]').value, active: !!document.querySelector('[data-action="pricing-default-ratio"][data-value="0.25"].active') })`);
  check("M13.6c", "F5 刷新后默认倍率 0.25x 真实留存", ratioPersisted.value === "0.25" && ratioPersisted.active, JSON.stringify(ratioPersisted));

  await browser.clickSelector('[data-pricing-table] > summary');
  await browser.waitFor(`document.querySelector('[data-pricing-table]')?.open === true`, T(5000));
  await browser.clickSelector('[data-pricing-cli="codex"] > summary');
  await browser.waitFor(`!!document.querySelector('[data-pricing-row="${codexModel}"] [data-pricing-field="input"]')`, T(8000));
  await browser.setInputValue(`[data-pricing-row="${codexModel}"] [data-pricing-field="input"]`, "1.25");
  const modelSaved = await poll(() => api("/api/pricing"),
    (p) => (p?.models || []).some((m) => (m.modelId || m.id) === codexModel && Number(m.inputPer1M) === 1.25),
    { sleep, tries: 30 });
  const row = (modelSaved?.models || []).find((m) => (m.modelId || m.id) === codexModel) || {};
  check("M13.6d", "修改 codex 模型输入单价为 1.25 → 真实命中 PUT /api/pricing 并落盘",
    Number(row.inputPer1M) === 1.25, JSON.stringify(row));

  await reload();
  await openPage("settings", `!!document.querySelector('[data-pricing-table]')`);
  await browser.clickSelector('[data-pricing-table] > summary');
  await browser.waitFor(`document.querySelector('[data-pricing-table]')?.open === true`, T(5000));
  await browser.clickSelector('[data-pricing-cli="codex"] > summary');
  await browser.waitFor(`!!document.querySelector('[data-pricing-row="${codexModel}"] [data-pricing-field="input"]')`, T(8000));
  const pricePersisted = await j(`document.querySelector('[data-pricing-row="${codexModel}"] [data-pricing-field="input"]').value`);
  check("M13.6e", "F5 刷新后模型单价 1.25 真实留存", pricePersisted === "1.25", `input=${pricePersisted}`);
}

/* ------------------------------------------------------------------ 13.7 update modal */

async function module13Updates({ browser, j, check, waitClosed, api, paths, sleep, reload }) {
  const errs0 = browser.consoleErrors.length;
  const req0 = browser.failedRequests.length;
  await browser.clickSelector('[data-action="check-updates"]');
  await browser.waitFor(`(document.querySelector('.modal')?.innerText || '').includes('CLI 引擎更新')`, T(20_000));
  const upd = await j(`(() => {
    const modal = document.querySelector('.modal');
    const rows = [...modal.querySelectorAll('.cli-upgrade-list .cli-upgrade-row')];
    return {
      all: modal.querySelector('[data-action="cli-upgrade-all"]')?.innerText.trim() || "",
      rows: rows.length,
      rowButtons: rows.map((r) => r.querySelector('[data-action="cli-upgrade-one"]')?.innerText.trim() || ""),
      versions: rows.map((r) => r.querySelector('.cli-upgrade-ver')?.innerText.trim() || ""),
      text: modal.innerText,
    };
  })()`);
  check("M13.7", "检查更新弹窗『CLI 引擎更新』分区含『全部升级』与单行『升级』控件",
    upd.all.includes("全部升级") && upd.rows >= 1 && upd.rowButtons.every((t) => t.includes("升级")) &&
    upd.versions.every((v) => v.includes("→")), JSON.stringify(upd));
  check("M13.7b", "更新弹窗无新增控制台报错 / HTTP ≥400",
    browser.consoleErrors.length === errs0 && browser.failedRequests.length === req0,
    JSON.stringify({ errors: browser.consoleErrors.slice(errs0), failed: browser.failedRequests.slice(req0) }));

  // ---- Real #27 upgrade queue: single, close window, F5 re-check, then batch ------------------
  const idle = await api("/api/updates/cli-upgrade/status");
  check("M13.7c", "升级状态真实 HTTP 契约可用（未开始时为 inactive + 空 items）",
    idle.ok === true && idle.active === false && Array.isArray(idle.items), JSON.stringify(idle));

  // A zero-network npm stub lets the real daemon route finish a genuine version change.
  writeUpgradeFixtures(paths.fakeBin);
  const single = await api("/api/updates/cli-upgrade", { method: "POST", body: { engineId: "codex" } });
  check("M13.7d", "单条升级真实 POST 立即返回 202 队列快照",
    single.ok === true && single.active === true && single.items?.length === 1 &&
    single.items[0].engineId === "codex" && single.items[0].status !== "completed", JSON.stringify(single));

  // Close the modal mid-flight: the queue lives in the daemon, so a reload can still follow it.
  await browser.clickSelector('.modal [data-action="close-modal"]');
  await waitClosed(`!document.querySelector('.modal')`, T(8000), "关闭检查更新弹窗失败");
  await reload();
  await browser.clickSelector('[data-action="check-updates"]');
  await browser.waitFor(`(document.querySelector('.modal')?.innerText || '').includes('CLI 引擎更新')`, T(20_000));
  const settled = await poll(() => api("/api/updates/cli-upgrade/status"),
    (snapshot) => snapshot?.active === false, { sleep, tries: 60, delay: 250 });
  check("M13.7e", "关窗/F5 后后台单条升级仍完成且版本真实变化",
    settled?.items?.[0]?.status === "completed" && /9\.9\.9/.test(settled.items[0].actualVersion || ""),
    JSON.stringify(settled));
  await browser.waitFor(`/已更新|Updated/.test(document.querySelector('.cli-upgrade-list')?.innerText || '')`, T(12_000));
  const afterF5 = await j(`(() => ({
    list: document.querySelector('.cli-upgrade-list')?.innerText || "",
    progress: document.querySelector('.modal .field-hint')?.innerText || "",
  }))()`);
  check("M13.7f", "F5 回看单条升级行显示『已更新』（状态来自真实 HTTP 接口）",
    /已更新/.test(afterF5.list), JSON.stringify(afterF5));

  const batch = await api("/api/updates/cli-upgrade", {
    method: "POST", body: { engineIds: ["codex", "qoder"] },
  });
  check("M13.7g", "批量升级真实 POST 返回 2 行队列",
    batch.ok === true && batch.items?.length === 2, JSON.stringify(batch));
  const batchDone = await poll(() => api("/api/updates/cli-upgrade/status"),
    (snapshot) => snapshot?.active === false && (snapshot?.items || []).length === 2 &&
      snapshot.items.every((item) => item.status === "completed"),
    { sleep, tries: 80, delay: 250 });
  check("M13.7h", "批量升级两行均真实完成",
    (batchDone?.items || []).length === 2 && batchDone.items.every((item) => item.status === "completed"),
    JSON.stringify(batchDone));
  await reload();
  await browser.clickSelector('[data-action="check-updates"]');
  await browser.waitFor(`(document.querySelector('.modal')?.innerText || '').includes('CLI 引擎更新')`, T(20_000));
  await browser.waitFor(`/已处理 2\\/2/.test(document.querySelector('.modal')?.innerText || '')`, T(12_000));
  const batchUi = await j(`document.querySelector('.modal')?.innerText || ""`);
  check("M13.7i", "F5 后批量升级进度 2/2 真实回看", /已处理 2\/2/.test(batchUi), batchUi.slice(0, 240));

  await browser.clickSelector('.modal [data-action="close-modal"]');
  await waitClosed(`!document.querySelector('.modal')`, T(8000), "关闭检查更新弹窗失败");
}

/* ------------------------------------------------------------------ 13.10 account unbind / re-login */

async function module13Accounts({ browser, j, reload, openPage, check, api, paths, sleep, waitClosed }) {
  // Give the fake Codex CLI a stable identity so the #1 fingerprint is real and reproducible.
  const identity = {
    tokens: { account_id: "qa-main-account", access_token: "qa-main-access-token" },
    account_id: "qa-main-account",
    auth_mode: "chatgpt",
  };
  fs.mkdirSync(path.join(paths.fakeHome, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(paths.fakeHome, ".codex", "auth.json"), JSON.stringify(identity), "utf8");

  const before = await api("/api/cli-engines/codex/accounts?force=1");
  const main = (before.profiles || []).find((profile) => profile.id === "default");
  check("M13.10a", "codex 主账号 #1 带稳定账号指纹", Boolean(main?.accountFingerprint), JSON.stringify(before.profiles || []));

  const unbound = await api("/api/cli-engines/codex/accounts/default", { method: "DELETE" });
  check("M13.10b", "主账号 #1 解绑成功且返回 unbound 标记",
    unbound.ok === true && unbound.unbound === true, JSON.stringify(unbound));
  const afterUnbind = await api("/api/cli-engines/codex/accounts?force=1");
  check("M13.10c", "解绑后公开账号列表为空、account 为 null",
    Array.isArray(afterUnbind.profiles) && afterUnbind.profiles.length === 0 && afterUnbind.account === null,
    JSON.stringify({ profiles: afterUnbind.profiles, account: afterUnbind.account }));

  // F5 must not resurrect #1: the public list stays empty and the hidden marker keeps it disabled.
  await reload();
  await openPage("providers", `!!document.querySelector('[data-action="cd-open"][data-engine="codex"]')`);
  const state = await api("/api/state");
  const marker = (state.settings?.cliAccountProfiles?.codex || []).find((profile) => profile.id === "default");
  check("M13.10d", "F5 后 #1 解绑状态持久化（公开列表为空 + 隐藏 unbound 标记）",
    (state.cliAccountProfiles?.codex || []).length === 0 && marker?.defaultAccountUnbound === true &&
    state.cliDefaultAccountUnbound?.codex === true,
    JSON.stringify({ public: state.cliAccountProfiles?.codex, marker, flag: state.cliDefaultAccountUnbound?.codex }));
  await browser.clickSelector('[data-action="cd-open"][data-engine="codex"]');
  await browser.waitFor(`/解绑|unbound/i.test(document.querySelector('.cli-detail-card')?.innerText || '')`, T(10_000));
  const unboundUi = await j(`(() => ({
    hint: document.querySelector('.cli-detail-card')?.innerText || "",
    resurrected: !!document.querySelector('.cli-detail-acc-row[data-cd-acc-row="default"]'),
  }))()`);
  check("M13.10e", "F5 后 UI 不复活 #1 账号行，只显示已解绑恢复提示",
    !unboundUi.resurrected && /解绑/.test(unboundUi.hint), JSON.stringify(unboundUi));
  await browser.clickSelector('.modal [data-action="close-modal"]');
  await waitClosed(`!document.querySelector('.modal')`, T(8000), "关闭 CLI 详情弹窗失败");

  // Same-fingerprint re-login on a new isolated profile must restore #1 and drop the duplicate.
  const added = await api("/api/cli-engines/codex/accounts", { method: "POST", body: { label: "QA same account" } });
  const extra = added.profile?.id;
  check("M13.10f", "可新增隔离副账号用于同指纹重登", Boolean(extra), JSON.stringify(added));
  const profileDir = path.join(paths.dataDir, "cli-profiles", "codex", extra);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, "auth.json"), JSON.stringify(identity), "utf8");
  const login = await api("/api/cli-engines/codex/login", {
    method: "POST", body: { profileId: extra, autoOpen: false },
  });
  const loginOk = await poll(() => api("/api/cli-engines/codex/login"),
    (payload) => payload?.login?.status === "succeeded", { sleep, tries: 40 });
  check("M13.10g", "同指纹副号登录真实路由成功（登录会话最终 succeeded）",
    login.ok === true && loginOk?.login?.status === "succeeded",
    JSON.stringify({ ok: login.ok, initial: login.login?.status, final: loginOk?.login?.status, error: loginOk?.login?.error }));
  const restored = await poll(() => api("/api/cli-engines/codex/accounts?force=1"),
    (payload) => (payload?.profiles || []).some((profile) => profile.id === "default") &&
      !(payload?.profiles || []).some((profile) => profile.id === extra),
    { sleep, tries: 40 });
  check("M13.10h", "同指纹重登恢复主槽位 #1 并去重删除副号",
    (restored?.profiles || []).some((profile) => profile.id === "default") &&
    !(restored?.profiles || []).some((profile) => profile.id === extra) &&
    restored.profiles.every((profile) => profile.accountFingerprint === main.accountFingerprint),
    JSON.stringify(restored?.profiles));

  await reload();
  await openPage("providers", `!!document.querySelector('[data-action="cd-open"][data-engine="codex"]')`);
  await browser.clickSelector('[data-action="cd-open"][data-engine="codex"]');
  await browser.waitFor(`!!document.querySelector('.cli-detail-acc-row[data-cd-acc-row="default"] [data-action="cd-toggle-default"][aria-checked="true"]')`, T(10_000));
  // Assert the OBSERVED state, not a literal: the switch must really report aria-checked="true".
  const mainToggle = await j(`(() => {
    const el = document.querySelector('.cli-detail-acc-row[data-cd-acc-row="default"] [data-action="cd-toggle-default"]');
    return { present: !!el, ariaChecked: el?.getAttribute("aria-checked") || "", pressed: el?.getAttribute("aria-pressed") || "" };
  })()`);
  check("M13.10i", "F5 后 #1 恢复为已启用主账号（aria-checked=true）",
    mainToggle.present && (mainToggle.ariaChecked === "true" || mainToggle.pressed === "true"),
    JSON.stringify(mainToggle));
  await browser.clickSelector('.modal [data-action="close-modal"]');
  await waitClosed(`!document.querySelector('.modal')`, T(8000), "关闭 CLI 详情弹窗失败");
}

/* ------------------------------------------------------------------ 13.8 worktree grouping + steer */

function writeJobFixtures(paths, { client }) {
  const jobsDir = path.join(paths.dataDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const now = Date.now();
  const worktreeCwd = path.join(paths.projW, ".worktrees", "job_qa_wt");
  const rows = [
    {
      jobId: "qa_wt_origin", title: "QA Worktree 任务", cwd: worktreeCwd, originCwd: paths.projW,
      worktree: { repoRoot: paths.projW, path: worktreeCwd }, status: "completed",
      startedAt: now - 90_000, finishedAt: now - 80_000,
    },
    {
      jobId: "qa_wt_plain", title: "QA 普通任务", cwd: paths.projW, originCwd: paths.projW,
      status: "completed", startedAt: now - 60_000, finishedAt: now - 50_000,
    },
  ];
  for (const row of rows) {
    fs.writeFileSync(path.join(jobsDir, `${row.jobId}.status.json`), JSON.stringify({
      jobId: row.jobId, role: "hephaestus", slot: "qa", title: row.title, cwd: row.cwd,
      originCwd: row.originCwd, ...(row.worktree && { worktree: row.worktree }),
      engine: "qa-sleep", modelId: "cli:qa-sleep:default", status: row.status,
      startedAt: row.startedAt, finishedAt: row.finishedAt, elapsedSec: 10, activityCount: 1,
      lastSummary: "QA fixture", hitRate: null, contextPct: null, client,
    }), "utf8");
  }
  fs.writeFileSync(path.join(jobsDir, "qa_wt_origin.events.json"), JSON.stringify({
    prompt: "",
    activities: [
      { id: "qa-steer-1", kind: "steer", summary: "QA MCP 纠偏", detail: "请优先修复这个真实问题",
        steerSource: "mcp", steerClientName: "Antigravity", ts: new Date(now - 85_000).toISOString() },
    ],
  }), "utf8");
}

async function module13Worktree({ browser, j, reload, openPage, check, api, paths, sleep }) {
  const client = { clientId: "qa-wt-upstream", clientLabel: "QA Worktree Upstream", iconKey: "cursor" };
  writeJobFixtures(paths, { client });
  if (!(await waitForExternalJobs(api, sleep, ["qa_wt_origin", "qa_wt_plain"]))) {
    throw new Error("daemon never indexed the external worktree/steer fixtures");
  }
  await reload();
  await openPage("activity", `[...document.querySelectorAll('.act-group-name')].some((n) => n.textContent.trim() === 'qa-worktree-origin')`);
  const groups = await j(`[...document.querySelectorAll('.act-group-block')].map((g) => ({
    name: g.querySelector('.act-group-name')?.textContent.trim() || "",
    total: Number(g.querySelector('.act-group-total')?.textContent.trim() || 0),
    text: g.innerText,
  }))`);
  const group = groups.find((g) => g.name === "qa-worktree-origin");
  check("M13.8a", "带 originCwd 的 Worktree 任务与普通任务归在同一原项目组（无 job_xxxx 假分组）",
    !!group && group.total === 2 && /QA Worktree 任务/.test(group.text) && /QA 普通任务/.test(group.text) &&
    !groups.some((g) => /^job_[0-9a-f]+$/i.test(g.name)), JSON.stringify(groups.map((g) => ({ name: g.name, total: g.total }))));

  // Real job-detail route: worktree metadata and the MCP steer attribution must survive the API.
  const detail = await api("/api/jobs/qa_wt_origin");
  const steerActivity = (detail?.job?.activities || []).find((activity) => activity.kind === "steer");
  check("M13.8c", "GET /api/jobs/:id 真实路由回传 Worktree 元数据与 MCP steer 归属",
    detail?.ok === true && detail.job.worktree?.repoRoot === paths.projW &&
    steerActivity?.steerSource === "mcp" && steerActivity?.steerClientName === "Antigravity",
    JSON.stringify({ ok: detail?.ok, worktree: detail?.job?.worktree, steer: steerActivity }));

  await browser.clickSelector('[data-action="act-select"][data-job="qa_wt_origin"]');
  await browser.waitFor(`!!document.querySelector('.act-steer-msg')`, T(10_000));
  const steer = await j(`(() => {
    const head = document.querySelector('.act-steer-head')?.innerText.trim() || "";
    return { head, fromMcp: !!document.querySelector('.act-steer-msg.from-mcp'), body: document.querySelector('.act-steer-body')?.innerText.trim() || "" };
  })()`);
  check("M13.8b", "MCP steer 来源气泡头显示『Antigravity · 运行中纠偏』而非『你 · 运行中纠偏』",
    steer.head.includes("Antigravity · 运行中纠偏") && !steer.head.includes("你 · 运行中纠偏") &&
    steer.fromMcp && steer.body.includes("请优先修复"), JSON.stringify(steer));
}

/* ------------------------------------------------------------------ entry */

export async function module13(ctx) {
  const { check, sleep } = ctx;
  await module13Sidebar(ctx);
  await module13Tray(ctx);
  await module13Providers(ctx);
  await module13Queue(ctx);
  await module13Observability(ctx);
  await module13Pricing(ctx);
  await module13Updates(ctx);
  await module13Accounts(ctx);
  await module13Worktree(ctx);
  // A single final sweep keeps the module honest even if an intermediate wait was lenient.
  check("M13.9", "波次 3 全流程零控制台报错、零 HTTP ≥400",
    ctx.browser.consoleErrors.length === 0 && ctx.browser.failedRequests.length === 0,
    JSON.stringify({ errors: ctx.browser.consoleErrors.slice(0, 3), failed: ctx.browser.failedRequests.slice(0, 3) }));
  await sleep(0);
}
