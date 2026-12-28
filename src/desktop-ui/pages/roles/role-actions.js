import { bilingual, roleName } from "../../core/formatting.js";
import { slotKey, splitSlot, billParts } from "../../../core/queue-key.mjs";
import { roleQueue, queueAccountPin, modelById } from "../../core/model-catalog.js";
import { clampPickerPopover } from "../../core/quota-tip-clamp.js";
import { refreshQuotas } from "../../core/quota-store.js";
import { t } from "../../core/translations.js";
import { api, applyPayload, refreshState, saveSettings, scheduleRender, showError, showToast } from "../../core/ui-runtime.js";
import { state, ui } from "../../core/ui-state.js";

export const roleActions = new Set(["edit-note","delete-note","save-note","clear-tier","expand-queue","open-picker", "pick-model", "remove-model", "set-effort", "toggle-rules", "save-rules", "session-action", "clear-cooldown", "toggle-cooldown-diag", "cycle-tier", "sync-role-queue"]);

async function commitTier(value) {
  const {tier,revision} = ui.picker || {};
  if (!tier || ui.routingBusy) return;
  ui.picker = null;
  ui.routingBusy = true;
  scheduleRender();
  try {
    await saveSettings({apiFallbacks:{[tier]:value}, expectedStrategyRevision:revision});
  } finally { ui.routingBusy = false; scheduleRender(); }
}

let pickerClampBound = false;

/**
 * Pool A #47 方案 A removed queue-row drag sorting (flat model pool, no ranks).
 * Only the picker popover clamp (#42a) remains: after the picker renders, flip it
 * upward near the viewport bottom and un-clip its left edge.
 */
export function bindRoleQueueDrag() {
  if (pickerClampBound) return;
  pickerClampBound = true;
  document.addEventListener("click", (event) => {
    const trigger = event.target?.closest?.('[data-action="open-picker"], [data-action="picker-select-engine"]');
    if (!trigger) return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const picker = document.querySelector(".model-picker");
      if (picker) clampPickerPopover(picker);
    }));
  });
}

