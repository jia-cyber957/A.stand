/**
 * Pool A black-box QA, part 2 — extensions import / internal hosting (modules 5+6) and
 * the live-task auto-grouping rail (module 7). Split out of qa_pool_a.mjs to keep every
 * QA file inside the single-file budget; all browser/HTTP primitives arrive via `ctx`.
 */
import fs from "node:fs";
import path from "node:path";

const SKILLS = [
  { dir: "qa-skill-one", name: "QA Skill One", marker: "QA_MANAGED_MARKER_ALPHA" },
  { dir: "qa-skill-two", name: "QA Skill Two", marker: "QA_MANAGED_MARKER_BETA" },
];
const MANUAL_SKILL = { name: "QA 手动新建 Skill", marker: "QA_MANUAL_MANAGED_MARKER" };
const cardNamed = (name) => `(n) => n.textContent.trim() === ${JSON.stringify(name)}`;

/**
 * #23 — the daemon reconciles externally written `.status.json` files on a 15s tick.
 * Poll `/api/state` until the fixtures are indexed instead of pretending they appear instantly.
 */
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

/** Modules 5 + 6: batch import, internal managed copies, disabled-switch contrast. */
export async function module5and6({ browser, j, reload, openPage, check, paths, sleep, cycleTheme }) {
  const { skillsRoot, dataDir } = paths;
  for (const skill of SKILLS) {
    const dir = path.join(skillsRoot, skill.dir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${skill.name}\ndescription: QA fixture ${skill.name}\n---\n\n${skill.marker}\n\nQA body for ${skill.name}.\n`, "utf8");
  }

  await openPage("extensions", `!!document.querySelector('[data-action="ext-import"]')`);
  await browser.clickSelector('[data-action="ext-import"]');
  await browser.waitFor(`!!document.querySelector('[data-ext-field="importPath"]')`, 8000);
  const picks = await j(`[...document.querySelectorAll('[data-action="ext-pick"]')].map((e) => e.textContent.trim())`);
  check("M5.1", "导入弹窗具备『选文件』『选文件夹』按钮",
    picks.length === 2 && picks.some((t) => t.includes("选文件")) && picks.some((t) => t.includes("选文件夹")), picks.join(" | "));

  await browser.setInputValue('[data-ext-field="importPath"]', skillsRoot);
  await browser.waitFor(`document.querySelectorAll('.ext-scan-row').length === 2`, 15_000);
  const scan = await j(`({
    rows: document.querySelectorAll('.ext-scan-row').length,
    checked: document.querySelectorAll('.ext-scan-check:checked').length,
    summary: document.querySelector('.ext-scan-summary')?.textContent.trim() || "",
    btn: document.querySelector('[data-action="ext-run-import"]').textContent.trim(),
  })`);
  check("M5.2", "扫描出 2 条可勾选 Skill 且按钮为『导入已选 (2)』",
    scan.rows === 2 && scan.checked === 2 && scan.btn.includes("导入已选 (2)") && scan.summary.includes("已发现 2 个 Skill（已选 2 个）"), JSON.stringify(scan));

  await browser.clickSelector('[data-action="ext-run-import"]');
  await browser.waitFor(`!document.querySelector('[data-action="ext-run-import"]')`, 15_000);
  await reload();
  await openPage("extensions", `!!document.querySelector('[data-action="ext-import"]')`);
  const names1 = await j(`[...document.querySelectorAll('.ext-name')].map((e) => e.textContent.trim())`);
  check("M5.3", "批量导入 2 条 → reload 后仍在列表", SKILLS.every((s) => names1.includes(s.name)), names1.join(" | "));

  // Re-scan the very same directory: both rows must now be greyed 「已存在」 and
  // unchecked by default, which disables the import button.
  await browser.clickSelector('[data-action="ext-import"]');
  await browser.waitFor(`!!document.querySelector('[data-ext-field="importPath"]')`, 8000);
  await browser.setInputValue('[data-ext-field="importPath"]', skillsRoot);
  await browser.waitFor(`document.querySelectorAll('.ext-scan-row').length === 2`, 15_000);
  const rescan = await j(`({
    rows: document.querySelectorAll('.ext-scan-row').length,
    exists: document.querySelectorAll('.ext-scan-row.exists').length,
    tags: [...document.querySelectorAll('.ext-scan-exists')].map((e) => e.textContent.trim()),
    checked: document.querySelectorAll('.ext-scan-check:checked').length,
    btn: document.querySelector('[data-action="ext-run-import"]').textContent.trim(),
    disabled: document.querySelector('[data-action="ext-run-import"]').disabled,
    summary: document.querySelector('.ext-scan-summary')?.textContent.trim() || "",
  })`);
  check("M5.4", "再次扫描同一目录 → 条目标灰『已存在』、默认未勾选且『导入已选 (0)』禁用",
    rescan.rows === 2 && rescan.exists === 2 && rescan.checked === 0 && rescan.disabled === true &&
    rescan.btn.includes("导入已选 (0)") && rescan.tags.length === 2 && rescan.tags.every((t) => t === "已存在") &&
    rescan.summary.includes("已选 0 个"),
    JSON.stringify(rescan));
  await browser.clickSelector('[data-action="close-modal"]');
  await browser.waitFor(`!document.querySelector('[data-action="ext-run-import"]')`, 8000);

  // Internal hosting: delete the external source tree, the imported entries must survive.
  fs.rmSync(skillsRoot, { recursive: true, force: true });
  await reload();
  await openPage("extensions", `!!document.querySelector('[data-action="ext-import"]')`);
  const names2 = await j(`[...document.querySelectorAll('.ext-name')].map((e) => e.textContent.trim())`);
  await browser.clickEl(`[...document.querySelectorAll('[data-action="ext-edit"]')].find((e) => e.getAttribute('aria-label').includes(${JSON.stringify(SKILLS[0].name)}))`);
  await browser.waitFor(`!!document.querySelector('[data-ext-field="content"]')`, 8000);
  const body = await j(`document.querySelector('[data-ext-field="content"]').value`);
  check("M6.1", "删除外部源目录后内部托管副本仍可读",
    !fs.existsSync(skillsRoot) && SKILLS.every((s) => names2.includes(s.name)) && body.includes(SKILLS[0].marker),
    `content=${JSON.stringify(body.slice(0, 48))}`);
  await browser.clickSelector('[data-action="close-modal"]');
  await browser.waitFor(`!document.querySelector('[data-ext-field="content"]')`, 8000);

  await browser.clickEl(`[...document.querySelectorAll('[data-action="ext-toggle"]')].find((e) => e.getAttribute('aria-label').includes(${JSON.stringify(SKILLS[1].name)}))`);
  await browser.waitFor(`!!document.querySelector('[data-action="ext-toggle-disabled"]')`, 8000);
  // The fold header re-renders right after the toggle PATCH; retry until it reports expanded.
  for (let i = 0; i < 4; i++) {
    if ((await j(`document.querySelector('[data-action="ext-toggle-disabled"]')?.getAttribute('aria-expanded')`)) === "true") break;
    await browser.clickSelector('[data-action="ext-toggle-disabled"]');
    await sleep(400);
  }
  await browser.waitFor(`!!document.querySelector('.ext-list.muted .ext-card .switch')`, 8000);
  const sw = () => j(`(() => {
    const cs = getComputedStyle(document.querySelector('.ext-list.muted .ext-card .switch'));
    return { opacity: cs.opacity, bg: cs.backgroundColor, border: cs.borderTopColor, theme: document.documentElement.dataset.theme };
  })()`);
  const solid = (c) => c.opacity === "1" && !/rgba\(0, 0, 0, 0\)/.test(c.bg) && !/rgba\(0, 0, 0, 0\)/.test(c.border);
  const c1 = await sw();
  await cycleTheme();
  const c2 = await sw();
  check("M6.2", "停用折叠区开关在明暗两套主题下均不透明且轨道有实色",
    c1.theme !== c2.theme && solid(c1) && solid(c2), JSON.stringify([c1, c2]));

  // Re-enable from the disabled fold, then prove it really came back after a reload.
  await browser.clickEl(`[...document.querySelectorAll('.ext-list.muted [data-action="ext-toggle"]')].find((e) => e.getAttribute('aria-label').includes(${JSON.stringify(SKILLS[1].name)}))`);
  await browser.waitFor(`![...document.querySelectorAll('.ext-list.muted [data-action="ext-toggle"]')].some((e) => e.getAttribute('aria-label').includes(${JSON.stringify(SKILLS[1].name)}))`, 8000);
  await reload();
  await openPage("extensions", `!!document.querySelector('[data-action="ext-import"]')`);
  const reEnabled = await j(`(() => {
    const named = ${cardNamed(SKILLS[1].name)};
    const active = [...document.querySelectorAll('.ext-list:not(.muted) .ext-card')].find((c) => named(c.querySelector('.ext-name')));
    return {
      inActive: !!active,
      on: active ? active.querySelector('[data-action="ext-toggle"]').getAttribute('aria-checked') : "",
      stillMuted: [...document.querySelectorAll('.ext-list.muted .ext-card')].some((c) => named(c.querySelector('.ext-name'))),
    };
  })()`);
  check("M6.3", "停用条目点击开关重新启用 → reload 后回到已启用列表且为开启态",
    reEnabled.inActive && reEnabled.on === "true" && !reEnabled.stillMuted, JSON.stringify(reEnabled));

  // Manual creation through the UI must also land an internal hosted copy on disk.
  await browser.clickSelector('[data-action="ext-new"]');
  await browser.waitFor(`!!document.querySelector('[data-ext-field="name"]')`, 8000);
  await browser.setInputValue('[data-ext-field="name"]', MANUAL_SKILL.name);
  await browser.setInputValue('[data-ext-field="description"]', "QA 界面手动新建条目");
  await browser.setInputValue('[data-ext-field="content"]', `${MANUAL_SKILL.marker}\n\nQA 手动新建的规则内容。`);
  await browser.clickSelector('[data-action="ext-save"]');
  await browser.waitFor(`!document.querySelector('[data-ext-field="name"]')`, 8000);
  await reload();
  await openPage("extensions", `!!document.querySelector('[data-action="ext-import"]')`);
  const names3 = await j(`[...document.querySelectorAll('.ext-name')].map((e) => e.textContent.trim())`);
  const managedRoot = path.join(dataDir, "extensions", "skills");
  const hosted = (fs.existsSync(managedRoot) ? fs.readdirSync(managedRoot) : [])
    .map((id) => path.join(managedRoot, id, "SKILL.md"))
    .filter((file) => fs.existsSync(file))
    .map((file) => ({ file, body: fs.readFileSync(file, "utf8") }));
  const hit = hosted.find((h) => h.body.includes(MANUAL_SKILL.marker));
  check("M6.4", "界面『+ 新建』手动建 Skill → reload 后仍在且内部托管目录已落盘",
    names3.includes(MANUAL_SKILL.name) && !!hit,
    `managed=${hit ? path.basename(path.dirname(hit.file)) : "none"} | hosted=${hosted.length}`);
}

/** Module 7: real zero-cost running jobs + cross-project / cross-upstream auto grouping. */
export async function module7({ browser, j, reload, openPage, check, api, mcpAsk, percentValues, paths, sleep }) {
  const { dataDir, projA, projB, pidFile } = paths;
  // Zero-cost "real running job": a custom headless CLI engine whose command is this very
  // node binary running a sleeper script. No network, no model provider, no tokens.
  const engineId = "qa-sleep";
  const sleeper = `const fs=require("node:fs");try{fs.appendFileSync(process.argv[1],process.pid+"\\n")}catch(e){};setTimeout(()=>{},600000)`;
  await api("/api/cli-engines", {
    method: "POST",
    body: { id: engineId, name: "QA Sleep", protocol: "headless", command: process.execPath, args: ["-e", sleeper, pidFile] },
  });
  const modelId = `cli:${engineId}:default`;
  const patch = {
    enabled: true,
    maxConcurrency: 6,
    activeStrategyId: "ordered",
    roles: { oracle: { queue: [modelId] }, hephaestus: { queue: [modelId] } },
  };
  let queued = false;
  for (let i = 0; i < 20 && !queued; i++) {
    await api("/api/settings", { method: "POST", body: patch });
    queued = (await api("/api/settings")).settings?.roles?.oracle?.queue?.[0] === modelId;
    if (!queued) await sleep(400);
  }
  if (!queued) throw new Error(`role queue never accepted ${modelId}`);

  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  const clientA = await api("/api/clients", { method: "POST", body: { label: "QA Upstream A", iconKey: "claude-code" } });
  const clientB = await api("/api/clients", { method: "POST", body: { label: "QA Upstream B", iconKey: "cursor" } });

  const jobsDir = path.join(dataDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const writeStatus = (name, row) => fs.writeFileSync(path.join(jobsDir, `${name}.status.json`), JSON.stringify(row), "utf8");
  const now = Date.now();
  for (let i = 0; i < 6; i++) {
    writeStatus(`qa_hist_${i}`, {
      jobId: `qa_hist_${i}`, role: "oracle", slot: `qa${i}`, title: `QA 历史任务 ${i + 1}`, cwd: projA,
      engine: engineId, modelId, status: "completed", startedAt: now - (120 - i) * 1000, finishedAt: now - (115 - i) * 1000,
      elapsedSec: 5, activityCount: 3, lastSummary: "QA history fixture", hitRate: null, contextPct: null,
      client: { clientId: clientA.client.id, clientLabel: clientA.client.label, iconKey: clientA.client.iconKey },
    });
  }
  if (!(await waitForExternalJobs(api, sleep, Array.from({ length: 6 }, (_, i) => `qa_hist_${i}`)))) {
    throw new Error("daemon never indexed the 6 external QA history fixtures");
  }

  const launches = [[clientA.token, projA], [clientA.token, projA], [clientA.token, projA], [clientB.token, projB], [clientB.token, projB], [clientB.token, projB]];
  const jobIds = [];
  for (let i = 0; i < launches.length; i++) {
    const [token, cwd] = launches[i];
    const res = await mcpAsk(token, { role: "oracle", cwd, prompt: `QA zero-cost job ${i + 1}`, title: `QA 运行中 ${i + 1}`, slot: `qa${i + 1}`, waitSec: 0 });
    const text = (res.content || []).map((c) => c.text || "").join("\n");
    const match = text.match(/job_[0-9a-f]{8}/);
    if (res.isError || !match) throw new Error(`job launch failed: ${text.slice(0, 300)}`);
    jobIds.push(match[0]);
  }
  check("M7.0", "6 个零成本真实任务已启动（自定义 headless CLI 引擎）", jobIds.length === 6, jobIds.join(","));

  await reload();
  await openPage("activity", `document.querySelectorAll('.act-pin-sec .act-item').length === 4`);
  const rail = await j(`({
    pinned: document.querySelectorAll('.act-pin-sec .act-item').length,
    fold: document.querySelector('[data-action="act-toggle-running"]')?.textContent.trim() || "",
    groups: [...document.querySelectorAll('.act-group-block')].map((g) => ({
      name: g.querySelector('.act-group-name').textContent.trim(),
      open: g.classList.contains('open'),
      items: g.querySelectorAll('.act-group-body .act-item').length,
      more: g.querySelector('[data-action="act-toggle-group-history"]')?.textContent.trim() || "",
      sticky: getComputedStyle(g.querySelector('.act-group-head')).position,
    })),
    collapseBtns: [...document.querySelectorAll('.act-rail button')].filter((b) => b.textContent.includes('收起')).length,
  })`);
  check("M7.1", "运行中超过 4 条后折叠为 4 条 + 『展开其余 2 个运行中』",
    rail.pinned === 4 && rail.fold.includes("展开其余 2 个运行中"), JSON.stringify({ pinned: rail.pinned, fold: rail.fold }));
  check("M7.2", "按项目目录 + 上游自动归为 2 组",
    rail.groups.length === 2 && rail.groups.map((g) => g.name).sort().join(",") === "qa-proj-alpha,qa-proj-beta", rail.groups.map((g) => g.name).join(" | "));
  const alpha = rail.groups.find((g) => g.name === "qa-proj-alpha");
  check("M7.3", "组内历史只显示 3 条并提供『展开其余 3 条』",
    alpha.open && alpha.items === 6 && alpha.more.includes("展开其余 3 条"), JSON.stringify(alpha));
  check("M7.4", "分组头 position: sticky 且无额外『收起』文字按钮",
    rail.groups.every((g) => g.sticky === "sticky") && rail.collapseBtns === 0,
    JSON.stringify({ sticky: rail.groups.map((g) => g.sticky), collapseBtns: rail.collapseBtns }));

  const alphaSel = `[...document.querySelectorAll('.act-group-block')].find((g) => g.querySelector('.act-group-name').textContent.trim() === 'qa-proj-alpha')`;
  await browser.clickEl(`${alphaSel}.querySelector('[data-action="act-toggle-group-history"]')`);
  await browser.waitFor(`${alphaSel}.querySelectorAll('.act-group-body .act-item').length === 9`, 8000);
  check("M7.5", "点击『展开其余 3 条』后显示组内全部 9 条", true);

  await browser.clickEl(`${alphaSel}.querySelector('.act-group-head')`);
  await browser.waitFor(`${alphaSel}.classList.contains('collapsed') === true`, 8000);
  const foldedItems = await j(`${alphaSel}.querySelectorAll('.act-item').length`);
  await browser.clickEl(`${alphaSel}.querySelector('.act-group-head')`);
  await browser.waitFor(`${alphaSel}.classList.contains('open') === true`, 8000);
  check("M7.6", "分组可折叠再展开", foldedItems === 0, `折叠时条目数=${foldedItems}`);

  await openPage("observability", `!!document.querySelector('.kpi-grid')`);
  const pcts = await percentValues();
  check("M7.7", "真实任务产生遥测后仍无 >100% 缓存命中率", pcts.every((v) => Number.isFinite(v) && v <= 100), JSON.stringify(pcts));

  // Same cwd, different upstream client: the rail must split on (cwd, upstream) instead
  // of merging everything that merely shares a directory.
  const splitNow = Date.now();
  for (let i = 0; i < 6; i++) {
    writeStatus(`qa_split_${i}`, {
      jobId: `qa_split_${i}`, role: "hephaestus", slot: `qs${i}`, title: `QA 同目录异上游 ${i + 1}`, cwd: projA,
      engine: engineId, modelId, status: "completed", startedAt: splitNow - (400 + i) * 1000, finishedAt: splitNow - (395 + i) * 1000,
      elapsedSec: 5, activityCount: 2, lastSummary: "QA split fixture", hitRate: null, contextPct: null,
      client: { clientId: clientB.client.id, clientLabel: clientB.client.label, iconKey: clientB.client.iconKey },
    });
  }
  if (!(await waitForExternalJobs(api, sleep, Array.from({ length: 6 }, (_, i) => `qa_split_${i}`)))) {
    throw new Error("daemon never indexed the 6 external QA split fixtures");
  }
  await reload();
  await openPage("activity", `document.querySelectorAll('.act-pin-sec .act-item').length === 4`);
  const split = await j(`[...document.querySelectorAll('.act-group-block')].map((g) => ({
    name: g.querySelector('.act-group-name').textContent.trim(),
    key: g.querySelector('.act-group-head').dataset.group,
    up: g.querySelector('.act-group-up')?.getAttribute('title') || "",
    total: Number(g.querySelector('.act-group-total')?.textContent.trim() || 0),
  }))`);
  const alphas = split.filter((g) => g.name === "qa-proj-alpha");
  check("M7.8", "同一 cwd 不同上游 → 按 (cwd, upstream) 拆成独立分组而非按目录合并",
    split.length === 3 && alphas.length === 2 &&
    alphas[0].key.split("::")[0] === alphas[1].key.split("::")[0] &&
    alphas[0].key.split("::")[1] !== alphas[1].key.split("::")[1] &&
    alphas[0].up !== alphas[1].up && alphas.every((g) => g.total > 0),
    JSON.stringify(split));

  // Real visual sticky: scroll the rail list far enough that an un-stuck header would
  // leave the scrollport, then measure where the header actually sits.
  const sticky = await j(`(() => {
    const list = document.querySelector('.act-rail-list');
    const block = [...document.querySelectorAll('.act-group-block')].find((g) => g.querySelector('.act-group-name').textContent.trim() === 'qa-proj-alpha');
    const head = block.querySelector('.act-group-head');
    const lr = list.getBoundingClientRect();
    const start = head.getBoundingClientRect().top - lr.top;
    const delta = start + 40;
    list.scrollTop = Math.min(delta, list.scrollHeight - list.clientHeight);
    const after = head.getBoundingClientRect().top - lr.top;
    const scrolled = list.scrollTop;
    const room = list.scrollHeight - list.clientHeight;
    list.scrollTop = 0;
    return { start, delta, scrolled, after, room };
  })()`);
  check("M7.9", "滚动任务列表后吸顶分组头实测仍贴紧滚动容器顶部",
    sticky.room > 0 && sticky.scrolled >= sticky.delta - 1 && sticky.start - sticky.scrolled < -1 && sticky.after >= -1 && sticky.after <= 16,
    JSON.stringify(sticky));
}
