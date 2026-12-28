/**
 * Pool A black-box QA, part 3 — sidebar master switch (module 1), strategy card and
 * editor modal (module 2) and the dual-role queues / tiers (module 3).
 *
 * Split out of qa_pool_a.mjs to keep every QA file inside the single-file budget.
 * Every primitive (browser / j / reload / check / api) arrives through `ctx`; nothing
 * here mocks or intercepts a request.
 */

export const MASTER = '.sidebar-foot [data-action="toggle-master"]';
const COMPACT_MASTER = '.sidebar-power.compact[data-action="toggle-master"]';
const CUSTOM_STRATEGY = "QA 自定义策略";
const RESTORE_TARGET = "均衡主力";
const EDITED_PROMPT = "QA 临时改写的调度提示词（保存后应可被『恢复默认』还原）";

/* ------------------------------------------------------------------ module 1 */

export async function module1({ browser, j, reload, check }) {
  // #25 — the old gateway chip (with 127.0.0.1:3426) is gone from the sidebar footer; it now
  // holds the live queue-quota strip above the single global master switch.
  const place = await j(`(() => {
    const foot = document.querySelector('.sidebar-foot');
    const master = document.querySelector('${MASTER}');
    const quota = foot.querySelector('.sidebar-quota');
    return {
      inSidebarFoot: !!master,
      inContent: !!document.querySelector('.content [data-action="toggle-master"]'),
      hasQuotaStrip: !!quota,
      quotaAboveMaster: !!quota && quota.getBoundingClientRect().bottom <= master.getBoundingClientRect().top + 1,
      hasGatewayChip: !!foot.querySelector('.gateway-chip'),
      leaksGatewayIp: /127\\.0\\.0\\.1:/.test(foot.innerText),
    };
  })()`);
  check("M1.1", "全局总开关位于侧栏底部、额度条在其上方且底栏无网关 IP",
    place.inSidebarFoot && !place.inContent && place.hasQuotaStrip && place.quotaAboveMaster &&
    !place.hasGatewayChip && !place.leaksGatewayIp, JSON.stringify(place));

  const isOn = () => j(`document.querySelector('${MASTER}').getAttribute('aria-checked') === 'true'`);
  const toggle = async (id, want, title) => {
    if ((await isOn()) !== want) await browser.clickSelector(MASTER);
    await browser.waitFor(`document.querySelector('${MASTER}').getAttribute('aria-checked') === '${want}'`, 8000);
    await reload();
    const after = await isOn();
    check(id, title, after === want, `reload 后 aria-checked=${after}`);
  };
  await toggle("M1.2", true, "打开总开关 → reload 仍为开启");
  await toggle("M1.3", false, "关闭总开关 → reload 仍为关闭");
  await toggle("M1.4", true, "再次打开总开关 → reload 仍为开启");

  // Narrow viewport: the sidebar collapses to an icon rail and the switch becomes a
  // single power button. It must still be hit-testable and must still really toggle.
  await browser.setViewport(780, 800);
  await browser.waitFor(`!!document.querySelector('${COMPACT_MASTER}')`, 8000);
  const compact = await j(`(() => {
    const el = document.querySelector('${COMPACT_MASTER}');
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { w: r.width, h: r.height, onTop: !!hit && (hit === el || el.contains(hit)), checked: el.getAttribute('aria-checked') };
  })()`);
  check("M1.5", "窄窗口侧栏收起态总开关为独立电源按钮且命中测试通过",
    compact.w > 0 && compact.h > 0 && compact.onTop && compact.checked === "true", JSON.stringify(compact));

  await browser.clickSelector(COMPACT_MASTER);
  await browser.waitFor(`document.querySelector('${COMPACT_MASTER}').getAttribute('aria-checked') === 'false'`, 8000);
  await reload();
  const narrowOff = await j(`document.querySelector('${COMPACT_MASTER}').getAttribute('aria-checked')`);
  check("M1.6", "窄栏点击总开关 → 关闭并 reload 保持", narrowOff === "false", `reload 后 aria-checked=${narrowOff}`);

  await browser.clickSelector(COMPACT_MASTER);
  await browser.waitFor(`document.querySelector('${COMPACT_MASTER}').getAttribute('aria-checked') === 'true'`, 8000);
  await reload();
  const narrowOn = await j(`document.querySelector('${COMPACT_MASTER}').getAttribute('aria-checked')`);
  check("M1.7", "窄栏再次点击 → 重新开启并 reload 保持", narrowOn === "true", `reload 后 aria-checked=${narrowOn}`);

  await browser.setViewport(1280, 860);
  await browser.waitFor(`!document.querySelector('${COMPACT_MASTER}')`, 8000);
  await reload();
  const wide = await j(`({ compact: !!document.querySelector('${COMPACT_MASTER}'), full: !!document.querySelector('.sidebar-power .switch[data-action="toggle-master"]'), on: document.querySelector('${MASTER}').getAttribute('aria-checked') })`);
  check("M1.8", "恢复桌面宽度后回到完整侧栏且总开关仍为开启", !wide.compact && wide.full && wide.on === "true", JSON.stringify(wide));
}

