/**
 * Pool A black-box QA, part 3 — modules 8–12 (#17–#21).
 *
 * Real daemon + real headless Chrome/Edge over CDP, real UI clicks/inputs and real
 * reload() persistence checks. No request interception, no mocked API, no paid calls
 * (QA_ALLOW_PAID=0). Fixtures live under ctx.paths so teardown() removes them.
 */
import fs from "node:fs";
import path from "node:path";

const q = JSON.stringify;
const txt = (j, sel) => j(`(document.querySelector(${q(sel)})?.textContent || "")`);
const badText = (j, sel) => j(`(document.querySelector(${q(sel)})?.textContent || "").match(/NaN|undefined|Infinity/g)`);
const num = (v) => Number(v) || 0;
const waitGone = async (target, sleep, tries = 20) => {
  for (let i = 0; i < tries && fs.existsSync(target); i++) await sleep(200);
  return !fs.existsSync(target);
};

export async function module8to12({ browser, j, reload, openPage, check, api, percentValues, cycleTheme, paths, sleep }) {
  /* ------------------------------------------------ M8 #17 CLI accounts / presets */
  // The redesigned provider page only blurs a real secret-bearing row, so seed one API channel
  // (base URL + key) to exercise the mask against shipped markup instead of an empty page.
  const maskChannel = await api("/api/channels", {
    method: "POST",
    body: { name: "QA Mask Channel", providerId: "custom", baseUrl: "https://qa.example.com/v1", apiKey: "qa-secret-key", modelNames: ["qa-mask-model"] },
  });
  await reload();
  await openPage("providers", `!!document.querySelector('[data-action="cli-open-catalog"]')`);
  const mask = await j(`(() => {
    const b = document.querySelector('[data-action="toggle-privacy-mask"]');
    return { active: !!b?.classList.contains("active"), text: b?.innerText || "" };
  })()`);
  await browser.clickSelector('[data-action="toggle-privacy-mask"]');
  await browser.waitFor(`!!document.querySelector('[data-action="toggle-privacy-mask"].active')`, 5000);
  const maskOn = await j(`(() => {
    const spans = [...document.querySelectorAll('.privacy-blur')];
    return {
      active: !!document.querySelector('[data-action="toggle-privacy-mask"].active'),
      blurred: spans.length,
      cssBlur: spans.length ? getComputedStyle(spans[0]).filter : "",
    };
  })()`);
  await browser.clickSelector('[data-action="toggle-privacy-mask"]');
  await browser.waitFor(`!document.querySelector('[data-action="toggle-privacy-mask"].active')`, 5000);
  check("M8.1", "隐私打码默认关闭，切换后启用 CSS 模糊并可恢复",
    !mask.active && maskOn.active && maskOn.blurred > 0 && /blur/.test(maskOn.cssBlur),
    JSON.stringify({ initial: mask, toggled: maskOn }));
  if (maskChannel?.channel?.id) await api(`/api/channels/${maskChannel.channel.id}`, { method: "DELETE" });

  await browser.clickSelector('[data-action="cli-open-catalog"]');
  await browser.waitFor(`document.querySelectorAll('.cli-preset-row').length >= 5`, 10_000);
  const rows = await j(`[...document.querySelectorAll('.cli-preset-row')].map((r) => r.innerText)`);
  const presets = {
    agy: ["Google Antigravity CLI"],
    copilot: ["GitHub Copilot CLI"],
    amp: ["Amp CLI"],
    grok: ["Grok CLI"],
    mimo: ["小米 MiMo CLI", "Xiaomi MiMo CLI"],
  };
  const missing = Object.entries(presets)
    .filter(([, labels]) => !rows.some((row) => labels.some((label) => row.includes(label))))
    .map(([id]) => id);
  check("M8.2", "官方 CLI 预设列表含 agy / copilot / amp / grok / mimo",
    missing.length === 0, `missing=${missing.join(",")} rows=${rows.length}`);
  await browser.clickSelector('.modal [data-action="close-modal"]');
  await browser.waitFor(`!document.querySelector('.modal')`, 8000);

  const note = "QA-Note-17";
  await api("/api/cli-engines/agy/accounts/default", { method: "PATCH", body: { note } });
  await reload();
  await openPage("providers", `!!document.querySelector('[data-action="cli-open-catalog"]')`);
  const accounts = await api("/api/cli-engines/agy/accounts");
  const def = (accounts.profiles || []).find((p) => p.id === "default" || p.isDefault) || accounts.account;
  check("M8.3", "账号备注 PATCH → reload 后 GET accounts 仍持久化",
    def?.note === note, JSON.stringify({ note: def?.note, profiles: accounts.profiles?.length }));

  // The daemon runs against an isolated HOME/PATH with a zero-network `agy` stub, so the tile is
  // guaranteed to exist: this assertion is unconditional (no silent "not installed" bypass).
  const agyState = (await api("/api/state")).engines?.agy || {};
  const hasTile = await j(`!!document.querySelector('[data-action="cd-open"][data-engine="agy"]')`);
  check("M8.4a", "隔离环境中的 agy 瓦片存在（fakeBin 离线 stub）", hasTile,
    `hasTile=${hasTile} installed=${agyState.installed} version=${agyState.version} binary=${agyState.binaryPath} status=${agyState.status}`);
  await browser.clickSelector('[data-action="cd-open"][data-engine="agy"]');
  await browser.waitFor(`(document.querySelector('.modal')?.innerText || '').includes(${q(note)})`, 10_000);
  const shown = (await txt(j, ".modal")).includes(note);
  check("M8.4", "CLI 详情弹窗渲染持久化账号备注 QA-Note-17", shown, "CLI 详情弹窗渲染 QA-Note-17");
  const renameButton = '.modal [data-action="cd-rename-profile"][data-profile="default"]';
  const renameInput = '.modal [data-cd-rename-input="default"]';
  const renameText = "QA Inline Rename";
  await browser.clickSelector(renameButton);
  await browser.waitFor(`document.activeElement?.matches(${q(renameInput)})`, 5000);
  await browser.setInputValue(renameInput, renameText);
  await j(`document.querySelector(${q(renameInput)}).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`);
  await browser.waitFor(`document.querySelector(${q(renameButton)})?.textContent.includes(${q(renameText)})`, 5000);
  await browser.clickSelector(renameButton);
  await browser.setInputValue(renameInput, "QA Discarded");
  await j(`document.querySelector(${q(renameInput)}).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
  await browser.waitFor(`document.querySelector(${q(renameButton)})?.textContent.includes(${q(renameText)})`, 5000);
  await browser.clickSelector(renameButton);
  await browser.setInputValue(renameInput, "QA Blur Name");
  await browser.clickSelector(".modal-title");
  await browser.waitFor(`document.querySelector(${q(renameButton)})?.textContent.includes("QA Blur Name")`, 5000);
  await reload();
  await openPage("providers", `!!document.querySelector('[data-action="cd-open"][data-engine="agy"]')`);
  await browser.clickSelector('[data-action="cd-open"][data-engine="agy"]');
  await browser.waitFor(`document.querySelector(${q(renameButton)})?.textContent.includes("QA Blur Name")`, 5000);
  check("M8.4b", "原地改名：回车保存、Esc取消、点击失焦保存，刷新仍正常",
    (await api("/api/cli-engines/agy/accounts")).account.note === "QA Blur Name", "CLI 详情真页面与账号 API 一致");
  await browser.clickSelector('.modal [data-action="close-modal"]');
  await browser.waitFor(`!document.querySelector('.modal')`, 8000);
  await api("/api/cli-engines/agy/accounts/default", { method: "PATCH", body: { note: "" } });
  const m8bad = await badText(j, ".content");
  check("M8.5", "供应商页无 NaN / undefined / Infinity 文案", m8bad === null, String(m8bad));

  /* ------------------------------------------------ M9 #18 honest review mode */
  await reload();
  await openPage("observability", `!!document.querySelector('.kpi-grid')`);
  const before = (await api("/api/state")).telemetry || {};
  fs.appendFileSync(path.join(paths.dataDir, "telemetry.jsonl"), `${JSON.stringify({
    ts: new Date().toISOString(), role: "oracle", engine: "codex", modelId: "codex-review-qa",
    jobKind: "review", cacheReported: false, hitRate: null, totalInputTokens: null, cachedInputTokens: null,
    usageSkipReason: "codex-review-subagent-usage-not-forwarded",
  })}\n`, "utf8");
  await reload();
  await openPage("observability", `!!document.querySelector('.obs-kpi-grid')`);
  let after = (await api("/api/state")).telemetry || {};
  for (let i = 0; i < 40 && num(after.unreportedReviewTurns) !== num(before.unreportedReviewTurns) + 1; i++) {
    await sleep(150);
    after = (await api("/api/state")).telemetry || {};
  }
  const pcts = await percentValues();
  check("M9.1", "观测页 KPI 百分比均 ≤100%", pcts.every((v) => Number.isFinite(v) && v <= 100), JSON.stringify(pcts));
  // Observability v2 no longer lists per-turn rows; the honest-review contract now lives in
  // the KPI card + telemetry counters (review turns stay outside the hit-rate denominator).
  const hitKpi = await j(`(() => {
    const cards = [...document.querySelectorAll('.obs-kpi-grid .kpi-card')];
    const card = cards.find((c) => /平均缓存命中率|Avg cache hit rate/.test(c.innerText)) || cards[2] || null;
    return { value: card?.querySelector('.kpi-value')?.textContent.trim() || "", sub: card?.querySelector('.kpi-sub')?.textContent.trim() || "" };
  })()`);
  // #18 "审查模式：上游未提供": the review turn carries no cache data, so the UI must say so
  // instead of rendering a fake hit rate. Observability v2 states this through the KPI card:
  // the denominator note must be visible and the value must be "—" (no reported turn at all)
  // or a real percentage — never a fabricated "0 / N" or a bare "0 %".
  const pageText = await txt(j, ".content");
  const value = hitKpi.value.trim();
  const covered = num(after.coverageTurns);
  // "—" is the honest value when no turn reported cache data; a percentage is honest only when
  // the denominator really has covered turns. A bare "0 %" with zero covered turns is fake.
  const honestValue = value === "—" || value === "-" || (covered > 0 && /^\d+(\.\d+)?\s*%$/.test(value));
  const fakeZero = covered === 0 && /^0(\.0+)?\s*%?$/.test(value);
  check("M9.2", "观测页对『审查模式：上游未提供』诚实展示：命中率显示 —（无上报轮次）而非假 0 / N，且分母说明可见",
    /未上报缓存的请求不计入分母|requests without cache data are excluded/.test(hitKpi.sub) &&
    !/0 \/ \d+/.test(value) && !fakeZero && honestValue && !/0 \/ \d+/.test(pageText),
    JSON.stringify({ kpi: hitKpi, coverage: covered, fakeZero, pageHasFakeRatio: /0 \/ \d+/.test(pageText) }));
  const honest = num(after.coverageTurns) === num(before.coverageTurns) &&
    num(after.reportedTurns) === num(before.reportedTurns) &&
    num(after.unreportedReviewTurns) === num(before.unreportedReviewTurns) + 1 &&
    (after.cumulativeHitRate ?? null) === (before.cumulativeHitRate ?? null);
  const fake = num(after.totalTurns) !== num(after.coverageTurns) && /0 \/ \d+/.test(hitKpi.value);
  check("M9.3", "review 轮次被剔除出覆盖率分母（无 0 / total 假命中率）", honest && !fake,
    JSON.stringify({ kpi: hitKpi, coverage: after.coverageTurns, total: after.totalTurns, reported: after.reportedTurns, review: after.unreportedReviewTurns }));
  const m9bad = await badText(j, ".content");
  check("M9.4", "观测页无 NaN / undefined / Infinity 文案", m9bad === null, String(m9bad));

  /* ------------------------------------------------ M10 #19 Codex no-auto-wake */
  await reload();
  await openPage("clients", `!!document.querySelector('[data-action="open-register"]')`);
  const clientsText = await txt(j, ".content");
  check("M10.1", "Clients 页展示 Codex 无后台自动唤醒提示且含『继续』",
    clientsText.includes("Codex 桌面暂不支持后台自动唤醒") && clientsText.includes("继续"), clientsText.length);

  const created = await api("/api/clients", { method: "POST", body: { name: "QA Codex Upstream", iconKey: "codex" } });
  const cid = created.client.id;
  // Draft invites (empty customName) are intentionally hidden from the list; naming the
  // client makes the real Codex row visible for the amber-tag + drawer assertions.
  await api(`/api/clients/${cid}`, { method: "PATCH", body: { customName: "QA Codex Upstream" } });
  await reload();
  await openPage("clients", `!!document.querySelector('[data-action="open-client"][data-client="${cid}"]')`);
  const row = await j(`(() => {
    const r = document.querySelector('[data-action="open-client"][data-client="${cid}"]');
    return { has: !!r, tags: r ? [...r.querySelectorAll('.tag.amber')].map((t) => t.innerText) : [] };
  })()`);
  check("M10.2", "临时 Codex 客户端行展示琥珀色『无后台自动唤醒』标签",
    row.has && row.tags.some((t) => t.includes("无后台自动唤醒")), JSON.stringify(row));
  await browser.clickSelector(`[data-action="open-client"][data-client="${cid}"] .client-main`);
  await browser.waitFor(`(document.querySelector('.drawer-panel')?.textContent || '').includes("Codex 唤醒方式")`, 10_000);
  const drawer = await txt(j, ".drawer-panel");
  check("M10.3", "客户端详情抽屉展示『Codex 唤醒方式』",
    drawer.includes("Codex 唤醒方式") && drawer.includes("继续"), drawer.slice(0, 120));
  await browser.clickSelector('.drawer-panel [data-action="close-modal"]');
  await browser.waitFor(`!document.querySelector('.drawer-panel')`, 8000);
  const deleted = await api(`/api/clients/${cid}`, { method: "DELETE" });
  check("M10.4", "临时 Codex 客户端已清理", deleted?.ok === true, `ok=${deleted?.ok}`);

  /* ------------------------------------------------ M11 #20 legacy quota wall removed */
  await reload();
  await openPage("providers", `!!document.querySelector('[data-action="cli-open-catalog"]')`);
  const quota = await j(`(() => {
    const content = document.querySelector('.content');
    const text = content.innerText;
    return {
      cards: content.querySelectorAll('.pv-card').length,
      wallSections: content.querySelectorAll('.plugin-section').length,
      wallGrids: content.querySelectorAll('.plugin-quota-grid').length,
      wallCards: content.querySelectorAll('.plugin-quota-grid .plugin-card').length,
      wallTitle: /官方额度|插件额度/.test(text),
      refreshAll: !!content.querySelector('[data-action="plugin-refresh-all"]'),
      text,
    };
  })()`);
  check("M11.1", "供应商页保留 3 合 1 CLI 卡片且彻底无旧版官方/插件额度卡片墙",
    quota.cards >= 1 && quota.wallSections === 0 && quota.wallGrids === 0 && quota.wallCards === 0 &&
    !quota.wallTitle && !quota.refreshAll,
    JSON.stringify({ cards: quota.cards, sections: quota.wallSections, grids: quota.wallGrids, cardsWall: quota.wallCards }));
  check("M11.2", "旧额度墙标题与刷新入口 count === 0", !quota.wallTitle && !quota.refreshAll,
    JSON.stringify({ title: quota.wallTitle, refreshAll: quota.refreshAll }));
  check("M11.3", "供应商页无 NaN / undefined / Infinity", !/NaN|undefined|Infinity/.test(quota.text));

  /* ------------------------------------------------ M12 #21 standalone plugins page */
  const fixture = path.join(paths.dataDir, "..", "qa-local-plugin");
  fs.mkdirSync(fixture, { recursive: true });
  fs.writeFileSync(path.join(fixture, "plugin.json"), JSON.stringify({
    id: "qa-local-quota", name: "QA Local Quota", author: "QA", version: "1.0.0",
    entry: "index.mjs", license: "MIT", allowedDomains: [], credentials: [{ id: "token", label: "QA Token" }],
  }, null, 2), "utf8");
  fs.writeFileSync(path.join(fixture, "index.mjs"),
    `export async function quota(host) { const t = await host.credentials.get("token"); if (!t || typeof process !== "undefined") throw new Error("isolation failed"); return { plan: "QA Plan", windows: [{ label: "5h Window", used: 1, limit: 5 }] }; }\n`,
    "utf8");

  await reload();
  await openPage("plugins", `!!document.querySelector('[data-action="plugin-import"]')`);
  const nav = await j(`[...document.querySelectorAll('[data-action="nav"]')].map((b) => b.dataset.page)`);
  check("M12.1", "第 8 个导航页签为 plugins 且可打开导入", nav.indexOf("plugins") === 7 && nav.length >= 8, JSON.stringify(nav));
  await browser.clickSelector('[data-action="plugin-import"]');
  await browser.waitFor(`!!document.querySelector('#plugin-path')`, 8000);
  await browser.setInputValue("#plugin-path", fixture);
  await browser.clickSelector('[data-action="plugin-preview"]');
  await browser.waitFor(`!!document.querySelector('#plugin-consent')`, 15_000);
  const consent = await j(`(() => {
    const m = document.querySelector('.modal');
    return {
      text: m.innerText,
      // #42a replaced the old amber "高风险" tag with a routine-sync risk box (plugins-view
      // renderImport); the semantic requirement — the review dialog must surface the risk and
      // the host-proxy credential boundary before install — is asserted against that box.
      riskBox: m.querySelector('.plugin-risk-box')?.innerText || "",
      hostProxyNote: /宿主进程在外部代为注入|host injects credentials/i.test(m.innerText),
      specialCheckboxAbsent: !m.querySelector('#plugin-consent-special'),
      domains: /允许访问的域名|Allowed domains/.test(m.innerText),
      creds: /插件凭据|Plugin credentials/.test(m.innerText),
    };
  })()`);
  check("M12.2", "权限复核弹窗展示名称 / 风险说明框（含宿主代注入凭据边界）/ 域名与凭据范围，普通安装无特殊风险勾选框",
    consent.text.includes("QA Local Quota") && /常规同步说明|Routine sync/.test(consent.riskBox) && consent.hostProxyNote &&
    consent.specialCheckboxAbsent && consent.domains && consent.creds,
    JSON.stringify({ riskBox: consent.riskBox.slice(0, 80), hostProxyNote: consent.hostProxyNote, specialCheckboxAbsent: consent.specialCheckboxAbsent, domains: consent.domains, creds: consent.creds }));
  // Real preview->install gate: clicking install before the consent checkbox must fail in-modal
  // and must not install anything (server install is never reached without confirmed=true).
  await browser.clickSelector('[data-action="plugin-install"]');
  await browser.waitFor(`/我已了解这些权限|understand these permissions/i.test(document.querySelector('.plugin-error')?.innerText || '')`, 15_000);
  const noConsentError = await j(`document.querySelector('.plugin-error')?.innerText || ""`);
  check("M12.2b", "未勾选同意点安装被真实拒绝（弹窗报错且未落盘安装）",
    /我已了解这些权限|understand these permissions/i.test(noConsentError) &&
    !fs.existsSync(path.join(paths.dataDir, "extensions", "plugins", "qa-local-quota")),
    noConsentError.slice(0, 120));
  await browser.clickSelector("#plugin-consent");
  await browser.waitFor(`document.querySelector('#plugin-consent').checked === true`, 5000);
  await browser.clickSelector('[data-action="plugin-install"]');
  await browser.waitFor(`!document.querySelector('.modal') && !!document.querySelector('[data-action="plugin-toggle"][data-plugin="qa-local-quota"]')`, 15_000);
  const pluginDir = path.join(paths.dataDir, "extensions", "plugins", "qa-local-quota");
  const installed = await j(`document.querySelector('[data-action="plugin-toggle"][data-plugin="qa-local-quota"]').getAttribute('aria-checked')`);
  check("M12.3", "确认权限后安装成功、默认停用且内部托管 plugin.json 已落盘",
    installed === "false" && fs.existsSync(path.join(pluginDir, "plugin.json")), `aria-checked=${installed}`);

  await reload();
  await openPage("plugins", `!!document.querySelector('[data-plugin="qa-local-quota"]')`);
  const persisted = await j(`document.querySelector('[data-action="plugin-toggle"][data-plugin="qa-local-quota"]')?.closest('.plugin-card-a')?.innerText || ""`);
  check("M12.4", "reload 后插件仍在列表且内部托管 plugin.json 仍在磁盘",
    persisted.includes("QA Local Quota") && fs.existsSync(path.join(pluginDir, "plugin.json")), persisted.slice(0, 80));

  const secret = "qa-vault-secret-9981";
  // #42a fold panel: credential/refresh/remove actions live inside the expanded card body.
  await browser.clickSelector('[data-action="plugin-expand"][data-plugin="qa-local-quota"]');
  await browser.waitFor(`!!document.querySelector('[data-action="plugin-creds"][data-plugin="qa-local-quota"]')`, 15_000);
  await browser.clickSelector('[data-action="plugin-creds"][data-plugin="qa-local-quota"]');
  await browser.waitFor(`!!document.querySelector('#plugin-secret-token')`, 8000);
  await browser.setInputValue("#plugin-secret-token", secret);
  await browser.clickSelector('[data-action="plugin-save-secret"][data-plugin="qa-local-quota"]');
  await browser.waitFor(`/已保存到加密凭据库|Stored in the encrypted vault/.test(document.querySelector('.modal')?.innerText || '')`, 15_000);
  const vaultFile = path.join(paths.dataDir, "extensions", "plugins-secrets.json");
  const vaultRaw = fs.existsSync(vaultFile) ? fs.readFileSync(vaultFile, "utf8") : "";
  check("M12.5", "凭据写入加密凭据库且明文不落盘",
    vaultRaw.length > 0 && !vaultRaw.includes(secret) && fs.existsSync(path.join(paths.dataDir, "extensions", "plugins-secrets.key")),
    `vaultBytes=${vaultRaw.length}`);
  await browser.clickSelector('.modal [data-action="close-modal"]');
  await browser.waitFor(`!document.querySelector('.modal')`, 8000);
  const bodyText = await j(`document.body.innerText`);
  const bodyHtml = await j(`document.body.innerHTML`);
  check("M12.6", "页面正文与 HTML 均不泄露保存的凭据",
    !bodyText.includes(secret) && !bodyHtml.includes(secret), `text=${bodyText.length} html=${bodyHtml.length}`);

  await browser.clickSelector('[data-action="plugin-toggle"][data-plugin="qa-local-quota"]');
  await browser.waitFor(`document.querySelector('[data-action="plugin-toggle"][data-plugin="qa-local-quota"]')?.getAttribute('aria-checked') === "true"`, 10_000);
  await browser.clickSelector('[data-action="plugin-refresh"][data-plugin="qa-local-quota"]');
  await browser.waitFor(`!!document.querySelector('.plugin-snapshot .progress[aria-valuenow="80"]')`, 25_000);
  const snapshot = await j(`(() => {
    const s = document.querySelector('.plugin-snapshot');
    return { text: s.innerText, width: s.querySelector('.progress > span')?.style.width || "" };
  })()`);
  // Shipped quota bars now render the used/limit fraction ("1 / 5") instead of a percent
  // literal; the bar width ("80%") remains the exact-value guard either way.
  check("M12.7", "隔离 worker 刷新出 5h Window 80% 额度",
    snapshot.text.includes("5h Window") && /(80%|1 \/ 5)/.test(snapshot.text) && snapshot.width === "80%", JSON.stringify(snapshot));
  const source = await j(`[...document.querySelectorAll('.plugin-snapshot .tag.amber')].map((e) => e.innerText).join(" ")`);
  // Shipped label is t("quotaPluginSource") === "插件"; no "插件估算" string exists in this build.
  check("M12.8", "插件额度标注来源为『插件』（quotaPluginSource）", source.includes("插件"), source);

  const style = () => j(`(() => {
    const card = document.querySelector('.plugin-card-a');
    const bar = document.querySelector('.plugin-snapshot .progress');
    return {
      theme: document.documentElement.dataset.theme,
      card: getComputedStyle(card).backgroundColor,
      track: getComputedStyle(bar).backgroundColor,
      width: bar.querySelector('span')?.style.width || "",
    };
  })()`);
  const s1 = await style();
  await cycleTheme();
  const s2 = await style();
  const solid = (c) => Boolean(c) && !/rgba\(0, 0, 0, 0\)|transparent/.test(c);
  check("M12.9", "插件卡片与进度条在明暗两套主题下均正常渲染且无控制台报错",
    s1.theme !== s2.theme && solid(s1.card) && solid(s2.card) && solid(s1.track) && solid(s2.track) &&
    s2.width === "80%" && browser.consoleErrors.length === 0, JSON.stringify([s1, s2]));

  await reload();
  await openPage("plugins", `!!document.querySelector('[data-plugin="qa-local-quota"]')`);
  // #42a fold panel: the cached snapshot renders only inside the expanded card body.
  await browser.clickSelector('[data-action="plugin-expand"][data-plugin="qa-local-quota"]');
  await browser.waitFor(`!!document.querySelector('.plugin-snapshot')`, 15_000);
  const cached = await j(`(() => {
    const toggle = document.querySelector('[data-action="plugin-toggle"][data-plugin="qa-local-quota"]');
    const s = document.querySelector('.plugin-snapshot');
    return { checked: toggle?.getAttribute('aria-checked'), text: s?.innerText || "", width: s?.querySelector('.progress > span')?.style.width || "" };
  })()`);
  check("M12.10", "reload 后插件仍启用且缓存额度 80% 仍在",
    cached.checked === "true" && cached.text.includes("5h Window") && /(80%|1 \/ 5)/.test(cached.text) && cached.width === "80%",
    JSON.stringify(cached));

  // Real sync + double-confirmation recheck (#39/#42a): an ordinary code-only source change syncs
  // automatically through the shipped sync button (real POST /api/plugins/sync) keeping the switch,
  // while a change adding a domain/permission stays pending_review, refuses install with only the
  // first checkbox, and applies only after BOTH confirmations (real preview/install requests).
  const installedCode = () => fs.readFileSync(path.join(pluginDir, "index.mjs"), "utf8");
  const installedVersion = () => JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8")).version;
  const waitInstalled = async (pred, tries = 60) => {
    for (let i = 0; i < tries; i++) { if (pred()) return true; await sleep(250); }
    return pred();
  };
  // Keep the working quota body identical in behaviour; only the reviewed bytes change.
  const ordinaryBody = `export async function quota(host) { const t = await host.credentials.get("token"); if (!t || typeof process !== "undefined") throw new Error("isolation failed"); return { plan: "QA Plan", windows: [{ label: "5h Window", used: 1, limit: 5 }] }; }\n// ordinary-sync-reviewed\n`;
  fs.writeFileSync(path.join(fixture, "index.mjs"), ordinaryBody, "utf8");
  // Card may already be expanded by the M12.10 recheck above; expand only when collapsed.
  if (!await j(`!!document.querySelector('[data-action="plugin-sync"][data-plugin="qa-local-quota"]')`)) {
    await browser.clickSelector('[data-action="plugin-expand"][data-plugin="qa-local-quota"]');
  }
  await browser.waitFor(`!!document.querySelector('[data-action="plugin-sync"][data-plugin="qa-local-quota"]')`, 15_000);
  await browser.clickSelector('[data-action="plugin-sync"][data-plugin="qa-local-quota"]');
  const ordinarySynced = await waitInstalled(() => installedCode() === ordinaryBody);
  check("M12.10b", "普通代码变更经真实同步按钮落盘且启用开关保留",
    ordinarySynced && installedVersion() === "1.0.0" &&
    await j(`document.querySelector('[data-action="plugin-toggle"][data-plugin="qa-local-quota"]')?.getAttribute('aria-checked')`) === "true",
    installedVersion());

  fs.writeFileSync(path.join(fixture, "plugin.json"), JSON.stringify({
    id: "qa-local-quota", name: "QA Local Quota", author: "QA", version: "1.1.0",
    entry: "index.mjs", license: "MIT", allowedDomains: ["qa-special.example.com"],
    credentials: [
      { id: "token", label: "QA Token" },
      { id: "bill", label: "QA Bill", domains: ["qa-special.example.com"] },
    ],
  }, null, 2), "utf8");
  fs.writeFileSync(path.join(fixture, "index.mjs"), `${ordinaryBody}// special-sync-reviewed\n`, "utf8");
  await browser.clickSelector('[data-action="plugin-sync"][data-plugin="qa-local-quota"]');
  await browser.waitFor(`!!document.querySelector('.plugin-card-a.needs-review')`, 25_000);
  const pendingCard = await j(`document.querySelector('.plugin-card-a.needs-review')?.innerText || ""`);
  check("M12.10c", "新增域名/权限的源变更只进待复核（旧版仍在盘、开关保留）",
    installedVersion() === "1.0.0" && /v1\.0\.0/.test(pendingCard) &&
    await j(`document.querySelector('[data-action="plugin-toggle"][data-plugin="qa-local-quota"]')?.getAttribute('aria-checked')`) === "true",
    pendingCard.replace(/\s+/g, " ").slice(0, 160));
  await browser.clickSelector('[data-action="plugin-review"][data-plugin="qa-local-quota"]');
  await browser.waitFor(`!!document.querySelector('#plugin-consent-special')`, 25_000);
  await browser.clickSelector("#plugin-consent");
  await browser.waitFor(`document.querySelector('#plugin-consent').checked === true`, 5000);
  await browser.clickSelector('[data-action="plugin-install"]');
  await browser.waitFor(`/特殊风险|special risk/i.test(document.querySelector('.plugin-error')?.innerText || '')`, 15_000);
  const specialError = await j(`document.querySelector('.plugin-error')?.innerText || ""`);
  check("M12.10d", "仅勾第一项被双勾门禁拒绝（仍停在复核框、旧版未动）",
    /特殊风险|special risk/i.test(specialError) && installedVersion() === "1.0.0" &&
    !!await j(`!!document.querySelector('#plugin-consent-special')`),
    specialError.slice(0, 160));
  await browser.clickSelector("#plugin-consent-special");
  await browser.waitFor(`document.querySelector('#plugin-consent-special').checked === true`, 5000);
  await browser.clickSelector('[data-action="plugin-install"]');
  await browser.waitFor(`!document.querySelector('.modal') && /v1\\.1\\.0/.test(document.querySelector('.plugin-card-a')?.innerText || '')`, 25_000);
  const afterDual = await j(`(() => {
    const card = document.querySelector('.plugin-card-a');
    return {
      text: card?.innerText || "",
      pending: !!document.querySelector('.plugin-card-a.needs-review'),
      checked: document.querySelector('[data-action="plugin-toggle"][data-plugin="qa-local-quota"]')?.getAttribute('aria-checked'),
    };
  })()`);
  check("M12.10e", "双确认后新版落盘、待复核清零且启用开关保留",
    /v1\.1\.0/.test(afterDual.text) && !afterDual.pending && afterDual.checked === "true" && installedVersion() === "1.1.0",
    JSON.stringify(afterDual).slice(0, 200));

  await browser.clickSelector('[data-action="plugin-remove"][data-plugin="qa-local-quota"]');
  await browser.waitFor(`!!document.querySelector('[data-action="plugin-confirm-remove"]')`, 8000);
  await browser.clickSelector('[data-action="plugin-confirm-remove"]');
  await browser.waitFor(`!document.querySelector('[data-plugin="qa-local-quota"]') && !!document.querySelector('.empty-state')`, 15_000);
  await reload();
  await openPage("plugins", `!!document.querySelector('[data-action="plugin-import"]')`);
  await browser.waitFor(`!document.querySelector('.plugin-loading') && !!document.querySelector('.empty-state')`, 15_000);
  const empty = await txt(j, ".content");
  check("M12.11", "卸载后 reload 回到空状态",
    /还没有安装插件|No plugins installed/.test(empty), empty.slice(0, 100));
  check("M12.12", "卸载后磁盘插件目录已删除", await waitGone(pluginDir, sleep), pluginDir);
}
