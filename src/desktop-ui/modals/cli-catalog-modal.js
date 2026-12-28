/**
 * A.stand v2 — Multi-CLI Engine Catalog & Custom ACP/Headless Engine Modal.
 *
 * Keeps the main "模型供应商" page crisp by showing only installed / custom
 * CLI engines by default, while tucking official presets (OpenCode, Doubao,
 * Qoder, MiniMax, Kimi, CodeBuddy, Qwen, Gemini, Cursor, Claude)
 * and the Custom CLI editor into this focused modal.
 *
 * This entry only owns modal state and action dispatch; the tabs and the shared
 * install/login progress bars live in `cli-catalog/*`.
 */

import { createLoginBars } from "./cli-catalog/login-bars.js";
import { createPresetsTab } from "./cli-catalog/presets-tab.js";
import { parseArgsText, resetForm, renderCustomTab } from "./cli-catalog/custom-tab.js";
import { hasRegionChoice } from "../core/cli-meta.js";

export function createCliCatalogModal(host) {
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
    copyText,
    isEn,
    getState,
    applyPayload,
    refreshState,
    engineLabel,
    engineTag,
  } = host;

  const L = (zh, enText) => (isEn() ? enText : zh);

  const view = {
    tab: "presets", // "presets" | "custom"
    search: "",
    saving: false,
    error: "",
    form: null,
    regionPicker: null, // { engineId, profileId }
    loginBusyId: "",
    installBusyId: "",
    dismissedLogins: {}, // engineId -> finishedAt
    dismissedInstalls: {}, // engineId -> finishedAt
  };

  const ctx = {
    esc,
    L,
    api,
    iconSvg,
    engineIconSvg,
    scheduleRender,
    openModal,
    closeModal,
    showToast,
    showError,
    copyText,
    isEn,
    getState,
    applyPayload,
    refreshState,
    engineLabel,
    engineTag,
    view,
  };

  const bars = createLoginBars(ctx);
  const presets = createPresetsTab(ctx, bars);
  const { renderInstallBar, renderLoginBar } = bars;

  function openCatalog(tab = "presets", existingCustom = null) {
    view.tab = tab === "custom" ? "custom" : "presets";
    view.search = "";
    view.error = "";
    if (tab === "custom") resetForm(view, existingCustom);
    else if (!view.form) resetForm(view, null);
    openModal({ type: "cli-catalog" });
  }

  function renderModal(overlayShell, modalHeader) {
    const isCustom = view.tab === "custom";
    const isEdit = Boolean(view.form?.editingId);
    return overlayShell(`<div class="modal wide" role="dialog" aria-modal="true" aria-label="${esc(L("CLI 引擎目录", "CLI engine catalog"))}">
      ${modalHeader(
        L("发现与添加 CLI 引擎", "Discover & add CLI engines"),
        L("直接把各家官方 CLI 作为白泽 / 祝融的子 Agent 容器，用自带账号积分零反代运行", "Use native official CLIs as Oracle / Hephaestus containers with your own account credits")
      )}
      <div class="modal-body">
        <div class="seg" role="tablist" style="align-self:flex-start">
          <button class="seg-btn ${!isCustom ? "active" : ""}" data-action="cli-tab" data-tab="presets">${esc(L("官方 CLI 预设", "Official presets"))}</button>
          <button class="seg-btn ${isCustom ? "active" : ""}" data-action="cli-tab" data-tab="custom">${esc(isEdit ? L("编辑自定义 CLI", "Edit custom CLI") : L("自定义 ACP / Headless CLI", "Custom ACP / Headless CLI"))}</button>
        </div>
        ${isCustom ? renderCustomTab(ctx) : presets.renderPresetsTab()}
      </div>
      <div class="modal-foot">
        ${!isCustom
          ? `<button class="btn" data-action="cli-refresh-detect">${iconSvg("refresh")} ${esc(L("重新检测本机 CLI", "Re-scan local CLIs"))}</button>`
          : ""}
        <div class="spacer"></div>
        <button class="btn" data-action="close-modal">${esc(L("关闭", "Close"))}</button>
        ${isCustom
          ? `<button class="btn primary" data-action="cli-save-custom" ${view.saving ? "disabled" : ""}>${esc(view.saving ? L("保存中…", "Saving…") : L("保存引擎", "Save engine"))}</button>`
          : ""}
      </div>
    </div>`);
  }

  function handleInput(el) {
    const field = el.dataset.cliField;
    if (!field) return false;
    if (field === "search") {
      view.search = el.value;
      scheduleRender();
      return true;
    }
    if (!view.form) resetForm(view, null);
    view.form[field] = el.value;
    return true;
  }

  async function handleAction(action, target) {
    if (action === "cli-open-catalog") {
      openCatalog("presets");
      return true;
    }
    if (action === "cli-open-custom") {
      const id = target.dataset.engine || "";
      const existing = id ? (getState()?.customCliEngines || []).find((c) => c.id === id) || null : null;
      openCatalog("custom", existing);
      return true;
    }
    if (action === "cli-tab") {
      const next = target.dataset.tab === "custom" ? "custom" : "presets";
      view.tab = next;
      if (next === "custom" && !view.form) resetForm(view, null);
      view.error = "";
      scheduleRender();
      return true;
    }
    if (action === "cli-set-proto") {
      if (!view.form) resetForm(view, null);
      const proto = target.dataset.proto === "headless" ? "headless" : "acp";
      view.form.protocol = proto;
      if (!view.form.argsText || view.form.argsText === "acp" || view.form.argsText === "-p {prompt}") {
        view.form.argsText = proto === "acp" ? "acp" : "-p {prompt}";
      }
      scheduleRender();
      return true;
    }
    if (action === "cli-copy") {
      const text = target.dataset.text || "";
      if (text) void copyText(text, L("已复制到剪贴板", "Copied to clipboard"));
      return true;
    }
    if (action === "cli-install-start") {
      const eid = target.dataset.engine || "";
      const mode = target.dataset.mode === "update" ? "update" : "install";
      if (!eid) return true;
      delete view.dismissedInstalls[eid];
      view.installBusyId = eid;
      scheduleRender();
      try {
        const res = await api(`/api/cli-engines/${encodeURIComponent(eid)}/install`, {
          method: "POST",
          body: { mode },
        });
        view.installBusyId = "";
        applyPayload(res);
        await refreshState({ forceDetect: true, silent: true });
        if (res?.ok) {
          showToast(L("CLI 安装任务已启动，进度将实时更新", "CLI install started — live progress below"));
        }
      } catch (err) {
        view.installBusyId = "";
        await refreshState({ silent: true });
        showError("", err);
      }
      scheduleRender();
      return true;
    }
    if (action === "cli-install-cancel") {
      const eid = target.dataset.engine || "";
      if (!eid) return true;
      view.installBusyId = "";
      try {
        await api(`/api/cli-engines/${encodeURIComponent(eid)}/install/cancel`, { method: "POST", body: {} });
        await refreshState({ silent: true });
      } catch (err) {
        showError("", err);
      }
      scheduleRender();
      return true;
    }
    if (action === "cli-install-dismiss") {
      const eid = target.dataset.engine || "";
      const s = getState()?.cliInstalls?.[eid];
      if (eid && s?.finishedAt) view.dismissedInstalls[eid] = s.finishedAt;
      scheduleRender();
      return true;
    }
    if (action === "cli-login-region-cancel") {
      view.regionPicker = null;
      scheduleRender();
      return true;
    }
    if (action === "cli-login-start") {
      const eid = target.dataset.engine || "";
      const rawRegion = target.dataset.region || "";
      const profileId = target.dataset.profile || "";
      if (!eid) return true;
      if (hasRegionChoice(getState(), eid) && !rawRegion) {
        view.regionPicker = { engineId: eid, profileId };
        delete view.dismissedLogins[eid];
        scheduleRender();
        return true;
      }
      const region = rawRegion === "global" ? "global" : "cn";
      if (view.regionPicker?.engineId === eid) view.regionPicker = null;
      delete view.dismissedLogins[eid];
      view.loginBusyId = eid;
      scheduleRender();
      try {
        const res = await api(`/api/cli-engines/${encodeURIComponent(eid)}/login`, {
          method: "POST",
          body: { region, profileId: profileId || undefined, autoOpen: true },
        });
        view.loginBusyId = "";
        applyPayload(res);
        if (!res?.state) await refreshState({ silent: true });
        if (res?.login?.mode === "browser" && res?.login?.authUrl) {
          showToast(L("请在浏览器中完成授权", "Finish sign-in in your browser"));
        } else if (res?.login?.mode === "qr" && res?.login?.qrDataUrl) {
          showToast(L("二维码已生成，请使用豆包 App 扫码确认", "QR code ready — scan with Doubao app"));
        }
      } catch (err) {
        view.loginBusyId = "";
        await refreshState({ silent: true });
        showError("", err);
      }
      scheduleRender();
      return true;
    }
    if (action === "cli-login-reopen") {
      const eid = target.dataset.engine || "";
      if (!eid) return true;
      try {
        await api(`/api/cli-engines/${encodeURIComponent(eid)}/login/reopen`, { method: "POST", body: {} });
        showToast(L("已重新打开浏览器授权页", "Reopened login page in browser"));
      } catch (err) {
        showError("", err);
      }
      return true;
    }
    if (action === "cli-login-cancel") {
      const eid = target.dataset.engine || "";
      if (!eid) return true;
      view.loginBusyId = "";
      try {
        const res = await api(`/api/cli-engines/${encodeURIComponent(eid)}/login/cancel`, { method: "POST", body: {} });
        applyPayload(res);
        if (!res?.state) await refreshState({ silent: true });
      } catch (err) {
        showError("", err);
      }
      scheduleRender();
      return true;
    }
    if (action === "cli-login-dismiss") {
      const eid = target.dataset.engine || "";
      const s = getState()?.cliLogins?.[eid];
      if (eid && s?.finishedAt) view.dismissedLogins[eid] = s.finishedAt;
      scheduleRender();
      return true;
    }
    if (action === "cli-refresh-detect") {
      try {
        await refreshState({ forceDetect: true, fetchRateLimits: false, silent: true });
        showToast(L("已重新检测本机 CLI", "Local CLIs re-scanned"));
      } catch (err) {
        showError("", err);
      }
      return true;
    }
    if (action === "cli-save-custom") {
      if (!view.form || view.saving) return true;
      const f = view.form;
      const id = (f.editingId || f.id || "").trim().toLowerCase();
      const name = (f.name || "").trim();
      const command = (f.command || "").trim();
      if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(id)) {
        view.error = L("引擎 ID 需为 2-32 位小写字母、数字或连字符", "Engine ID must be 2-32 lowercase letters, digits or hyphens");
        scheduleRender();
        return true;
      }
      if (!name || !command) {
        view.error = L("请填写显示名称与可执行命令", "Display name and command are required");
        scheduleRender();
        return true;
      }
      view.saving = true;
      view.error = "";
      scheduleRender();
      try {
        const res = await api("/api/cli-engines", {
          method: "POST",
          body: {
            id,
            name,
            labelZh: name,
            labelEn: name,
            shortTag: (f.shortTag || "").trim() || name.slice(0, 3).toUpperCase(),
            protocol: f.protocol === "headless" ? "headless" : "acp",
            command,
            args: parseArgsText(f.argsText),
            loginCmd: (f.loginCmd || "").trim(),
            installCmd: (f.installCmd || "").trim(),
          },
        });
        applyPayload(res);
        if (!res?.state) await refreshState({ forceDetect: true, silent: true });
        view.saving = false;
        closeModal();
        showToast(L("自定义 CLI 引擎已保存", "Custom CLI engine saved"));
      } catch (err) {
        view.saving = false;
        view.error = err?.message || L("保存失败", "Failed to save");
        scheduleRender();
      }
      return true;
    }
    if (action === "cli-delete-custom") {
      const id = target.dataset.engine;
      if (!id) return true;
      try {
        const res = await api(`/api/cli-engines/${encodeURIComponent(id)}`, { method: "DELETE" });
        applyPayload(res);
        if (!res?.state) await refreshState({ forceDetect: true, silent: true });
        showToast(L("已删除自定义 CLI 引擎", "Custom CLI engine removed"));
      } catch (err) {
        showError("", err);
      }
      return true;
    }
    return false;
  }

  return {
    openCatalog,
    renderModal,
    renderLoginBar,
    renderInstallBar,
    handleInput,
    handleAction,
    reset: () => {
      view.error = "";
    },
  };
}
