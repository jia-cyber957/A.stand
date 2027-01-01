import { iconSvg } from "../../core/icons.js";
import { esc, fmtBytes, fmtClock, num } from "../../core/formatting.js";
import { apiModels } from "../../core/model-catalog.js";
import { renderPricingCard } from "./pricing-card.js";
import { isEn, t } from "../../core/translations.js";
import { state, ui } from "../../core/ui-state.js";
import { DEFAULT_GATEWAY_HOST, DEFAULT_GATEWAY_PORT } from "../../core/default-endpoint.js";
import { ensureSystemPaths } from "../../core/ui-runtime.js";

function numberSetting(key, { title, desc, min, max, presets, unit, zero, labels, hw }) {
  const value = num(state?.settings?.[key]);
  const rec = hw?.recommended;
  const hwTitle = rec
    ? `<span class="tag plain setting-hw-rec" title="${esc(`${hw.cpus} ${isEn() ? "cores" : "核"} · ${hw.totalMemGb} GB`)}">${esc(t("hwRecommendation", rec))}</span><button type="button" class="btn xs setting-hw-btn" data-action="redetect-concurrency">${esc(t("hwRedetect"))}</button>`
    : "";
  const hwWarn = rec && value > rec
    ? `<div class="setting-warn-hint">${esc(t("hwOverHint", value, rec))}</div>`
    : "";
  const label = (n) => {
    if (n === 0 && zero) return t(zero);
    if (labels && labels[n]) return t(labels[n]);
    return `${n}${unit ? t(unit) : ""}`;
  };
  return `<div class="setting-item">
    <div class="setting-meta">
      <div class="setting-title-row">
        <div class="setting-title">${esc(t(title))}</div>
        ${hwTitle}
      </div>
      <div class="setting-desc">${esc(t(desc))}</div>
      ${hwWarn}
    </div>
    <div class="setting-number-controls">
      <div class="seg">
        ${presets
          .map(
            (n) =>
              `<button class="seg-btn ${value === n ? "active" : ""}" data-action="set-number" data-key="${esc(key)}" data-value="${n}" aria-pressed="${value === n}">${esc(label(n))}</button>`
          )
          .join("")}
      </div>
      <input class="setting-number" type="number" inputmode="numeric" min="${min}" max="${max}" step="1" value="${value == null ? "" : value}" data-number-key="${esc(key)}" aria-label="${esc(`${t(title)} · ${t("customNumber")}`)}" />
    </div>
  </div>`;
}

function boolSetting(key, title, desc) {
  const on = Boolean(state?.settings?.[key]);
  return `<div class="setting-item">
    <div class="setting-meta">
      <div class="setting-title">${esc(t(title))}</div>
      <div class="setting-desc">${esc(t(desc))}</div>
    </div>
    <button class="switch sm ${on ? "on" : ""}" data-action="toggle-bool" data-key="${esc(key)}" role="switch" aria-checked="${on}" aria-label="${esc(t(title))}"></button>
  </div>`;
}

function renderInspectorSetting() {
  const s = state?.settings || {};
  const models = apiModels();
  const enabled = Boolean(s.inspectorEnabled && s.inspectorModelId);
  const current = models.find((m) => m.id === s.inspectorModelId);
  return `<div class="setting-item column">
    <div class="row" style="width:100%">
      <div class="setting-meta">
        <div class="setting-title">${esc(t("inspector"))}</div>
        <div class="setting-desc">${esc(t("inspectorDesc"))}</div>
      </div>
      <button class="switch sm ${enabled ? "on" : ""}" data-action="toggle-inspector" role="switch" aria-checked="${enabled}" aria-label="${esc(t("inspector"))}" ${!models.length && !enabled ? "disabled" : ""}></button>
    </div>
    ${models.length
      ? `<div class="field">
          <div class="field-label">${esc(t("inspectorModel"))}</div>
          <select class="select" data-inspector-model="1">
            ${models
              .map((m) => `<option value="${esc(m.id)}" ${m.id === s.inspectorModelId ? "selected" : ""}>${esc(`${m.name}${m.channelName ? ` · ${m.channelName}` : ""}`)}</option>`)
              .join("")}
          </select>
        </div>`
      : `<div class="field-hint">${esc(t("inspectorNeedModel"))}</div>`}
    <div class="field-hint">${esc(enabled ? (current ? `${t("inspectorOn")} · ${current.name}` : t("inspectorOn")) : t("inspectorOff"))}</div>
  </div>`;
}