export async function handleRoleAction(action, target) {
  switch (action) {
    case "cycle-tier": {
      const { role, model } = target.dataset;
      if (!role || !model) return;
      const key = `${role}:${model}`;
      if (ui.tierSaving === key) return;
      const tiers = ["T1", "T2", "T3", "T4"];
      const current = state.settings.roles[role]?.queueTiers?.[model] || "T2";
      const tier = tiers[(tiers.indexOf(current) + 1) % tiers.length];
      ui.tierSaving = key;
      // Optimistic + targeted: only the clicked chip waits; the sibling role card,
      // its sync button and every other tier chip stay fully interactive.
      if (state?.settings?.roles?.[role]) {
        const roleCfg = state.settings.roles[role];
        roleCfg.queueTiers = { ...(roleCfg.queueTiers || {}), [model]: tier };
      }
      scheduleRender();
      try {
        await saveSettings({ roles: { [role]: { queueTiers: { [model]: tier } } } });
      } finally {
        ui.tierSaving = "";
        scheduleRender();
      }
      return;
    }
    case "sync-role-queue": {
      if (ui.queueSaving) return;
      const { role } = target.dataset;
      ui.queueSaving = true;
      scheduleRender();
      try {
        const result = await api("/api/roles/sync-queue", { method: "POST", body: { fromRole: role } });
        applyPayload(result);
        void refreshQuotas();
        const to = roleName(result.toRole);
        showToast(bilingual(`已同步 ${result.count} 个模型与梯队至${to}`, `Synced ${result.count} models and tiers to ${to}`));
      } catch (err) {
        showError("", err);
      } finally {
        ui.queueSaving = false;
        scheduleRender();
      }
      return;
    }
    case "expand-queue": {
      const { role } = target.dataset;
      ui.expandedQueues ||= {};
      ui.expandedQueues[role] = !ui.expandedQueues[role];
      ui.picker = null;
      scheduleRender();
      return;
    }
    case "edit-note":
      ui.modal = { type:"routing-note", draft:state.settings.temporaryNote || "", revision:state.settings.strategyRevision };
      scheduleRender();
      return;
    case "save-note":
    case "delete-note": {
      if (ui.routingBusy) return;
      const modal = ui.modal;
      if (action === "save-note" && modal?.type !== "routing-note") return;
      const text = action === "delete-note" ? "" : modal.draft.trim();
      ui.routingBusy = true;
      try {
        if (await saveSettings({ temporaryNote:text, expectedStrategyRevision:modal?.revision ?? state.settings.strategyRevision })) {
          if (ui.modal === modal) ui.modal = null;
        } else if (ui.modal === modal && modal) modal.revision = state.settings.strategyRevision;
      } finally { ui.routingBusy = false; scheduleRender(); }
      return;
    }
    case "clear-tier":
      if (ui.picker?.tier === target.dataset.tier) await commitTier("");
      return;
    case "open-picker": {
      const role = target.dataset.role;
      const index = Number(target.dataset.index);
      const same = ui.picker && ui.picker.role === role && ui.picker.index === index;
      ui.picker = same ? null : { role, index, search: "", ...(role === "fallback" && {tier:target.dataset.tier, revision:state.settings.strategyRevision}) };
      scheduleRender();
      return;
    }
    case "pick-model": {
      if (target.dataset.role === "fallback") return commitTier(target.dataset.model);
      const role = target.dataset.role;
      const index = Number(target.dataset.index);
      const {model, profile="", region=""} = target.dataset;
      const key=slotKey(model,profile,region);
      const cfg=state.settings.roles[role];
      const queue=roleQueue(role);
      const at=queue[index];
      ui.picker=null;
      scheduleRender();
      const dup=queue.some((id,i)=>{
        if(i===index || splitSlot(id).id!==model) return false;
        if(!profile) return true;
        const m=modelById(id);
        const selected=billParts(queueAccountPin(role,id) || m?.profileId ||
          state.cliAccountProfiles?.[m?.engine]?.find(p=>p.enabled!==false && !p.defaultAccountUnbound)?.id || "default");
        const zone=selected.region || ui.quotaItems?.find(row=>row.engineId===m?.engine && row.profileId===selected.profile && row.preferred)?.mcodeRegion || "";
        return selected.profile===profile && zone===region;
      });
      if(dup || key===at) return;
      const next=queue.slice();
      next.splice(index,at?1:0,key);
      const accounts={...cfg.queueAccounts};
      if(at) delete accounts[at];
      if(profile) accounts[key]=profile;
      const patch={queue:next, queueAccounts:accounts,queueTiers:{[key]:cfg.queueTiers?.[at] || "T2"}};
      if (await saveSettings({roles:{[role]:patch}})) void refreshQuotas();
      return;
    }
    case "remove-model": {
      const role = target.dataset.role;
      const modelId = target.dataset.model;
      const queue = roleQueue(role);
      const next = queue.filter((id) => id !== modelId);
      // Pool A #47: every pool entry is removable, including the last one (explicit
      // empty queue means "zero models selected" and is preserved by the backend).
      const cfg = state?.settings?.roles?.[role];
      const patch = { queue: next, modelId: next[0] || "" };
      if (cfg) {
        cfg.queue = next;
        cfg.modelId = next[0] || "";
        // The account pin dies with its queue entry (the backend normalizes the same way).
        if (cfg.queueAccounts) {
          delete cfg.queueAccounts[modelId];
          patch.queueAccounts = { ...cfg.queueAccounts };
        }
      }
      scheduleRender();
      if (await saveSettings({ roles: { [role]: patch } })) void refreshQuotas();
      return;
    }
    case "set-effort": {
      const role = target.dataset.role;
      const effort = target.dataset.effort;
      void saveSettings({ roles: { [role]: { effort } } });
      return;
    }
    case "toggle-rules": {
      const role = target.dataset.role;
      ui.rulesOpen[role] = !ui.rulesOpen[role];
      scheduleRender();
      return;
    }
    case "save-rules": {
      const role = target.dataset.role;
      const draft = ui.rulesDraft[role] ?? state?.settings?.roles?.[role]?.customRules ?? "";
      ui.rulesSaving = true;
      saveSettings({ roles: { [role]: { customRules: draft } } }).then((ok) => {
        ui.rulesSaving = false;
        if (ok) {
          delete ui.rulesDraft[role];
          showToast(t("saved"));
        }
        scheduleRender();
      });
      return;
    }
    case "session-action": {
      const act = target.dataset.act;
      const sessionId = target.dataset.session;
      try {
        const res = await api("/api/session-action", { method: "POST", body: { action: act, sessionId } });
        applyPayload(res);
        if (!res?.state) await refreshState({ silent: true });
        showToast(act === "reset" ? t("sessionReset") : t("saved"));
      } catch (err) {
        showError("", err);
      }
      return;
    }
    case "toggle-cooldown-diag": {
      const modelId = target.dataset.model;
      if (!modelId) return;
      if (!(ui.cooldownDiagOpen instanceof Set)) ui.cooldownDiagOpen = new Set();
      if (ui.cooldownDiagOpen.has(modelId)) ui.cooldownDiagOpen.delete(modelId);
      else ui.cooldownDiagOpen.add(modelId);
      scheduleRender();
      return;
    }
    case "clear-cooldown": {
      // #41 一键解除：新精确接口。不传 profileId = 整槽清除；带 profileId = 只解除该账号。
      // 冷却状态全局共享，两张角色卡读同一份 state，解除后跨角色同步生效。
      const modelId = target.dataset.model;
      const profileId = target.dataset.profile || "";
      const accountScope = target.dataset.scope || "";
      if (!modelId) return;
      try {
        const res = await api("/api/cooldowns/clear", {
          method: "POST",
          body: {
            modelId,
            ...(profileId ? { profileId } : {}),
            // Both may ride along: the backend matches by accountScope first, which is
            // what makes a host-resolved legacy bucket clear exactly its own row.
            ...(accountScope ? { accountScope } : {}),
          },
        });
        applyPayload(res);
        if (!res?.state) await refreshState({ silent: true });
        showToast(t("cooldownCleared"));
      } catch (err) {
        // Only the structured business error takes the "already gone" path; a plain
        // 404 (routing/not_found) is a normal error and must surface as one.
        const gone = err?.status === 404 && err?.data?.error === "cooldown_account_not_found";
        if (gone) {
          showToast(t("cooldownAccountGone"));
          await refreshState({ silent: true });
          scheduleRender();
        } else {
          showError("", err);
        }
      }
      return;
    }
  }
}