/* ------------------------------------------------------------------ module 2 */

const strategies = (j) => j(`[...new Set([...document.querySelectorAll('[data-action="strategy-activate"]')].map((e) => e.dataset.strategy))]
  .map((id) => {
    const el = document.querySelector('[data-action="strategy-activate"][data-strategy="' + id + '"]');
    return { id, name: el.textContent.trim(), active: el.getAttribute('aria-pressed') === 'true' };
  })`);
const visibleStrategy = (name) =>
  `[...document.querySelectorAll('[data-action="strategy-activate"]')].find((e) => e.textContent.trim() === ${JSON.stringify(name)} && e.getClientRects().length > 0)`;

async function clickStrategy(browser, j, name) {
  const expr = visibleStrategy(name);
  if (!(await j(`!!(${expr})`))) {
    await browser.clickSelector('[data-action="strategy-more"]');
    await browser.waitFor(`!!(${expr})`, 5000);
  }
  await browser.clickEl(expr);
}

export async function module2({ browser, j, reload, check, api, waitClosed }) {
  const before = await strategies(j);
  const builtins = ["按序兜底", "日常省钱", "均衡主力", "质量拉满", "极致速度"];
  check("M2.1", "内置 5 个策略齐全", before.length === 5 && builtins.every((n) => before.some((s) => s.name === n)), before.map((s) => s.name).join(" | "));

  await clickStrategy(browser, j, "均衡主力");
  await browser.waitFor(`[...document.querySelectorAll('[data-action="strategy-activate"]')].some((e) => e.textContent.trim() === "均衡主力" && e.getAttribute("aria-pressed") === "true")`, 8000);
  await reload();
  check("M2.2", "切换生效策略 → reload 后仍生效", (await strategies(j)).some((s) => s.name === "均衡主力" && s.active));

  await browser.clickSelector('[data-action="strategy-edit"]');
  await browser.waitFor(`!!document.querySelector('#strategy-edit-select')`, 8000);
  await browser.setInputValue("#strategy-edit-select", "");
  await browser.waitFor(`document.querySelector('.modal-title')?.textContent.includes('新建') === true`, 5000);
  await browser.setInputValue("#strategy-name", CUSTOM_STRATEGY);
  await browser.setInputValue("#strategy-description", "QA 自动化验证用");
  await browser.setInputValue("#strategy-prompt", "QA 调度提示词");
  await browser.clickSelector('[data-action="strategy-save"]');
  await browser.waitFor(`!document.querySelector('[data-action="strategy-save"]')`, 8000);
  await reload();
  const created = await strategies(j);
  check("M2.3", "下拉框新建自定义策略 → reload 后存在且未误改生效策略",
    created.length === 6 && created.some((s) => s.name === CUSTOM_STRATEGY) && created.some((s) => s.name === "均衡主力" && s.active),
    created.map((s) => `${s.name}${s.active ? "*" : ""}`).join(" | "));

  await browser.clickSelector('[data-action="strategy-edit"]');
  await browser.waitFor(`!!document.querySelector('#strategy-edit-select')`, 8000);
  const customId = await j(`[...document.querySelectorAll('#strategy-edit-select option')].find((o) => o.textContent.includes(${JSON.stringify(CUSTOM_STRATEGY)})).value`);
  await browser.setInputValue("#strategy-edit-select", customId);
  // The picker re-renders asynchronously: wait until the custom strategy really loaded.
  await browser.waitFor(`document.querySelector('#strategy-name')?.value === ${JSON.stringify(CUSTOM_STRATEGY)} && !!document.querySelector('[data-action="strategy-delete"]')`, 8000);
  await browser.clickSelector('[data-action="strategy-delete"]');
  await browser.waitFor(`document.querySelector('[data-action="strategy-delete"]')?.textContent.includes('确认删除') === true`, 5000);
  await browser.clickSelector('[data-action="strategy-delete"]');
  await waitClosed(`!document.querySelector('[data-action="strategy-save"]')`, 8000, "删除自定义策略后弹窗未关闭");
  await reload();
  const gone = await strategies(j);
  check("M2.4", "删除自定义策略 → reload 后已消失", gone.length === 5 && !gone.some((s) => s.name === CUSTOM_STRATEGY), gone.map((s) => s.name).join(" | "));

  // Built-in strategy: rewrite the prompt, then prove 「恢复默认」 really restores the
  // shipped text instead of being a no-op shell.
  const original = (await api("/api/settings")).settings.smartStrategies.find((s) => s.name === RESTORE_TARGET);
  if (!original?.builtin || !original.prompt) throw new Error(`built-in strategy ${RESTORE_TARGET} missing from /api/settings`);
  await browser.clickSelector('[data-action="strategy-edit"]');
  await browser.waitFor(`!!document.querySelector('#strategy-edit-select')`, 8000);
  await browser.setInputValue("#strategy-edit-select", original.id);
  await browser.waitFor(`document.querySelector('#strategy-prompt')?.value === ${JSON.stringify(original.prompt)}`, 8000);
  await browser.setInputValue("#strategy-prompt", EDITED_PROMPT);
  await browser.clickSelector('[data-action="strategy-save"]');
  await browser.waitFor(`!document.querySelector('[data-action="strategy-save"]')`, 8000);
  await reload();
  const edited = (await api("/api/settings")).settings.smartStrategies.find((s) => s.id === original.id);
  check("M2.5", "改写内置策略提示词并保存 → 后端真实落库为改写值", edited.prompt === EDITED_PROMPT, JSON.stringify(edited.prompt.slice(0, 60)));

  await browser.clickSelector('[data-action="strategy-edit"]');
  await browser.waitFor(`!!document.querySelector('#strategy-edit-select')`, 8000);
  await browser.setInputValue("#strategy-edit-select", original.id);
  await browser.waitFor(`document.querySelector('#strategy-prompt')?.value === ${JSON.stringify(EDITED_PROMPT)} && !!document.querySelector('[data-action="strategy-restore"]')`, 8000);
  await browser.clickSelector('[data-action="strategy-restore"]');
  await browser.waitFor(`document.querySelector('#strategy-prompt')?.value === ${JSON.stringify(original.prompt)}`, 8000);
  await browser.clickSelector('[data-action="close-modal"]');
  await browser.waitFor(`!document.querySelector('[data-action="strategy-save"]')`, 8000);
  await reload();
  const restored = (await api("/api/settings")).settings.smartStrategies.find((s) => s.id === original.id);
  check("M2.6", "点击『恢复默认』→ 提示词真正还原为内置原文并持久化",
    restored.prompt === original.prompt && restored.prompt !== EDITED_PROMPT, JSON.stringify(restored.prompt.slice(0, 60)));

  // Overflow: narrow the viewport until the pill row cannot fit and the 「更多 (N) ▾」
  // popover has to appear, then open it and read the overflow rows.
  await browser.setViewport(420, 800);
  await browser.waitFor(`(() => { const b = document.querySelector('[data-action="strategy-more"]'); return !!b && !b.closest('[data-strategy-more]').hidden; })()`, 8000);
  const more = await j(`(() => {
    const toggle = document.querySelector('[data-action="strategy-more"]');
    return { label: toggle.textContent.trim(), hiddenPills: [...document.querySelectorAll('.strategy-pill')].filter((p) => p.hidden).length };
  })()`);
  check("M2.7", "窄宽度下放不下的策略自动收进『更多 (N) ▾』", /更多 \(\d+\)/.test(more.label) && more.hiddenPills > 0, JSON.stringify(more));

  await browser.clickSelector('[data-action="strategy-more"]');
  await browser.waitFor(`document.querySelector('#strategy-overflow')?.hidden === false`, 5000);
  const pop = await j(`(() => {
    const box = document.querySelector('#strategy-overflow');
    const rows = [...box.querySelectorAll('[data-strategy-row]')].filter((r) => !r.hidden && r.getClientRects().length > 0);
    return {
      open: box.hidden === false,
      hint: box.querySelector('.field-hint')?.textContent.trim() || "",
      names: rows.map((r) => r.querySelector('[data-action="strategy-activate"]').textContent.trim()),
      pins: rows.filter((r) => r.querySelector('[data-action="strategy-pin"]')).length,
      edits: rows.filter((r) => r.querySelector('[data-action="strategy-edit"]')).length,
      hiddenPills: [...document.querySelectorAll('.strategy-pill')].filter((p) => p.hidden).length,
    };
  })()`);
  check("M2.8", "点击『更多 (N) ▾』展开浮层并列出溢出条目（含置顶/编辑入口）",
    pop.open && pop.names.length > 0 && pop.names.length === pop.hiddenPills && pop.pins === pop.names.length && pop.edits === pop.names.length && pop.hint.includes("拖拽"),
    JSON.stringify(pop));

  await browser.clickSelector('[data-action="strategy-more"]');
  await browser.waitFor(`document.querySelector('#strategy-overflow')?.hidden === true`, 5000);
  await browser.setViewport(1280, 860);
  await browser.waitFor(`document.querySelector('[data-strategy-more]').hidden === true`, 8000);
}

