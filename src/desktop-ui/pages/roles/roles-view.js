import { usableCliSlots } from "../../core/cli-availability.js";
import { splitSlot, billParts, billSlot } from "../../../core/queue-key.mjs";
import { modelUsesCliQuota } from "../../../core/cli-catalog/quotas.mjs";
import { API_TIERS, channelSource, mayUseChannel } from "../../../core/store/routing-policy.mjs";
import { engineIconSvg, iconSvg } from "../../core/icons.js";
import { bilingual, esc, roleName } from "../../core/formatting.js";
import { ENGINE_ORDER, engineLabel, modelById, modelCatalog, modelReady, queueAccountPin, roleQueue, sameAccountSlot, shortEngineLabel } from "../../core/model-catalog.js";
import { slotCooldownDisplay } from "./cooldown-display.js";
import { accountQuotaItem } from "../../core/quota-store.js";
import { accountGroupLabel, accountSlotLabel, renderQuotaWidget } from "../../core/quota-widget.js";
import { renderStrategyCard, strategyInfo } from "../../core/strategy-bar.js";
import { isEn, t } from "../../core/translations.js";
import { state, ui } from "../../core/ui-state.js";

function renderModelPicker(role,index,currentKey) {
  const currentId=splitSlot(currentKey).id;
  const query = (ui.picker?.search || "").trim().toLowerCase();
  const whitelistMap = state?.cliModelWhitelist || {};
  const backup = role === "fallback";
  const engines = backup ? {} : (state?.engines || {});
  const channels = state?.settings?.channels || [];
  const channelCatalog = channels.filter(mayUseChannel).flatMap(ch => ch.models.map(m =>
    ({...m, engine:ch.id, channelId:ch.id, channelName:ch.name, name:m.modelName, mode:"api"})));
  const nameFor = id => backup ? channels.find(c => c.id === id)?.name || id : shortEngineLabel(id);

  // Keep the saved whitelist on logout. An explicit empty list selects no models.
  const rawCatalog = backup ? channelCatalog : modelCatalog().filter((m) => {
    if (m.mounted) return true;
    if (m.channelId && channels.some(ch => ch.id === m.channelId && ch.enabled === false)) return false;
    if (!modelReady(m)) return false;
    const wl = whitelistMap[m.engine];
    return m.mode === "api" || !Array.isArray(wl) || wl.includes(m.id) || wl.includes(m.modelName);
  });

  const filtered = rawCatalog.filter((m) => {
    if (!query) return true;
    return [m.name, m.modelName, m.id, m.channelName, engineLabel(m.engine)]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(query));
  });

  const groups = new Map();
  for (const model of filtered) {
    const key = model.engine || "deepseek-harness";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(model);
  }

  const allEngineIds = [
    ...ENGINE_ORDER.filter((id) => id in engines || groups.has(id)),
    ...Object.keys(engines).filter((id) => !ENGINE_ORDER.includes(id)),
    ...[...groups.keys()].filter((id) => !ENGINE_ORDER.includes(id) && !(id in engines)),
  ];
  const readyEngines = allEngineIds.filter((eid) => {
    const eng = engines[eid];
    return (groups.get(eid)?.length || 0) > 0 && (!eng || eng.installed !== false);
  });
  const uninstalledEngines = query
    ? []
    : allEngineIds.filter((eid) => engines[eid] && !engines[eid].installed).slice(0, 5);

  const currentModel = backup ? rawCatalog.find(m => m.id === currentId) : modelById(currentId);
  let activeEngine = ui.picker?.engine || currentModel?.engine || readyEngines[0] || "";
  if (!readyEngines.includes(activeEngine)) activeEngine = readyEngines[0] || "";

  // #29 — a queue entry remembers the account it was picked under: the check mark is keyed by
  // (model id + account), so the same model under 主 and 备1 is never ticked twice. A row without
  // a pin speaks for the account its model was discovered under (an unpinned entry stays on the
  // engine's normal main-first rotation), and flat lists (search / DeepSeek channels) tick by id.
  const currentPin = currentId && !backup ? queueAccountPin(role,currentKey) : "";
  const primaryProfileFor = (eid) => {
    const list = Array.isArray(state?.cliAccountProfiles?.[eid]) ? state.cliAccountProfiles[eid] : [];
    const first = list.find((p) => p && p.enabled !== false && p.defaultAccountUnbound !== true);
    return first?.id || "default";
  };
  const isPicked = (model, accountId) => {
    if (model.id !== currentId) return false;
    if (!accountId) return true;
    const pin=billParts(currentPin || model.profileId || primaryProfileFor(model.engine));
    const primaryRegion=accountQuotaItem(model.engine,pin.profile)?.mcodeRegion;
    return sameAccountSlot(accountId,billSlot(pin.profile,pin.region||primaryRegion));
  };

  const renderItemBtn = (m, accountId = "") => {
    const fromDsh = m.source === "dsh" || (m.engine === "deepseek-harness" && m.authType === "account");
    const picked = isPicked(m, accountId);
    return `<button class="picker-item ${picked ? "selected" : ""}" data-action="pick-model" data-role="${esc(role)}" data-index="${index}" data-model="${esc(m.id)}"${accountId ? ` data-profile="${esc(billParts(accountId).profile)}" data-region="${esc(billParts(accountId).region)}"` : ""}>
      <span class="dot ${(backup || modelReady(m)) ? "ok" : "warn"}"></span>
      <span class="truncate">${esc(m.name)}</span>
      ${fromDsh ? `<span class="tag blue" style="height:17px;font-size:9.5px;padding:0 5px">${esc(isEn() ? "DSH" : "来自 DSH")}</span>` : ""}
      ${picked ? iconSvg("check") : ""}
    </button>`;
  };

  // #25 v3 — the right pane is segmented by account, each head carrying the circular quota widget.
  // A missing snapshot still renders the honest `none` circle (account initial), never a box.
  // #29 — the head text speaks the same 主 / 备n slot wording as the circle (never 默 / # / digits),
  // and every item carries the account it will be pinned to.
  const renderAccountGroup = (eid, label, items, profileId = "", channelId = "", accountId = "") => {
    const quota = channelId || items.every(modelUsesCliQuota) ? accountQuotaItem(eid, profileId) : null;
    // A live channel snapshot already carries its channel id; the offline stub needs it so the
    // circle honours the channel → 主 rule from schema.quotaAccountLabel.
    const snapshot = quota
      ? (channelId ? { ...quota, channelId: quota.channelId || channelId } : quota)
      : { windows: [], displayMode: "none", engineId: eid, profileId: profileId || "default", ...(channelId ? { channelId } : {}) };
    const head = `<div class="picker-group-label picker-account-head">${renderQuotaWidget(snapshot, { variant: "account", label, size: 22 })}<span class="truncate">${esc(label)}</span><span class="tag plain">${items.length}</span></div>`;
    return `<div class="picker-group">${head}${items.map((m) => renderItemBtn(m, accountId)).join("")}</div>`;
  };

  // Ordinary CLIs share one model list per engine, but the account identity still comes from the
  // live profile list: every signed-in account gets its own vertical segment and quota circle.
  const profilesFor = (eid) => Array.isArray(state?.cliAccountProfiles?.[eid]) ? usableCliSlots(state, eid) : [];

  // Level 2 right pane: for DeepSeek Harness group cleanly by API Channel (v1 feel!).
  const selectedItems = activeEngine ? groups.get(activeEngine) || [] : [];
  const activeItems = selectedItems.filter(m => !m.mounted);
  const mountedGroups = items => {
    const byChannel = new Map();
    for (const m of items) {
      if (!byChannel.has(m.channelId)) byChannel.set(m.channelId,[]);
      byChannel.get(m.channelId).push(m);
    }
    return [...byChannel].map(([id, ms]) => renderAccountGroup("deepseek-harness",
      query && !backup ? shortEngineLabel(ms[0].engine)+" · "+ms[0].channelName : ms[0].channelName, ms, id, id)).join("");
  };
  const renderOwn=(eid,items)=>{
    const local = items.filter(m=>!m.channelId);
    const accounts=profilesFor(eid);
    const named=items.filter(m=>m.channelId);
    if(!local.length) return mountedGroups(named);
    if(!accounts.length) return renderAccountGroup(eid,engineLabel(eid),local)+mountedGroups(named);
    return accounts.map(profile=>{
      const id=profile.id || "default";
      const models=local.filter(m=>!m.profileId || m.profileId===id);
      if(!models.length) return "";
      const list=(ui.quotaItems||[]).filter(q=>q.engineId===eid && !q.channelId && q.profileId===id && q.mcodeRegion);
      const regions=[...new Set(list.map(q=>q.mcodeRegion))];
      const label=(query ? engineLabel(eid)+" · " : "")+accountGroupLabel(eid,id,profile);
      return (regions.length?regions:[""]).map(z=>{
        const bill=billSlot(id,z);
        return renderAccountGroup(eid,label+(z==="en"?" · Global":z==="cn"?" · CN":""),models,bill,"",bill);
      }).join("");
    }).join("") + mountedGroups(named);
  };
  let rightHtml = "";
  if (query) {
    rightHtml = readyEngines.length
      ? readyEngines.map((eid) => {
          const items = groups.get(eid);
          if (backup) return mountedGroups(items);
          const own = items.filter(m => !m.mounted);
          return (own.length ? renderOwn(eid,own) : "") +
            mountedGroups(items.filter(m => m.mounted));
        }).join("")
      : `<div class="empty-state" style="padding:18px">${esc(t("noSearchResult"))}</div>`;
  } else if (backup && activeItems.length) {
    rightHtml = mountedGroups(activeItems);
  } else if (activeItems.length) {
    rightHtml = renderOwn(activeEngine,activeItems);
  } else {
    rightHtml = `<div class="empty-state" style="padding:18px">${esc(t("noSearchResult"))}</div>`;
  }

  if (!query && !backup && selectedItems.some(m => m.mounted)) {
    rightHtml = (activeItems.length ? rightHtml : "") + mountedGroups(selectedItems.filter(m => m.mounted));
  }
  return `<div class="model-picker cascade-picker">
    <div class="search-field" style="max-width:none">
      ${iconSvg("search")}
      <input class="input" type="search" autocomplete="off" data-ui="picker-search" data-focus-key="picker-search" placeholder="${esc(t("pickModelSearch"))}" value="${esc(ui.picker?.search || "")}" aria-label="${esc(t("pickModelSearch"))}" />
    </div>
    ${query
      ? `<div class="picker-list">${rightHtml}</div>`
      : `<div class="cascade-body">
          <div class="cascade-left">
            ${readyEngines
              .map((eid) => {
                const count = (groups.get(eid) || []).length;
                const active = eid === activeEngine;
                return `<button class="cascade-engine-btn ${active ? "active" : ""}" data-action="picker-select-engine" data-engine="${esc(eid)}">
                  <span class="cascade-engine-ico">${engineIconSvg(backup ? "api" : eid, 16)}</span>
                  <span class="truncate" style="flex:1;text-align:left">${esc(nameFor(eid))}</span>
                  <span class="tag plain nums" style="height:17px;font-size:10px">${count}</span>
                  ${iconSvg("chevronRight", 12)}
                </button>`;
              })
              .join("")}
            ${uninstalledEngines.length
              ? `<div class="cascade-divider"></div>
                ${uninstalledEngines
                  .map(
                    (eid) => `<button class="cascade-engine-btn disabled" data-action="goto-engine-setup" data-engine="${esc(eid)}">
                      <span class="cascade-engine-ico" style="opacity:0.55">${engineIconSvg(eid, 16)}</span>
                      <span class="truncate" style="flex:1;text-align:left">${esc(shortEngineLabel(eid))}</span>
                      <span class="cascade-setup-link">${esc(isEn() ? "Install →" : "未安装·去配置 →")}</span>
                    </button>`
                  )
                  .join("")}`
              : ""}
          </div>
          <div class="cascade-right">${rightHtml}</div>
        </div>`}
    ${backup ? `<button class="btn xs tier-clear" data-action="clear-tier" data-tier="${esc(ui.picker.tier)}" ${currentId ? "" : "disabled"}>${esc(bilingual("清除本档保底", "Clear fallback"))}</button>` : ""}
  </div>`;
}

