import { openChannelForm, syncChannelForm } from "./channel-form.js";
import { bindPointerSort } from "../../core/pointer-sort.js";
import { isEn, t } from "../../core/translations.js";
import { api, applyPayload, askConfirm, closeModal, refreshState, scheduleRender, showError, showToast } from "../../core/ui-runtime.js";
import { state, ui } from "../../core/ui-state.js";

const L = (zh, en) => (isEn() ? en : zh);

export const providerActions = new Set(["refresh-quota", "test-cli", "test-channel", "open-channel", "edit-channel", "delete-channel", "toggle-channel-enabled", "remove-channel-model", "toggle-channel-model", "clear-channel-models", "add-manual-model", "fetch-channel-models", "test-channel-form", "save-channel", "pv-reorder-account"]);

/**
 * #34 — accounts are reordered directly on the provider card by dragging their circular
 * badges horizontally. Persistence contract unchanged:
 * `PUT /api/cli-profiles/:engineId/reorder` with `{ profileIds }`.
 */
export function bindProviderDrag() {
  bindPointerSort({
    itemSelector: "[data-pv-drag]",
    containerSelector: "[data-pv-account-row]",
    axis: "x",
    threshold: 5,
    idOf: (node) => node.dataset.pvProfile || "",
    onFinish: () => scheduleRender(false),
    onDrop: (order, { item }) => {
      const engine = item.dataset.pvDrag || item.closest("[data-pv-engine]")?.dataset.pvEngine || "";
      if (!engine || !order.length) return;
      void reorderAccounts(engine, order);
    },
  });
}

async function reorderAccounts(engineId, profileIds) {
  try {
    const res = await api(`/api/cli-profiles/${encodeURIComponent(engineId)}/reorder`, {
      method: "PUT",
      body: { profileIds },
    });
    applyPayload(res);
    if (!res?.state) await refreshState({ silent: true });
    showToast(L("账号顺序已保存", "Account order saved"));
  } catch (err) {
    showError("", err);
  }
}