export function renderSettingsPage() {
  const s = state?.settings || {};
  const hw = state?.hardwareConcurrency || null;
  const daemon = state?.daemon || {};
  const host = daemon.host || DEFAULT_GATEWAY_HOST;
  const port = daemon.port || DEFAULT_GATEWAY_PORT;
  const mcpUrl = daemon.mcpUrl || `http://${host}:${port}/mcp`;
  // #55A — /api/state may no longer carry dataDir; fetch /api/system/paths on
  // demand (cached in ui.systemPaths) and keep the honest "—" placeholder meanwhile.
  ensureSystemPaths();
  const dataDir = state?.dataDir || daemon.dataDir || ui.systemPaths?.dataDir || "—";
  // 构建标识：双机各自重打便携包后必须能一眼分辨跑的是哪一次构建。
  const buildDisplay = state?.buildInfo?.display
    || (typeof __ASTAND_BUILD_DISPLAY__ !== "undefined" ? __ASTAND_BUILD_DISPLAY__ : "")
    || state?.version
    || "2.1.0";

  return `<div class="content-inner">
    <div>
      <div class="section-head"><span class="section-title">${esc(t("secDispatch"))}</span></div>
      <div class="settings-group" style="margin-top:9px">
        ${numberSetting("maxConcurrency", {
          title: "maxConcurrency",
          desc: "maxConcurrencyDesc",
          min: 1,
          max: 16,
          presets: [1, 2, 3, 4, 6, 8],
          hw,
        })}
        ${numberSetting("silentCheckinMin", {
          title: "silentCheckin",
          desc: "silentCheckinDesc",
          min: 1,
          max: 30,
          presets: [1, 3, 5, 10],
          unit: "minuteUnit",
        })}
        ${numberSetting("longRunCheckinMin", {
          title: "longRunCheckin",
          desc: "longRunCheckinDesc",
          min: 0,
          max: 120,
          presets: [0, 15, 30, 60],
          unit: "minuteUnit",
          zero: "unlimited",
        })}
        ${boolSetting("autoFallbackOnLimit", "autoFallback", "autoFallbackDesc")}
        ${boolSetting("memoryProtectionEnabled", "memoryProtection", "memoryProtectionDesc")}
      </div>
    </div>

    <div>
      <div class="section-head"><span class="section-title">${esc(t("secAutomation"))}</span></div>
      <div class="settings-group" style="margin-top:9px">
        ${renderInspectorSetting()}
        ${boolSetting("allowWorktreeParallelWrite", "worktree", "worktreeDesc")}
        ${boolSetting("allowHephaestusFullAccess", "fullAccess", "fullAccessDesc")}
        ${boolSetting("asyncBackgroundMode", "asyncMode", "asyncModeDesc")}
        ${boolSetting("codexKeepOfficePlugins", "keepOffice", "keepOfficeDesc")}
      </div>
    </div>

    ${renderPricingCard()}

    <div>
      <div class="section-head"><span class="section-title">${esc(t("secData"))}</span></div>
      <div class="settings-group" style="margin-top:9px">
        ${numberSetting("retentionDays", {
          title: "retention",
          desc: "retentionDesc",
          min: 0,
          max: 3650,
          presets: [7, 30, 0],
          labels: { 7: "days7", 30: "days30" },
          zero: "forever",
        })}
        <div class="setting-item">
          <div class="setting-meta">
            <div class="setting-title">${esc(t("clearLogs"))}</div>
            <div class="setting-desc">${esc(t("confirmClearLogsMsg"))}</div>
          </div>
          <button class="btn sm danger" data-action="clear-logs">${iconSvg("trash")} ${esc(t("clearLogs"))}</button>
        </div>
      </div>
    </div>

    <div>
      <div class="section-head"><span class="section-title">${esc(t("secAppearance"))}</span></div>
      <div class="settings-group" style="margin-top:9px">
        <div class="setting-item">
          <div class="setting-meta">
            <div class="setting-title">${esc(t("language"))}</div>
            <div class="setting-desc">${esc(t("languageDesc"))}</div>
          </div>
          <div class="seg">
            <button class="seg-btn ${!isEn() ? "active" : ""}" data-action="set-lang" data-lang="zh">中文</button>
            <button class="seg-btn ${isEn() ? "active" : ""}" data-action="set-lang" data-lang="en">English</button>
          </div>
        </div>
        <div class="setting-item">
          <div class="setting-meta">
            <div class="setting-title">${esc(t("theme"))}</div>
            <div class="setting-desc">${esc(isEn() ? "Light by default, switchable to dark." : "浅色为默认，可切换深色。")}</div>
          </div>
          <div class="seg">
            <button class="seg-btn ${ui.theme !== "dark" ? "active" : ""}" data-action="set-theme" data-theme="light">${esc(t("themeLight"))}</button>
            <button class="seg-btn ${ui.theme === "dark" ? "active" : ""}" data-action="set-theme" data-theme="dark">${esc(t("themeDark"))}</button>
          </div>
        </div>
      </div>
    </div>

    <div>
      <div class="section-head"><span class="section-title">${esc(t("secDiagnostics"))}</span></div>
      <div class="settings-group" style="margin-top:9px">
        <div class="setting-item">
          <div class="setting-meta">
            <div class="setting-title">${esc(t("diagExportTitle"))}</div>
            <div class="setting-desc">${esc(t("diagExportDesc"))}</div>
            ${ui.diagExportResult
              ? `<div class="diag-result">${esc(t("diagExportDone"))} · <span class="mono">${esc(ui.diagExportResult.fileName || "—")}</span> · ${esc(fmtBytes(ui.diagExportResult.sizeBytes))}</div>`
              : `<div class="field-hint">${esc(t("diagRevealHint"))}</div>`}
            ${ui.diagExportError ? `<div class="field-hint" style="color:var(--red)">${esc(ui.diagExportError)}</div>` : ""}
          </div>
          <button class="btn sm primary" data-action="diag-export" ${ui.diagExporting ? "disabled" : ""}>
            ${iconSvg("download")} ${esc(ui.diagExporting ? t("diagExporting") : t("diagExportBtn"))}
          </button>
        </div>
        <div class="setting-item">
          <div class="setting-meta">
            <div class="setting-title">${esc(t("diagOpenTitle"))}</div>
            <div class="setting-desc">${esc(t("diagOpenDesc"))}</div>
          </div>
          <button class="btn sm" data-action="diag-open-logs">${iconSvg("external")} ${esc(t("diagOpenBtn"))}</button>
        </div>
      </div>
    </div>

    <div>
      <div class="section-head"><span class="section-title">${esc(t("secGateway"))}</span></div>
      <div class="settings-group" style="margin-top:9px">
        <div class="info-row">
          <span class="info-key">${esc(t("gatewayAddress"))}</span>
          <span class="info-val" title="${esc(mcpUrl)}">${esc(mcpUrl)}</span>
          <button class="btn xs" data-action="copy-gateway">${iconSvg("copy")} ${esc(t("copy"))}</button>
        </div>
        <div class="info-row">
          <span class="info-key">${esc(t("dataDir"))}</span>
          <span class="info-val" title="${esc(dataDir)}">${esc(dataDir)}</span>
          <button class="btn xs" data-action="copy-datadir">${iconSvg("copy")} ${esc(t("copy"))}</button>
        </div>
        <div class="info-row">
          <span class="info-key">${esc(t("buildVersion"))}</span>
          <span class="info-val mono" title="${esc(buildDisplay)}">${esc(buildDisplay)}</span>
        </div>
        <div class="info-row">
          <span class="info-key">${esc(t("daemonStarted"))}</span>
          <span class="info-val">${esc(fmtClock(daemon.startedAt) || "—")}</span>
        </div>
      </div>
    </div>
  </div>`;
}