const TIER_LABELS = { T1: ["顶尖", "Top"], T2: ["主力", "Core"], T3: ["保底", "Fallback"], T4: ["免费", "Free"] };

function renderQueueItem(role, modelId, index, queueLength) {
  const model = modelById(modelId);
  // #41 方案 A 素雅版：子状态行只在全部账号硬冷却或连败熔断时出现（判定只认 kind/manualOnly/failStreak）。
  const engineId = model?.engine || "";
  const accountProfileIds = (Array.isArray(state?.cliAccountProfiles?.[engineId]) ? state.cliAccountProfiles[engineId] : [])
    .filter((p) => p && p.enabled !== false)
    .map((p) => p.id || "default");
  const primary = id=>queueAccountPin(role,id) || modelById(id)?.profileId || accountProfileIds[0] || "default";
  const accounts=accountProfileIds.flatMap(id=>{
    const zones=(ui.quotaItems||[]).filter(row=>row.engineId===engineId && row.profileId===id && row.mcodeRegion);
    return zones.length?zones.map(row=>billSlot(id,row.mcodeRegion)):[id];
  });
  const selected=id=>{
    const bill=primary(id);
    return billSlot(bill,accountQuotaItem(engineId,bill)?.mcodeRegion && !billParts(bill).region ? accountQuotaItem(engineId,bill).mcodeRegion:"");
  };
  const explicit=new Set(roleQueue(role).filter(id=>modelById(id)?.engine===engineId && !modelById(id)?.channelId).map(selected));
  const usable=model?.channelId?[]:[selected(modelId),...accounts.filter(id=>!explicit.has(id))];
  const slotCd=slotCooldownDisplay(state,splitSlot(modelId).id,engineId,usable);
  const blocked = Boolean(slotCd?.show);
  const diagOpen = blocked && Boolean(ui.cooldownDiagOpen?.has?.(modelId));
  const diagText = blocked ? slotCd.rows.map((r) => r.diagnostic).filter(Boolean).join("\n") : "";
  const tier = state.settings.roles[role]?.queueTiers?.[modelId] || "T2";
  const tierLabel = `${tier} ${bilingual(...TIER_LABELS[tier])}`;
  const tierTitle = `${tierLabel} · ${bilingual("点击切换梯队", "Click to cycle tiers")}`;
  const pickerOpen = ui.picker && ui.picker.role === role && ui.picker.index === index;
  const ready = modelReady(model);
  // #29 — a row can be pinned to one CLI account (`queueAccounts`); an unpinned row runs on the
  // engine's first enabled account (matching backend merge.mjs and dispatch 1:1).
  const pin = queueAccountPin(role, modelId);
  const effectiveProfile = model?.channelId || selected(modelId);
  const {profile,region}=billParts(effectiveProfile);
  const pinSlot = model?.channelId?"":(accountSlotLabel(engineId,profile) || "") + (region==="cn"?" · CN":region==="en"?" · Global":"");
  // #25 — the row's left mark is the unified circular quota widget (never a fake ring).
  const quota = model?.channelId || modelUsesCliQuota(model) ? accountQuotaItem(model?.engine || "", effectiveProfile)
    : { windows: [], displayMode: "none", status: "unsupported", engineId, profileId: effectiveProfile };
  const leftMark = quota
    ? `<span class="queue-quota">${renderQuotaWidget(quota, { variant: "mark", icon: engineIconSvg(model?.engine || "api", 14), label: model?.channelName || engineLabel(model?.engine || ""), size: 22 })}</span>`
    : `<span class="queue-engine-ico">${engineIconSvg(model?.engine || "api", 18)}</span>`;
  // Pool A #47 方案 A: flat model pool — no rank numbers, no drag handles, every row removable.
  const removeTitle = t("remove");
  const nowMs = Date.now();
  const expiringSoon = hasExpiringCredits(quota, nowMs);
  const isFreeModel = tier === "T4" || model?.free === true || model?.isFree === true;
  const semanticTags = `${isFreeModel ? `<span class="queue-sem-tag free">${esc(bilingual("免费", "Free"))}</span>` : ""}${expiringSoon ? `<span class="queue-sem-tag expiring">${esc(bilingual("快过期", "Expiring"))}</span>` : ""}`;
  return `<div class="queue-item-wrap ${blocked ? "role-cd-blocked" : ""}" data-queue-row="${esc(modelId)}">
    <div class="queue-item">
      ${leftMark}
      <button class="queue-model" data-action="open-picker" data-role="${esc(role)}" data-index="${index}" aria-expanded="${pickerOpen}" title="${esc(t("pickModel"))}">
        <span class="queue-model-name">${esc(model?.name || t("noModel"))}</span>
        <span class="queue-model-meta">
          ${esc(engineLabel(model?.engine || ""))}
          ${pinSlot && pinSlot !== "主" ? ` · ${esc(pinSlot)}` : ""}
          ${model?.channelName ? ` · ${esc(model.channelName)}` : ""}
          ${!ready ? ` · <span style="color:var(--amber)">${esc(t("unready"))}</span>` : ""}
        </span>
      </button>
      ${blocked ? `<span class="role-cd-right"><span class="role-cd-dot ${slotCd.tone === "hard" ? "red" : "amber"}"></span><span>${esc(slotCd.rightLabel)}</span></span>` : ""}
      ${semanticTags}
      <button class="queue-tier ${tier.toLowerCase()}" data-action="cycle-tier" data-role="${esc(role)}" data-model="${esc(modelId)}" title="${esc(tierTitle)}" aria-label="${esc(tierTitle)}" ${ui.tierSaving === `${role}:${modelId}` ? "disabled" : ""}>${esc(tierLabel)}</button>
      <span class="queue-actions">
        <button class="chip-btn danger" data-action="remove-model" data-role="${esc(role)}" data-model="${esc(modelId)}"
          title="${esc(removeTitle)}" aria-label="${esc(removeTitle)}">×</button>
      </span>
    </div>
    ${blocked
      ? `<div class="role-cd-sub">
          <span class="role-cd-sub-left">
            <span class="role-cd-dot ${slotCd.tone === "hard" ? "red" : "amber"}"></span>
            <span class="truncate" title="${esc(slotCd.segments.join("；"))}">${esc(slotCd.segments.join("；"))}</span>
          </span>
          <span class="role-cd-actions">
            ${diagText ? `<button class="btn xs ghost" data-action="toggle-cooldown-diag" data-model="${esc(modelId)}" aria-expanded="${diagOpen}">${esc(diagOpen ? t("cdHideRaw") : t("cdRawError"))}</button>` : ""}
            <button class="btn xs" data-action="clear-cooldown" data-model="${esc(splitSlot(modelId).id)}" title="${esc(t("cdClearOnce"))}">${esc(t("cdClearOnce"))}</button>
          </span>
        </div>
        ${diagOpen && diagText ? `<div class="role-cd-diag"><pre>${esc(diagText)}</pre></div>` : ""}`
      : ""}
    ${pickerOpen ? renderModelPicker(role, index, modelId) : ""}
  </div>`;
}

