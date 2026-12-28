import { apiModels } from "../../core/model-catalog.js";
import { handlePricingAction, pricingActions } from "./pricing-actions.js";
import { t } from "../../core/translations.js";
import { api, applyPayload, askConfirm, closeModal, refreshState, saveSettings, scheduleRender, showError, showToast } from "../../core/ui-runtime.js";
import { state, ui } from "../../core/ui-state.js";

export const settingsActions = new Set(["diag-export", "diag-open-logs", "clear-logs", "toggle-bool", "set-number", "toggle-inspector", "redetect-concurrency", ...pricingActions]);

export async function handleSettingsAction(action, target) {
  if (pricingActions.has(action)) return handlePricingAction(action, target);
  switch (action) {
    case "diag-export": {
      if (ui.diagExporting) return;
      ui.diagExporting = true;
      ui.diagExportError = "";
      scheduleRender();
      try {
        const res = await api("/api/diagnostics/export", { method: "POST", body: { reveal: true } });
        ui.diagExportResult = res;
        showToast(`${t("diagExportDone")} · ${res.fileName || "—"}`);
      } catch (err) {
        ui.diagExportResult = null;
        ui.diagExportError = err?.message || String(err);
        showError(t("diagFailed"), err);
      } finally {
        ui.diagExporting = false;
        scheduleRender();
      }
      return;
    }
    case "diag-open-logs": {
      try {
        await api("/api/diagnostics/open-logs", { method: "POST", body: { subdir: "root" } });
        showToast(t("diagOpenOk"));
      } catch (err) {
        showError("", err);
      }
      return;
    }
    case "clear-logs": {
      askConfirm({
        title: t("confirmClearLogs"),
        message: t("confirmClearLogsMsg"),
        confirmLabel: t("clearLogs"),
        danger: true,
        run: async () => {
          try {
            const res = await api("/api/clear-logs", { method: "POST", body: {} });
            applyPayload(res);
            if (!res?.state) await refreshState({ silent: true });
            closeModal();
            showToast(t("logsCleared"));
          } catch (err) {
            showError("", err);
          }
        },
      });
      return;
    }
    case "toggle-bool": {
      const key = target.dataset.key;
      if (!key) return;
      void saveSettings({ [key]: !state?.settings?.[key] });
      return;
    }
    case "set-number": {
      const key = target.dataset.key;
      const value = Number(target.dataset.value);
      if (!key || !Number.isFinite(value)) return;
      void saveSettings({ [key]: value });
      return;
    }
    case "redetect-concurrency": {
      try {
        const res = await api("/api/settings", { method: "POST", body: { redetectConcurrency: true } });
        applyPayload(res);
        const rec = state?.hardwareConcurrency?.recommended
          ?? res?.hardwareConcurrency?.recommended
          ?? res?.state?.hardwareConcurrency?.recommended;
        if (rec != null) showToast(t("hwRedetected", rec));
        else showToast(t("hwRedetected", "—"), "error");
      } catch (err) {
        showError("", err);
      }
      return;
    }
    case "toggle-inspector": {
      const models = apiModels();
      const enabled = Boolean(state?.settings?.inspectorEnabled && state?.settings?.inspectorModelId);
      if (enabled) {
        void saveSettings({ inspectorEnabled: false });
        return;
      }
      if (!models.length) {
        showToast(t("inspectorNeedModel"), "error");
        return;
      }
      const keep = models.some((m) => m.id === state?.settings?.inspectorModelId);
      void saveSettings({
        inspectorEnabled: true,
        inspectorModelId: keep ? state.settings.inspectorModelId : models[0].id,
      });
      return;
    }
  }
}
