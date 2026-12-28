/**
 * A.stand v2 — Ultra-clean 3-Section CLI Engine Detail Modal.
 *
 * Strictly scoped to what belongs to a single CLI engine (zero overlap with API Channels or Roles):
 *   1. Account & real quota (Codex 5h/7d bars; honest clean display for others, ZERO fake usage bars)
 *      + 429 cooldown retry + multi-account isolation pool (for codex/qoder/qoder-cn/opencode).
 *   2. Enabled model whitelist ("全部发现" first by default, "已启用" second; NO manual add model ID).
 *   3. Read-only queue membership summary with one-click jump to "角色与队列".
 *
 * This entry owns modal state, account polling and action dispatch; the two heavy
 * sections live in `cli-detail/accounts.js` and `cli-detail/models.js`.
 */

import { createModelSection, ACTIVE_LOGIN_STATUSES } from "./cli-detail/models.js";
import { createAccountSection } from "./cli-detail/accounts.js";
import { createAccountRename } from "./cli-detail/account-rename.js";
import { hasRegionChoice } from "../core/cli-meta.js";
import { bindPointerSort } from "../core/pointer-sort.js";

export function createCliDetailModal(host) {
  const {
    esc,
    api,
    iconSvg,
    engineIconSvg,
    scheduleRender,
    openModal,
    closeModal,
    showToast,
    showError,
    isEn,
    isMasked,
    maskText,
    getState,
    applyPayload,
    refreshState,
    engineLabel,
    renderQuotaBars,
    renderLoginBar,
    renderInstallBar,
    roleQueue,
    engineCooldownModels,
    fmtCountdown,
    goToRoles,
    getUpdates,
  } = host;

  const L = (zh, enText) => (isEn() ? enText : zh);

  const view = {
    engineId: "",
    modelTab: "all", // "all" FIRST by default, "selected" second
    accountsData: null,
    accountsRequestId: 0,
    lastLogin: null,
    addingProfile: false,
    renameNotes: new Map(),
    addingLogin: false,
    profileRegionDraft: "cn",
    savingWhitelist: false,
    diagOpen: new Set(),
    testing: false,
    testResult: null,
    selectedSet: null, // Set<string> working copy of whitelisted model IDs
  };

  const rename = createAccountRename({ view, api, scheduleRender, showError });
  const ctx = {
    rename,
    esc,
    L,
    isEn,
    api,
    iconSvg,
    engineIconSvg,
    scheduleRender,
    openModal,
    closeModal,
    showToast,
    showError,
    isMasked,
    maskText,
    getState,
    applyPayload,
    refreshState,
    engineLabel,
    renderQuotaBars,
    renderLoginBar,
    renderInstallBar,
    roleQueue,
    engineCooldownModels,
    fmtCountdown,
    goToRoles,
    getUpdates,
    view,
  };

  const models = createModelSection(ctx);
  const accounts = createAccountSection(ctx, models);
  const { allDiscoveredModels, initWhitelistSet, renderModelsSection } = models;
  const { renderAccountsSection, queueMembershipSummary } = accounts;

  async function fetchAccounts(eid, force = false) {
    const requestId = ++view.accountsRequestId;
    try {
      const qs = force ? "?force=1" : "";
      const res = await api(`/api/cli-engines/${encodeURIComponent(eid)}/accounts${qs}`);
      if (view.engineId === eid && view.accountsRequestId === requestId && res?.ok) {
        view.accountsData = res;
        scheduleRender();
      }
    } catch {
      /* non-fatal */
    }
  }

  function openDetail(eid) {
    if (!eid) return;
    view.engineId = eid;
    view.modelTab = "all";
    view.accountsData = null;
    view.lastLogin = getState()?.cliLogins?.[eid] || null;
    view.addingProfile = false;
    rename.reset();
    view.renameNotes = new Map();
    view.testResult = null;
    view.testing = false;
    view.diagOpen = new Set();
    view.modelsDirty = false;
    initWhitelistSet(eid);
    openModal({ type: "cli-detail", engineId: eid });
    void fetchAccounts(eid);
  }

  /* #34 — every account row carries a ≡ handle; pointer-events dragging (never HTML5 DnD)
     reorders the rotation priority. Contract: `PUT /api/cli-profiles/:engineId/reorder`
     with `{ profileIds }`. */
  function bindAccountDrag() {
    rename.bind(document);
    bindPointerSort({
      itemSelector: "[data-cd-acc-row]",
      handleSelector: "[data-cd-drag]",
      containerSelector: ".cli-detail-card",
      axis: "y",
      threshold: 4,
      isDisabled: () => !view.engineId,
      idOf: (node) => node.dataset.cdAccRow || "",
      onDrop: (order) => {
        if (order.length) void reorderAccounts(order);
      },
    });
  }

  async function reorderAccounts(profileIds) {
    try {
      const res = await api(`/api/cli-profiles/${encodeURIComponent(view.engineId)}/reorder`, {
        method: "PUT",
        body: { profileIds },
      });
      applyPayload(res);
      await fetchAccounts(view.engineId);
      await refreshState({ silent: true });
      showToast(L("账号顺序已保存", "Account order saved"));
    } catch (err) {
      showError("", err);
    }
  }

  function renderModal(overlayShell) {
    const eid = view.engineId;
    const st = getState() || {};
    const previousLogin = view.lastLogin;
    const login = st.cliLogins?.[eid] || null;
    view.lastLogin = login;
    const justSucceeded = login?.status === "succeeded" &&
      (previousLogin?.status !== "succeeded" || previousLogin.startedAt !== login.startedAt);
    const justFinished = ACTIVE_LOGIN_STATUSES.has(previousLogin?.status) && !ACTIVE_LOGIN_STATUSES.has(login?.status);
    if (justSucceeded || justFinished) void fetchAccounts(eid, true);
    const eng = st.engines?.[eid] || {};
    const preset = (st.cliEnginePresets || []).find((p) => p.id === eid) || {};
    const meta = st.cliEnginesMeta?.[eid] || {};
    const label = engineLabel(eid);
    const proto =
      eng.protocol ||
      preset.protocol ||
      meta.protocol ||
      (eid === "deepseek-harness" ? "acp" : eid === "codex" ? "native" : "");
    const downloadUrl = preset.downloadUrl || meta.downloadUrl || "";
    const updates = getUpdates?.();
    const cliUpd = (updates?.clis || []).find((c) => c.id === eid && c.hasUpdate);
    const queueParts = queueMembershipSummary(eid);

    return overlayShell(`<div class="modal wide" role="dialog" aria-modal="true" aria-label="${esc(label)}">
      <div class="modal-head">
        <div class="cli-detail-head-left">
          <div class="cli-detail-logo">${engineIconSvg(eid, 28)}</div>
          <div class="min-w-0">
            <div class="cli-detail-title-row">
              <span class="modal-title truncate">${esc(label)}</span>
              ${proto ? `<span class="tag ${proto === "acp" ? "blue" : "plain"}">${esc(proto.toUpperCase())}</span>` : ""}
              ${eng.version ? `<span class="tag plain mono">${esc(eng.version)}</span>` : ""}
              ${cliUpd
                ? `<button class="btn xs primary" data-action="cli-install-start" data-engine="${esc(eid)}" data-mode="update">↑ ${esc(L(`升级至 v${cliUpd.latestVersion}`, `Update to v${cliUpd.latestVersion}`))}</button>`
                : ""}
            </div>
          </div>
        </div>
        <div class="row" style="gap:8px;flex-shrink:0">
          ${downloadUrl
            ? `<a class="link-btn" href="${esc(downloadUrl)}" target="_blank" rel="noreferrer">${esc(downloadUrl.replace(/^https?:\/\//, ""))} ↗</a>`
            : ""}
          <button class="icon-btn" data-action="close-modal" aria-label="${esc(L("关闭", "Close"))}">${iconSvg("close")}</button>
        </div>
      </div>

      <div class="modal-body" style="gap:16px">
        <div class="cli-detail-sec">
          <div class="cli-detail-label">${esc(eid === "codex" ? L("账号与额度", "Account & quota") : L("账号与状态", "Account"))}</div>
          <div class="cli-detail-content">${renderAccountsSection(eid, eng)}</div>
        </div>

        <div class="cli-detail-sec">
          <div class="cli-detail-label">${esc(L("启用模型", "Models"))}</div>
          <div class="cli-detail-content">${renderModelsSection(eid)}</div>
        </div>

        <div class="cli-detail-sec">
          <div class="cli-detail-label">${esc(L("调度队列", "Queues"))}</div>
          <div class="cli-detail-content">
            <div class="cli-detail-queue-bar">
              <span>${queueParts.length
                ? esc(L(`当前已加入：${queueParts.join(" · ")}`, `In queues: ${queueParts.join(" · ")}`))
                : `<span style="color:var(--ink-3)">${esc(L("尚未加入任何角色队列", "Not in any role queue yet"))}</span>`}</span>
              <button class="link-btn" data-action="cd-goto-roles">${esc(L("去「角色与队列」管理 →", "Manage in Roles & Queues →"))}</button>
            </div>
          </div>
        </div>
      </div>

      <div class="modal-foot">
        <span class="field-hint">${esc(L("点击空白处或按 Esc 返回", "Click outside or press Esc to close"))}</span>
        <div class="spacer"></div>
        <button class="btn" data-action="close-modal">${esc(L("关闭", "Close"))}</button>
        <button class="btn primary" data-action="cd-save-whitelist" ${view.savingWhitelist ? "disabled" : ""}>${esc(view.savingWhitelist ? L("保存中…", "Saving…") : L("保存", "Save"))}</button>
      </div>
    </div>`);
  }

  function handleInput(el) {
    if (el.dataset.cdField === "renameNote") {
      rename.onInput(el);
      return true;
    }
    return false;
  }

  async function handleAction(action, target) {
    if (action === "cd-open") {
      openDetail(target.dataset.engine || "");
      return true;
    }
    if (action === "cd-model-tab") {
      view.modelTab = target.dataset.tab === "selected" ? "selected" : "all";
      scheduleRender();
      return true;
    }
    if (action === "cd-toggle-model") {
      const mid = target.dataset.model;
      if (!mid) return true;
      if (!view.selectedSet) initWhitelistSet(view.engineId);
      if (view.selectedSet.has(mid)) view.selectedSet.delete(mid);
      else view.selectedSet.add(mid);
      view.modelsDirty = true;
      scheduleRender();
      return true;
    }
    if (action === "cd-bulk-models") {
      const discovered = allDiscoveredModels(view.engineId);
      view.selectedSet = target.dataset.val === "all" ? new Set(discovered.map((m) => m.id)) : new Set();
      if (target.dataset.val !== "all") view.modelTab = "all";
      view.modelsDirty = true;
      scheduleRender();
      return true;
    }
    if (action === "cd-save-whitelist") {
      if (view.savingWhitelist) return true;
      const eid = view.engineId;
      const modelIds = [...(view.selectedSet || [])];
      view.savingWhitelist = true;
      scheduleRender();
      try {
        const res = await api(`/api/cli-engines/${encodeURIComponent(eid)}/whitelist`, {
          method: "POST",
          body: { modelIds },
        });
        applyPayload(res);
        view.modelsDirty = false;
        showToast(L("模型白名单已保存", "Model whitelist saved"));
        closeModal();
      } catch (err) {
        showError("", err);
      } finally {
        view.savingWhitelist = false;
        scheduleRender();
      }
      return true;
    }
    if (action === "cd-refresh-models") {
      try {
        await refreshState({ forceDetect: true, fetchRateLimits: view.engineId === "codex", silent: true });
        // #25 bug ⑤ — never discard the user's unsaved model picks on refresh.
        if (!view.modelsDirty) initWhitelistSet(view.engineId);
        await fetchAccounts(view.engineId, true);
        showToast(view.modelsDirty
          ? L("已重新拉取模型与账号状态（保留了你未保存的勾选）", "Refreshed models & account status (unsaved picks kept)")
          : L("已重新拉取模型与账号状态", "Refreshed models & account status"));
      } catch (err) {
        showError("", err);
      }
      return true;
    }
    if (action === "cd-test-cli") {
      view.testing = true;
      view.testResult = null;
      scheduleRender();
      try {
        const res = await api("/api/test-connection", { method: "POST", body: { mode: "cli", engine: view.engineId } });
        view.testResult = { ok: Boolean(res?.ok), latencyMs: res?.latencyMs || 0, error: res?.error || "" };
      } catch (err) {
        view.testResult = { ok: false, error: err?.message || String(err) };
      } finally {
        view.testing = false;
        scheduleRender();
      }
      return true;
    }
    if (action === "cd-toggle-diag") {
      const key = target.dataset.key || "";
      if (!key) return true;
      if (!(view.diagOpen instanceof Set)) view.diagOpen = new Set();
      if (view.diagOpen.has(key)) view.diagOpen.delete(key);
      else view.diagOpen.add(key);
      scheduleRender();
      return true;
    }
    if (action === "cd-goto-roles") {
      closeModal();
      goToRoles();
      return true;
    }
    if (action === "cd-rename-profile") {
      rename.begin(target.dataset.profile, target.dataset.note);
      return true;
    }
    if (action === "cd-open-add-profile") {
      view.addingProfile = true;
      view.profileRegionDraft = "cn";
      scheduleRender();
      return true;
    }
    if (action === "cd-profile-region") {
      view.profileRegionDraft = target.dataset.region === "global" ? "global" : "cn";
      scheduleRender();
      return true;
    }
    if (action === "cd-cancel-add-profile") {
      view.addingProfile = false;
      scheduleRender();
      return true;
    }
    if (action === "cd-save-profile") {
      if (view.addingLogin) return true;
      const eid = view.engineId;
      const region = hasRegionChoice(getState(), eid) && view.profileRegionDraft === "global" ? "global" : "cn";
      view.addingLogin = true;
      scheduleRender();
      try {
        const res = await api(`/api/cli-engines/${encodeURIComponent(eid)}/accounts`, {
          method: "POST",
          body: { region, locale: isEn() ? "en" : "zh" },
        });
        if (view.engineId === eid) {
          view.addingProfile = false;
          // Publish the new slot immediately without a pre-login account probe.
          if (res?.profiles) {
            const data = view.accountsData || {};
            view.accountsData = {
              ...data,
              profiles: res.profiles.map(profile => ({ ...data.profiles?.find(row => row.id === profile.id), ...profile })),
            };
          }
        }
        if (res?.profile?.id) {
          await api(`/api/cli-engines/${encodeURIComponent(eid)}/login`, {
            method: "POST",
            body: { region, profileId: res.profile.id, autoOpen: true },
          });
          await refreshState({ silent: true });
        }
      } catch (err) {
        showError("", err);
      } finally {
        view.addingLogin = false;
        scheduleRender();
      }
      return true;
    }
    if (action === "cd-toggle-profile") {
      const pid = target.dataset.profile;
      const profiles = view.accountsData?.profiles || [];
      const cur = profiles.find((p) => p.id === pid);
      if (!cur) return true;
      try {
        await api(`/api/cli-engines/${encodeURIComponent(view.engineId)}/accounts/${encodeURIComponent(pid)}`, {
          method: "PATCH",
          body: { enabled: !cur.enabled },
        });
        await fetchAccounts(view.engineId);
        await refreshState({ silent: true });
      } catch (err) {
        showError("", err);
      }
      return true;
    }
    if (action === "cd-del-profile") {
      const pid = target.dataset.profile;
      if (!pid || pid === "default") return true;
      try {
        await api(`/api/cli-engines/${encodeURIComponent(view.engineId)}/accounts/${encodeURIComponent(pid)}`, {
          method: "DELETE",
        });
        await fetchAccounts(view.engineId);
        await refreshState({ silent: true });
        showToast(L("已移除隔离账号", "Isolated account removed"));
      } catch (err) {
        showError("", err);
      }
      return true;
    }
    if (action === "cd-toggle-default") {
      // #25 bug ② — the main account gets the same enable/disable switch as the isolated ones.
      const profiles = view.accountsData?.profiles || [];
      const cur = profiles.find((p) => p.id === "default" || p.isDefault) || { enabled: true };
      try {
        const res = await api(`/api/cli-profiles/${encodeURIComponent(view.engineId)}/default`, {
          method: "PATCH",
          body: { enabled: !cur.enabled },
        });
        applyPayload(res);
        await fetchAccounts(view.engineId);
        await refreshState({ silent: true });
      } catch (err) {
        showError("", err);
      }
      return true;
    }
    if (action === "cd-unbind-default") {
      // Unbind inside A.stand only — external account files are never touched.
      const ok = window.confirm(L(
        "仅在 A.stand 内解绑主账号，不会删除外部账号文件。确认解绑？",
        "This only unbinds the main account inside A.stand; external account files are kept. Continue?"
      ));
      if (!ok) return true;
      try {
        const res = await api(`/api/cli-profiles/${encodeURIComponent(view.engineId)}/default`, { method: "DELETE" });
        applyPayload(res);
        await fetchAccounts(view.engineId);
        await refreshState({ silent: true });
        showToast(L("已在 A.stand 内解绑主账号", "Main account unbound inside A.stand"));
      } catch (err) {
        showError("", err);
      }
      return true;
    }
    return false;
  }

  return {
    openDetail,
    renderModal,
    handleInput,
    handleAction,
    bindAccountDrag,
    reset: () => {
      rename.reset();
      view.renameNotes = new Map();
      view.addingProfile = false;
      view.testResult = null;
    },
  };
}