// Rolling resets (e.g. Codex 5h) replenish allowance. They are not forfeited credits.
export function hasExpiringCredits(quota, now = Date.now()) {
  if (!quota || quota.stale) return false;
  const soon = x => Date.parse(x) > now && Date.parse(x) <= now + 7 * 86400000;
  if (quota.expiryBatches?.some(b => b?.amount > 0 && soon(b.expiresAt))) return true;
  return (quota.windows || []).some(w => {
    if (soon(quota.expiresAt) && /credit|point|积分/i.test(w.unit || w.label) && w.remaining > 0) return true;
    const period = String(w.label || "").trim();
    return /^(weekly|monthly|7 days?|30 days?|168h|720h|每周|每月)$/i.test(period) &&
      w.remainingPercent >= 50 && Date.parse(w.resetsAt) > now && Date.parse(w.resetsAt) - now <= 6 * 3600000;
  });
}

function renderRoutingStrip() {
  const cfg = state?.settings || {};
  const note = cfg.temporaryNote;
  return `<section class="routing-strip">
    <div class="routing-note">
      <span class="routing-label">${iconSvg("paperNote",14)}${esc(bilingual("临时小纸条","Temporary note"))}</span>
      <div class="note-entry ${note ? "active" : ""}">
        <button class="note-edit" data-action="edit-note" title="${esc(note || bilingual("添加临时小纸条","Add temporary note"))}">
          ${iconSvg(note ? "pin" : "plus", 14)}<span class="truncate">${esc(note || bilingual("添加偏好","Add a preference"))}</span>
        </button>
        ${note ? `<button class="note-remove" data-action="delete-note" aria-label="${esc(bilingual("撕掉纸条","Remove note"))}">${iconSvg("close",12)}</button>` : ""}
      </div>
    </div>
    <div class="tier-settings">
      <span class="routing-label">${iconSvg("shield",14)}${esc(bilingual("API 保底","Fallback"))}</span>
      ${API_TIERS.map((tier,index) => {
        const id = cfg.apiFallbacks?.[tier] || "";
        const entry = channelSource(cfg.channels, id);
        const label = !entry ? bilingual("未设","None") : !mayUseChannel(entry.channel) ? bilingual("停用","Disabled") : entry.model.modelName;
        const open = ui.picker?.tier === tier;
        return `<div class="tier-slot">
          <button class="tier-trigger${entry ? "" : " empty"}" data-action="open-picker" data-role="fallback" data-index="${index}" data-tier="${tier}" aria-expanded="${open}" title="${esc(entry ? entry.channel.name+" · "+entry.model.modelName : label)}">
            <b>${tier}</b><span class="truncate">${esc(label)}</span>
          </button>
          ${open ? renderModelPicker("fallback", index, id) : ""}
        </div>`;
      }).join("")}
    </div>
  </section>`;
}

