import { useEffect } from "react";
import { Icon } from "../components/Icon";
import { useStoreSnapshot, openModal } from "../store";
import { NumberSettingRow, BoolSettingRow } from "./settings/SettingsControls";
import { PricingCard } from "./settings/PricingCard";
import {
  state, ui, saveSettings, setLanguage, applyTheme, ensureSystemPaths, copyText,
  api, applyPayload, showToast, showError, bilingual, t, isEn, apiModels, fmtBytes, fmtClock,
  DEFAULT_GATEWAY_HOST, DEFAULT_GATEWAY_PORT, notifyStore,
} from "./settings/settings-headless";
import type { UiModal } from "../types";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="section-head"><span className="section-title">{title}</span></div>
      <div className="settings-group" style={{ marginTop: 9 }}>{children}</div>
    </div>
  );
}

export default function SettingsPage() {
  const { ui: storeUi } = useStoreSnapshot();
  const s = state?.settings || {};
  const daemon = state?.daemon || {};
  const hw = state?.hardwareConcurrency || null;
  const host = daemon.host || DEFAULT_GATEWAY_HOST;
  const port = daemon.port || DEFAULT_GATEWAY_PORT;
  const mcpUrl = daemon.mcpUrl || `http://${host}:${port}/mcp`;
  const dataDir = state?.dataDir || daemon.dataDir || ui.systemPaths?.dataDir || "—";
  const buildDisplay = state?.buildInfo?.display
    || (typeof __ASTAND_BUILD_DISPLAY__ !== "undefined" ? __ASTAND_BUILD_DISPLAY__ : "")
    || "2.1.0";

  useEffect(() => {
    ensureSystemPaths();
    const timer = setTimeout(() => { ensureSystemPaths(); notifyStore(); }, 600);
    return () => clearTimeout(timer);
  }, []);

  const toggleBool = (key: string, next: boolean) => {
    if (state?.settings) state.settings[key] = next;
    notifyStore();
    void Promise.resolve(saveSettings({ [key]: next })).then(() => notifyStore());
  };

  const openClearLogsConfirm = () => {
    openModal({
      type: "confirm",
      title: t("confirmClearLogs"),
      message: t("confirmClearLogsMsg"),
      confirmLabel: t("clearLogs"),
      danger: true,
      run: async () => {
        try {
          const res = await api("/api/clear-logs", { method: "POST", body: {} });
          applyPayload(res);
          notifyStore();
          showToast(t("logsCleared"));
        } catch (err) {
          showError("", err);
        }
      },
    });
  };

  const runDiagExport = async () => {
    if (ui.diagExporting) return;
    ui.diagExporting = true;
    ui.diagExportError = "";
    notifyStore();
    try {
      const res = await api("/api/diagnostics/export", { method: "POST", body: { reveal: true } });
      ui.diagExportResult = res;
      showToast(`${t("diagExportDone")} · ${res?.fileName || "—"}`);
    } catch (err) {
      ui.diagExportResult = null;
      ui.diagExportError = (err as Error)?.message || String(err);
      showError(t("diagFailed"), err);
    } finally {
      ui.diagExporting = false;
      notifyStore();
    }
  };

  const models = apiModels();
  const inspectorOn = Boolean(s.inspectorEnabled && s.inspectorModelId);
  const currentInspectorModel = models.find((m: any) => m.id === s.inspectorModelId);

  return (
    <div className="content-inner" data-react-settings-page="1">
      <Section title={t("secDispatch")}>
        <NumberSettingRow
          settingKey="maxConcurrency"
          title={t("maxConcurrency")}
          desc={t("maxConcurrencyDesc")}
          min={1}
          max={16}
          presets={[1, 2, 3, 4, 6, 8]}
          fallback={8}
          hw={hw}
        />
        <NumberSettingRow
          settingKey="defaultEntryConcurrency"
          title={bilingual("单模型默认并发", "Default per-model concurrency")}
          desc={bilingual("新添加进角色队列的模型默认并发上限；已在队列行内单独调过的条目不受影响。", "Default concurrency for newly added models; per-entry overrides are preserved.")}
          min={1}
          max={16}
          presets={[1, 2, 3, 4, 6]}
          fallback={2}
        />
        <NumberSettingRow
          settingKey="silentCheckinMin"
          title={t("silentCheckin")}
          desc={t("silentCheckinDesc")}
          min={1}
          max={30}
          presets={[1, 3, 5, 10]}
          fallback={10}
          formatLabel={(n) => `${n}${t("minuteUnit")}`}
        />
        <NumberSettingRow
          settingKey="longRunCheckinMin"
          title={t("longRunCheckin")}
          desc={t("longRunCheckinDesc")}
          min={0}
          max={120}
          presets={[0, 15, 30, 60]}
          fallback={30}
          formatLabel={(n) => (n === 0 ? t("unlimited") : `${n}${t("minuteUnit")}`)}
        />
        <BoolSettingRow settingKey="autoFallbackOnLimit" title={t("autoFallback")} desc={t("autoFallbackDesc")} checked={Boolean(s.autoFallbackOnLimit)} onToggle={(next) => toggleBool("autoFallbackOnLimit", next)} />
        <BoolSettingRow settingKey="memoryProtectionEnabled" title={t("memoryProtection")} desc={t("memoryProtectionDesc")} checked={Boolean(s.memoryProtectionEnabled)} onToggle={(next) => toggleBool("memoryProtectionEnabled", next)} />
      </Section>

      <Section title={t("secAutomation")}>
        <div className="setting-item column" data-inspector-row="1">
          <div className="row" style={{ width: "100%", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <div className="setting-meta">
              <div className="setting-title">{t("inspector")}</div>
              <div className="setting-desc">{t("inspectorDesc")}</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={inspectorOn}
              aria-label={t("inspector")}
              disabled={!models.length && !inspectorOn}
              className={`switch sm ${inspectorOn ? "on" : ""}`}
              onClick={() => {
                if (inspectorOn) {
                  toggleBool("inspectorEnabled", false);
                  return;
                }
                if (!models.length) return;
                const keep = models.some((m: any) => m.id === s.inspectorModelId);
                void Promise.resolve(saveSettings({ inspectorEnabled: true, inspectorModelId: keep ? s.inspectorModelId : models[0].id })).then(() => notifyStore());
              }}
            />
          </div>
          {models.length ? (
            <div className="field">
              <div className="field-label">{t("inspectorModel")}</div>
              <select
                className="select"
                data-inspector-select="1"
                aria-label={t("inspectorModel")}
                value={s.inspectorModelId || models[0]?.id || ""}
                onChange={(e) => {
                  const inspectorModelId = e.target.value;
                  void Promise.resolve(saveSettings({ inspectorModelId, inspectorEnabled: true })).then(() => notifyStore());
                }}
              >
                {models.map((m: any) => (
                  <option key={m.id} value={m.id}>{m.name}{m.channelName ? ` · ${m.channelName}` : ""}</option>
                ))}
              </select>
            </div>
          ) : (
            <div className="field-hint">{t("inspectorNeedModel")}</div>
          )}
          <div className="field-hint">{inspectorOn ? (currentInspectorModel ? `${t("inspectorOn")} · ${currentInspectorModel.name}` : t("inspectorOn")) : t("inspectorOff")}</div>
        </div>
        <BoolSettingRow settingKey="allowWorktreeParallelWrite" title={t("worktree")} desc={t("worktreeDesc")} checked={Boolean(s.allowWorktreeParallelWrite)} onToggle={(next) => toggleBool("allowWorktreeParallelWrite", next)} />
        <BoolSettingRow settingKey="allowHephaestusFullAccess" title={t("fullAccess")} desc={t("fullAccessDesc")} checked={Boolean(s.allowHephaestusFullAccess)} onToggle={(next) => toggleBool("allowHephaestusFullAccess", next)} />
        <BoolSettingRow settingKey="asyncBackgroundMode" title={t("asyncMode")} desc={t("asyncModeDesc")} checked={Boolean(s.asyncBackgroundMode)} onToggle={(next) => toggleBool("asyncBackgroundMode", next)} />
        <BoolSettingRow settingKey="codexKeepOfficePlugins" title={t("keepOffice")} desc={t("keepOfficeDesc")} checked={Boolean(s.codexKeepOfficePlugins)} onToggle={(next) => toggleBool("codexKeepOfficePlugins", next)} />
      </Section>

      <PricingCard />

      <Section title={t("secData")}>
        <NumberSettingRow
          settingKey="retentionDays"
          title={t("retention")}
          desc={t("retentionDesc")}
          min={0}
          max={3650}
          presets={[7, 30, 0]}
          fallback={30}
          formatLabel={(n) => (n === 0 ? t("forever") : n === 7 ? t("days7") : n === 30 ? t("days30") : `${n}`)}
        />
        <div className="setting-item">
          <div className="setting-meta">
            <div className="setting-title">{t("clearLogs")}</div>
            <div className="setting-desc">{t("confirmClearLogsMsg")}</div>
          </div>
          <button type="button" className="btn sm danger" data-clear-logs="1" onClick={openClearLogsConfirm}>
            <Icon name="trash" size={14} /> {t("clearLogs")}
          </button>
        </div>
      </Section>

      <Section title={t("secAppearance")}>
        <div className="setting-item" data-theme-row="1">
          <div className="setting-meta">
            <div className="setting-title">{t("theme")}</div>
            <div className="setting-desc">{isEn() ? "Light by default, switchable to dark." : "浅色为默认，可切换深色。"}</div>
          </div>
          <div className="seg" role="group" aria-label={t("theme")}>
            <button type="button" className={`seg-btn ${storeUi.theme !== "dark" ? "active" : ""}`} data-set-theme="light" data-theme="light" aria-pressed={storeUi.theme !== "dark"} onClick={() => { ui.theme = "light"; applyTheme(); notifyStore(); }}>{t("themeLight")}</button>
            <button type="button" className={`seg-btn ${storeUi.theme === "dark" ? "active" : ""}`} data-set-theme="dark" data-theme="dark" aria-pressed={storeUi.theme === "dark"} onClick={() => { ui.theme = "dark"; applyTheme(); notifyStore(); }}>{t("themeDark")}</button>
          </div>
        </div>
        <div className="setting-item" data-lang-row="1">
          <div className="setting-meta">
            <div className="setting-title">{t("language")}</div>
            <div className="setting-desc">{t("languageDesc")}</div>
          </div>
          <div className="seg" role="group" aria-label={t("language")}>
            <button type="button" className={`seg-btn ${!isEn() ? "active" : ""}`} data-set-lang="zh" onClick={() => void setLanguage("zh").then(() => notifyStore())}>中文</button>
            <button type="button" className={`seg-btn ${isEn() ? "active" : ""}`} data-set-lang="en" onClick={() => void setLanguage("en").then(() => notifyStore())}>English</button>
          </div>
        </div>
      </Section>

      <Section title={t("secDiagnostics")}>
        <div className="setting-item">
          <div className="setting-meta">
            <div className="setting-title">{t("diagExportTitle")}</div>
            <div className="setting-desc">{t("diagExportDesc")}</div>
            {ui.diagExportResult ? (
              <div className="diag-result" data-diag-result="1">
                {t("diagExportDone")} · <span className="mono">{ui.diagExportResult.fileName || "—"}</span> · {fmtBytes(ui.diagExportResult.sizeBytes)}
              </div>
            ) : (
              <div className="field-hint">{t("diagRevealHint")}</div>
            )}
            {ui.diagExportError ? <div className="field-hint" style={{ color: "var(--red)" }} data-diag-error="1">{ui.diagExportError}</div> : null}
          </div>
          <button type="button" className="btn sm primary" data-diag-export="1" disabled={Boolean(ui.diagExporting)} onClick={() => void runDiagExport()}>
            <Icon name="download" size={14} /> {ui.diagExporting ? t("diagExporting") : t("diagExportBtn")}
          </button>
        </div>
        <div className="setting-item">
          <div className="setting-meta">
            <div className="setting-title">{t("diagOpenTitle")}</div>
            <div className="setting-desc">{t("diagOpenDesc")}</div>
          </div>
          <button
            type="button"
            className="btn sm"
            data-diag-open-logs="1"
            onClick={() => {
              void api("/api/diagnostics/open-logs", { method: "POST", body: { subdir: "root" } })
                .then(() => showToast(t("diagOpenOk")))
                .catch((err) => showError("", err));
            }}
          >
            <Icon name="external" size={14} /> {t("diagOpenBtn")}
          </button>
        </div>
      </Section>

      <Section title={bilingual("网关与版本", "Gateway & version")}>
        <div className="info-row" data-gateway-row="1">
          <span className="info-key">{bilingual("MCP 网关地址", "MCP gateway URL")}</span>
          <span className="info-val" title={mcpUrl}>{mcpUrl}</span>
          <button type="button" className="btn xs" onClick={() => void copyText(mcpUrl, t("copied"))}><Icon name="copy" size={14} /> {t("copy")}</button>
        </div>
        <div className="info-row" data-datadir-row="1">
          <span className="info-key">{t("dataDir")}</span>
          <span className="info-val" title={dataDir}>{dataDir}</span>
          <button type="button" className="btn xs" onClick={() => void copyText(dataDir, t("copied"))}><Icon name="copy" size={14} /> {t("copy")}</button>
        </div>
        <div className="info-row" data-build-version-row="1">
          <span className="info-key">{t("buildVersion")}</span>
          <span className="info-val mono" title={buildDisplay}>{buildDisplay}</span>
        </div>
        {daemon.startedAt ? (
          <div className="info-row">
            <span className="info-key">{t("daemonStarted")}</span>
            <span className="info-val">{fmtClock(daemon.startedAt) || "—"}</span>
          </div>
        ) : null}
      </Section>
    </div>
  );
}

export function PageModals({ modal }: { modal: UiModal }) {
  void modal;
  return null;
}