export async function handleProviderAction(action, target) {
  if (action === "pv-reorder-account") return;
  switch (action) {
    case "refresh-quota": {
      try {
        await refreshState({ forceDetect: false, fetchRateLimits: true, silent: true });
        const rl = state?.codexRateLimits;
        const offline = Boolean(ui.offline);
        if (offline || rl?.cached || rl?.stale) {
          // Honest feedback: the cards keep showing the last cached snapshot.
          showToast(L("离线，仍显示缓存", "Offline — showing cached quota"), "error");
        } else if (!rl) {
          showToast(L("刷新失败", "Refresh failed"), "error");
        } else {
          showToast(L("额度已刷新", "Quota refreshed"));
        }
      } catch (err) {
        showToast(`${L("刷新失败", "Refresh failed")}${err?.message ? `: ${err.message}` : ""}`, "error");
      }
      return;
    }
    case "test-cli": {
      const eid = target.dataset.engine;
      ui.channelTest = { key: `cli:${eid}`, loading: true, ok: false, error: "", latencyMs: 0 };
      scheduleRender();
      try {
        const res = await api("/api/test-connection", { method: "POST", body: { mode: "cli", engine: eid } });
        ui.channelTest = { key: `cli:${eid}`, loading: false, ok: Boolean(res?.ok), error: res?.error || "", latencyMs: res?.latencyMs || 0 };
      } catch (err) {
        ui.channelTest = { key: `cli:${eid}`, loading: false, ok: false, error: err?.message || "", latencyMs: 0 };
      }
      scheduleRender();
      return;
    }
    case "test-channel": {
      const channelId = target.dataset.channel;
      const channel = (state?.settings?.channels || []).find((c) => c.id === channelId);
      if (!channel) return;
      ui.channelTest = { key: `channel:${channelId}`, loading: true, ok: false, error: "" };
      scheduleRender();
      try {
        const res = await api("/api/test-connection", {
          method: "POST",
          body: { mode: "api", baseUrl: channel.baseUrl, channelId, modelId: channel.models?.[0]?.id },
        });
        ui.channelTest = { key: `channel:${channelId}`, loading: false, ok: Boolean(res?.ok), error: res?.error || "" };
      } catch (err) {
        ui.channelTest = { key: `channel:${channelId}`, loading: false, ok: false, error: err?.message || "" };
      }
      scheduleRender();
      return;
    }
    case "open-channel":
      openChannelForm(null);
      return;
    case "edit-channel": {
      const channel = (state?.settings?.channels || []).find((c) => c.id === target.dataset.channel);
      if (channel) openChannelForm(channel);
      return;
    }
    case "toggle-channel-enabled": {
      const channelId = target.dataset.channel;
      const channel = (state?.settings?.channels || []).find((c) => c.id === channelId);
      if (!channel) return;
      const enabled = channel.enabled === false;
      try {
        const res = await api(`/api/channels/${encodeURIComponent(channelId)}/enable`, {
          method: "POST",
          body: { enabled },
        });
        applyPayload(res);
        if (!res?.state) await refreshState({ silent: true });
        showToast(enabled ? L("渠道已启用", "Channel enabled") : L("渠道已停用", "Channel disabled"));
      } catch (err) {
        showError("", err);
      }
      return;
    }
    case "delete-channel": {
      const channelId = target.dataset.channel;
      askConfirm({
        title: t("confirmDeleteChannel"),
        message: t("confirmDeleteChannelMsg"),
        confirmLabel: t("delete"),
        danger: true,
        run: async () => {
          try {
            const res = await api(`/api/channels/${encodeURIComponent(channelId)}`, { method: "DELETE" });
            applyPayload(res);
            if (!res?.state) await refreshState({ silent: true });
            closeModal();
            showToast(t("channelDeleted"));
          } catch (err) {
            showError("", err);
          }
        },
      });
      return;
    }
    case "remove-channel-model": {
      const channelId = target.dataset.channel;
      const modelId = target.dataset.model;
      try {
        const res = await api(`/api/channels/${encodeURIComponent(channelId)}/remove-model`, {
          method: "POST",
          body: { modelId },
        });
        applyPayload(res);
        if (!res?.state) await refreshState({ silent: true });
        showToast(t("modelRemoved"));
      } catch (err) {
        showError("", err);
      }
      return;
    }
    case "toggle-channel-model": {
      const modelId = target.dataset.model;
      const form = ui.channelForm;
      if (!form) return;
      const selected = new Set(form.selectedModels || []);
      if (selected.has(modelId)) selected.delete(modelId);
      else selected.add(modelId);
      form.selectedModels = [...selected];
      scheduleRender();
      return;
    }
    case "clear-channel-models":
      if (ui.channelForm) ui.channelForm.selectedModels = [];
      scheduleRender();
      return;
    case "add-manual-model": {
      const form = ui.channelForm;
      if (!form) return;
      const input = document.querySelector('[data-channel-field="manualModel"]');
      const name = input ? input.value.trim() : "";
      if (!name) return;
      const available = [...(form.availableModels || [])];
      if (!available.some((m) => m.id === name)) available.push({ id: name });
      form.availableModels = available;
      form.selectedModels = [...new Set([...(form.selectedModels || []), name])];
      form.manualModel = "";
      if (input) input.value = "";
      scheduleRender();
      return;
    }
    case "fetch-channel-models": {
      const form = ui.channelForm;
      if (!form) return;
      syncChannelForm();
      ui.channelFetchError = "";
      const baseUrl = String(form.baseUrl || "").trim();
      if (!baseUrl) {
        ui.channelFetchError = t("missingBaseUrl");
        scheduleRender();
        return;
      }
      form.fetching = true;
      scheduleRender();
      try {
        const res = await api("/api/fetch-models", {
          method: "POST",
          body: { baseUrl, apiKey: form.apiKey || "", channelId: form.id || undefined },
        });
        if (res?.ok && Array.isArray(res.models)) {
          const merged = new Map((form.availableModels || []).map((m) => [m.id, m]));
          for (const m of res.models) {
            const id = typeof m === "string" ? m : m.id || m.modelName || m.name;
            if (id) merged.set(id, { id });
          }
          form.availableModels = [...merged.values()];
          form.selectedModels = [...new Set([...(form.selectedModels || []), ...res.models.map((m) => (typeof m === "string" ? m : m.id || m.modelName || m.name)).filter(Boolean)])];
        } else {
          ui.channelFetchError = `${t("fetchFailed")}${res?.error ? `: ${res.error}` : ""}`;
        }
      } catch (err) {
        ui.channelFetchError = `${t("fetchFailed")}: ${err?.message || ""}`;
      } finally {
        form.fetching = false;
        scheduleRender();
      }
      return;
    }
    case "test-channel-form": {
      const form = ui.channelForm;
      if (!form) return;
      syncChannelForm();
      const baseUrl = String(form.baseUrl || "").trim();
      const apiKey = String(form.apiKey || "").trim();
      if (!baseUrl) {
        form.error = t("missingBaseUrl");
        scheduleRender();
        return;
      }
      if (/^https?:\/\//i.test(apiKey)) {
        form.error = t("keyLooksLikeUrl");
        scheduleRender();
        return;
      }
      form.error = "";
      form.testResult = null;
      form.testing = true;
      scheduleRender();
      try {
        const res = await api("/api/test-connection", {
          method: "POST",
          body: { mode: "api", baseUrl, apiKey, channelId: form.id || undefined, modelId: form.selectedModels?.[0] },
        });
        form.testResult = { ok: Boolean(res?.ok), error: res?.error || "" };
      } catch (err) {
        form.testResult = { ok: false, error: err?.message || "" };
      } finally {
        form.testing = false;
        scheduleRender();
      }
      return;
    }
    case "save-channel": {
      const form = ui.channelForm;
      if (!form) return;
      syncChannelForm();
      const baseUrl = String(form.baseUrl || "").trim();
      const apiKey = String(form.apiKey || "").trim();
      const modelNames = [...new Set(form.selectedModels || [])];
      if (!baseUrl) {
        form.error = t("missingBaseUrl");
        scheduleRender();
        return;
      }
      if (!form.id && !apiKey) {
        form.error = t("missingKey");
        scheduleRender();
        return;
      }
      if (!modelNames.length) {
        form.error = t("noModelsSelected");
        scheduleRender();
        return;
      }
      form.error = "";
      ui.channelSaving = true;
      scheduleRender();
      try {
        const res = await api("/api/channels", {
          method: "POST",
          body: {
            id: form.id || undefined,
            name: form.name || "",
            providerId: form.providerId || "custom",
            baseUrl,
            apiKey: apiKey || undefined,
            modelNames,
          },
        });
        applyPayload(res);
        if (!res?.state) await refreshState({ silent: true });
        ui.channelSaving = false;
        closeModal();
        showToast(t("channelSaved"));
      } catch (err) {
        ui.channelSaving = false;
        form.error = err?.message || t("saveFailed");
        scheduleRender();
      }
      return;
    }
  }
}