function renderRoleCard(role) {
  const isOracle = role === "oracle";
  const cfg = state?.settings?.roles?.[role] || {};
  const queue = roleQueue(role);
  const expanded = Boolean(ui.expandedQueues?.[role]);
  const otherRole = isOracle ? "hephaestus" : "oracle";
  // #42a/#46 — four tiers only (low/medium/high/max); legacy `off` reads as `low`, never rendered.
  const effort = ["low", "medium", "high", "max"].includes(cfg.effort)
    ? cfg.effort
    : cfg.effort === "off" ? "low" : "medium";
  const rules = ui.rulesDraft[role] ?? cfg.customRules ?? "";
  const rulesOpen = Boolean(ui.rulesOpen[role]);

  return `<div class="card role-card ${isOracle ? "oracle" : "hephaestus"}">
    <div class="role-head">
      <div class="role-avatar">${iconSvg(isOracle ? "oracle" : "hephaestus")}</div>
      <div class="role-head-main">
        <div class="role-name">${esc(roleName(role))}</div>
        <div class="role-sub">${esc(isOracle ? t("roleOracleSub") : t("roleHephaestusSub"))}</div>
      </div>
      <span class="tag ${isOracle ? "blue" : "violet"}">${esc(isOracle ? t("roleOracleBadge") : t("roleHephaestusBadge"))}</span>
    </div>
    <div class="role-desc">${esc(isOracle ? t("roleOracleDesc") : t("roleHephaestusDesc"))}</div>
    <div class="role-body">
      <div class="field">
        <div class="strategy-head queue-head">
          <div class="field-label">${esc(bilingual("可用模型池（按梯队与标签智能选型）", "Available model pool (smart selection by tier & tags)"))}</div>
          <div class="row">
            ${strategyInfo(bilingual("梯队说明", "Tier guide"), bilingual(
              "T1 顶尖 · T2 主力 · T3 保底 · T4 免费。梯队与标签用于智能选型，列表平铺不分顺位。",
              "T1 Top · T2 Core · T3 Fallback · T4 Free. Tiers and tags guide smart selection; the pool is flat with no ranks."
            ))}
            <button class="btn xs" data-action="sync-role-queue" data-role="${esc(role)}" ${ui.queueSaving || !queue.length ? "disabled" : ""}>
              ${iconSvg("copy", 14)} ${esc(bilingual(`同步至${roleName(otherRole)}`, `Sync to ${roleName(otherRole)}`))}
            </button>
          </div>
        </div>
        <div class="queue-list" data-role-queue="${esc(role)}">
          ${queue.length ? (expanded ? queue : queue.slice(0, 4)).map((id, index) => renderQueueItem(role, id, index, queue.length)).join("") : `<div class="queue-item"><span class="queue-model-meta">${esc(t("noModel"))}</span></div>`}
          ${queue.length > 4 ? `<button class="queue-more" data-action="expand-queue" data-role="${role}" aria-expanded="${expanded}">${expanded ? bilingual("收起 ▴","Collapse ▴") : bilingual("展开其余 "+(queue.length-4)+" 个 ▾","Show "+(queue.length-4)+" more ▾")}</button>` : ""}
          <div class="queue-item-wrap">
            <button class="add-slot-btn" data-action="open-picker" data-role="${esc(role)}" data-index="${queue.length}">
              ${iconSvg("plus")} ${esc(t("addFallback"))}
            </button>
            ${ui.picker && ui.picker.role === role && ui.picker.index === queue.length ? renderModelPicker(role, queue.length, "") : ""}
          </div>
        </div>
      </div>

      <div class="field">
        <div class="field-label">${esc(t("reasoningEffort"))}</div>
        <div class="seg block">
          ${[
            ["low", t("effortLow")],
            ["medium", t("effortMedium")],
            ["high", t("effortHigh")],
            ["max", t("effortMax")],
          ]
            .map(
              ([value, label]) =>
                `<button class="seg-btn ${effort === value ? "active" : ""}" data-action="set-effort" data-role="${esc(role)}" data-effort="${value}" aria-pressed="${effort === value}">${esc(label)}</button>`
            )
            .join("")}
        </div>
      </div>

      <div class="field">
        <button class="disclosure ${rulesOpen ? "open" : ""}" data-action="toggle-rules" data-role="${esc(role)}" aria-expanded="${rulesOpen}">
          ${iconSvg("chevronRight")}
          <span>${esc(t("customRules"))}</span>
          ${rules.trim() ? `<span class="tag plain">${esc(t("customRulesConfigured"))}</span>` : ""}
        </button>
        ${rulesOpen
          ? `<div class="stack" style="gap:7px">
              <textarea class="textarea" rows="4" maxlength="4000" autocomplete="off" spellcheck="false" data-rules-role="${esc(role)}" data-focus-key="rules-${esc(role)}" placeholder="${esc(t("customRulesDesc"))}">${esc(rules)}</textarea>
              <div class="row">
                <span class="field-hint" style="flex:1">${esc(t("customRulesDesc"))}</span>
                <button class="btn xs primary" data-action="save-rules" data-role="${esc(role)}" ${ui.rulesSaving ? "disabled" : ""}>${esc(t("saveRules"))}</button>
              </div>
            </div>`
          : ""}
      </div>


    </div>
  </div>`;
}

export function roleSections() {
  return {
    strategy: renderStrategyCard(), routing: renderRoutingStrip(),
    oracle: renderRoleCard("oracle"), hephaestus: renderRoleCard("hephaestus"),
  };
}

export function renderRolesPage(parts = roleSections()) {
  return `<div class="content-inner">
    ${parts.strategy}
    ${parts.routing}
    <div class="card-grid two">
      ${parts.oracle}
      ${parts.hephaestus}
    </div>
  </div>`;
}