/* ------------------------------------------------------------------ module 3 */

export async function module3({ browser, j, reload, check, api }) {
  const cards = await j(`[...document.querySelectorAll('.role-card')].map((c) => ({
    smartSwitches: [...c.querySelectorAll('[role="switch"], .switch, input[type="checkbox"]')]
      .filter((e) => [e.getAttribute('aria-label') || '', e.title || '', e.textContent || ''].join(' ').includes('智能选型')).length,
    sessions: c.querySelectorAll('.session-list').length,
    masterSwitch: c.querySelectorAll('[data-action="toggle-master"]').length,
    tiers: c.querySelectorAll('[data-action="cycle-tier"]').length,
  }))`);
  check("M3.1", "角色卡片无独立『智能选型』开关、无陈旧会话列表且保留 T1～T4 梯队标签",
    cards.length === 2 && cards.every((c) => c.smartSwitches === 0 && c.sessions === 0 && c.masterSwitch === 0 && c.tiers > 0), JSON.stringify(cards));

  const tierText = () => j(`document.querySelector('.role-card [data-action="cycle-tier"]').textContent.trim()`);
  const t0 = await tierText();
  await browser.clickSelector('.role-card [data-action="cycle-tier"]');
  await browser.waitFor(`document.querySelector('.role-card [data-action="cycle-tier"]').textContent.trim() !== ${JSON.stringify(t0)}`, 8000);
  const t1 = await tierText();
  await reload();
  check("M3.2", "切换梯队 → reload 后保持", t1 !== t0 && (await tierText()) === t1, `${t0} → ${t1}`);

  await browser.clickText("梯队说明", ".role-card");
  await browser.waitFor(`document.querySelector('.role-card details.strategy-info')?.open === true`, 5000);
  check("M3.3", "点击『梯队说明』展开说明浮层", true, await j(`document.querySelector('.role-card .strategy-tooltip').textContent.trim()`));

  // Force a real difference on BOTH dimensions (model order and T1–T4 tier) before the
  // one-click sync, otherwise the sync assertion would pass on a no-op.
  const settings = await api("/api/settings");
  const seed = (settings.settings?.models || []).map((m) => m.id).filter(Boolean).slice(0, 2);
  if (seed.length < 2) throw new Error(`need 2 seeded models for the sync comparison, got ${seed.length}`);
  await api("/api/settings", {
    method: "POST",
    body: {
      roles: {
        oracle: { queue: [seed[0], seed[1]], queueTiers: { [seed[0]]: "T1", [seed[1]]: "T4" } },
        hephaestus: { queue: [seed[1], seed[0]], queueTiers: { [seed[1]]: "T3", [seed[0]]: "T2" } },
      },
    },
  });
  const queues = () => j(`[...document.querySelectorAll('.role-card')].map((c) => [...c.querySelectorAll('.queue-model-name')].map((n) => n.textContent.trim()).join(','))`);
  const tiers = () => j(`[...document.querySelectorAll('.role-card')].map((c) => [...c.querySelectorAll('[data-action="cycle-tier"]')].map((n) => n.textContent.trim().slice(0, 2)).join(','))`);
  await reload();
  const preQ = await queues();
  const preT = await tiers();
  check("M3.4a", "同步前两角色队列顺序与梯队标签均已不同（造差生效）",
    preQ[0] !== preQ[1] && preT[0] !== preT[1] && preQ[0].length > 0 && preQ[1].length > 0,
    `order: ${preQ.join(" || ")} | tiers: ${preT.join(" || ")}`);

  await browser.clickSelector('[data-action="sync-role-queue"][data-role="oracle"]');
  await browser.waitFor(`!!document.querySelector('.toast') && document.querySelector('.toast').textContent.includes('已同步')`, 8000);
  const toast = await j(`document.querySelector('.toast').textContent.trim()`);
  const q1 = await queues();
  const t1b = await tiers();
  await reload();
  const q2 = await queues();
  const t2 = await tiers();
  check("M3.4", "一键同步队列到另一角色 → Toast + reload 后两角色队列一致",
    q1[0] === q1[1] && q2[0] === q2[1] && q2[0].length > 0 && q2[0].split(",").length === 2,
    `${toast} | ${q2.join(" || ")}`);
  check("M3.5", "一键同步同时覆盖 T1～T4 梯队 → reload 后两角色梯队标签逐一相同",
    t1b[0] === t1b[1] && t2[0] === t2[1] && t2[0].split(",").length === 2 && t2[0] !== preT[1],
    `tiers: ${t2.join(" || ")} (同步前 ${preT.join(" || ")})`);
}
