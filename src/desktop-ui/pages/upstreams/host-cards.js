/**
 * 本机 AI 宿主一键适配 — 纯展示层。
 *
 * 数据来自 `GET /api/upstream-hosts`（`ui.upstreamHosts`，由 upstream-actions.js 懒加载），
 * 这里只做归一化与渲染：零网络请求、零内联事件、每个动态字符串都过 `esc()`。
 * 冲突（`status === "conflict"` 或最近一次写操作留下的 `ui.upstreamHostNotice`）永远只提示、
 * 不自动覆盖，并把用户引导到「Prompt 兜底」三标签页。
 */

import { clientIconSvg, iconSvg } from "../../core/icons.js";
import { esc } from "../../core/formatting.js";
import { isEn } from "../../core/translations.js";
import { ui } from "../../core/ui-state.js";

/** Local bilingual helper: upstream copy stays out of the shared translations table. */
const L = (zh, en) => (isEn() ? en : zh);

const STATUS = {
  configured: { cls: "green", zh: "已配置", en: "Configured" },
  needs_update: { cls: "amber", zh: "需更新", en: "Needs update" },
  conflict: { cls: "red", zh: "存在冲突", en: "Conflict" },
  not_configured: { cls: "plain", zh: "未配置", en: "Not configured" },
  not_installed: { cls: "plain", zh: "未安装", en: "Not installed" },
};

function statusOf(raw) {
  const status = String(raw?.status || "").trim().toLowerCase();
  if (STATUS[status]) return status;
  return raw?.installed === false ? "not_installed" : "not_configured";
}

/** Server payload -> the only shape this module renders. Unknown hosts are dropped. */
export function normalizeUpstreamHosts(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list
    .map((host) => {
      const id = String(host?.id || host?.hostId || host?.key || "");
      const status = statusOf(host);
      return {
        id,
        label: String(host?.label || host?.name || host?.title || id),
        iconKey: String(host?.iconKey || host?.icon || id || "generic"),
        status,
        installed: status !== "not_installed",
        summary: String(host?.summary || L("MCP · 规则 · Skills", "MCP · rules · Skills")),
        message: String(host?.message || host?.conflict || host?.detail || ""),
        // The daemon owns the slot attribution; keeping it lets the Prompt fallback reopen the
        // exact client instead of minting a new slot.
        clientId: String(host?.clientId || ""),
        warnings: Array.isArray(host?.warnings) ? host.warnings.map(String).filter(Boolean) : [],
      };
    })
    .filter((host) => host.id);
}

function statusPill(host) {
  const meta = STATUS[host.status] || STATUS.not_configured;
  return `<span class="tag ${meta.cls}">${esc(L(meta.zh, meta.en))}</span>`;
}

function hostButton(action, host, label, cls = "btn xs", extra = "") {
  const disabled = ui.upstreamHostBusy === host.id ? "disabled" : "";
  return `<button type="button" class="${cls}" data-action="${action}" data-host="${esc(host.id)}"${extra ? ` ${extra}` : ""} ${disabled}>${esc(label)}</button>`;
}

function hostActions(host) {
  const fallback = hostButton(
    "host-fallback-prompt",
    host,
    L("Prompt 兜底", "Prompt fallback"),
    "btn xs",
    host.clientId ? `data-client="${esc(host.clientId)}"` : ""
  );
  const remove = hostButton("remove-host", host, L("安全剥离", "Remove safely"), "btn xs danger");
  if (!host.installed) return fallback;
  if (host.status === "conflict") return `${fallback}${remove}`;
  if (host.status === "configured") {
    return `${hostButton("configure-host", host, L("一键更新", "Update"), "btn xs", 'data-transport="http"')}${remove}${fallback}`;
  }
  if (host.status === "needs_update") {
    return `${hostButton("configure-host", host, L("一键更新", "Update"), "btn xs primary", 'data-transport="http"')}${remove}${fallback}`;
  }
  return `${hostButton("configure-host", host, L("一键配置", "Configure"), "btn xs primary", 'data-transport="http"')}${fallback}`;
}

function conflictAlert(host) {
  const notice = ui.upstreamHostNotice?.hostId === host.id ? ui.upstreamHostNotice : null;
  if (host.status !== "conflict" && !notice) return "";
  const message = notice?.message
    || host.message
    || L("检测到配置冲突，已拒绝自动写入；请使用「Prompt 兜底」手动接入。", "Conflict detected, nothing was written. Use the Prompt fallback instead.");
  return `<div class="host-alert" role="alert">${esc(message)}</div>`;
}

function hostWarnings(host) {
  if (!host.warnings.length) return "";
  return `<span class="host-warn-row">${host.warnings
    .map((text) => `<span class="tag amber host-warn">${esc(text)}</span>`)
    .join("")}</span>`;
}

function hostRow(host) {
  return `<div class="host-row" data-host-row="${esc(host.id)}">
    <span class="client-avatar">${clientIconSvg(host.iconKey, 20)}</span>
    <span class="host-main">
      <span class="host-title-line">
        <span class="host-name">${esc(host.label)}</span>
        ${statusPill(host)}
      </span>
      <span class="host-sub">${esc(host.summary)}</span>
      ${hostWarnings(host)}
      ${conflictAlert(host)}
    </span>
    <span class="host-side">${hostActions(host)}</span>
  </div>`;
}

function hostsState() {
  if (ui.upstreamHostsError) {
    return `<div class="hosts-empty">
      <div class="hosts-empty-title">${esc(L("读取本机宿主失败", "Failed to read local hosts"))}</div>
      <div class="hosts-empty-desc">${esc(ui.upstreamHostsError)}</div>
      <button type="button" class="btn xs" data-action="refresh-hosts">${iconSvg("refresh")} ${esc(L("重试", "Retry"))}</button>
    </div>`;
  }
  if (ui.upstreamHosts === null) {
    return `<div class="hosts-empty">
      <div class="hosts-empty-desc">${esc(ui.upstreamHostsLoading
        ? L("正在探测本机 AI 宿主…", "Detecting local AI hosts…")
        : L("尚未探测本机 AI 宿主，点击右上角「重新探测」。", "Local AI hosts are not detected yet — use “Re-detect”."))}</div>
    </div>`;
  }
  const hosts = normalizeUpstreamHosts(ui.upstreamHosts);
  if (!hosts.length) {
    return `<div class="hosts-empty">
      <div class="hosts-empty-desc">${esc(L("没有探测到本机 AI 宿主；仍可用「Prompt 兜底」手动接入。", "No local AI host detected — the Prompt fallback still works."))}</div>
    </div>`;
  }
  const installed = hosts.filter((host) => host.installed);
  const missing = hosts.filter((host) => !host.installed);
  const list = installed.length ? `<div class="hosts-list">${installed.map(hostRow).join("")}</div>` : "";
  const collapsed = missing.length
    ? `<details class="hosts-missing">
      <summary class="disclosure">${esc(L("未安装的宿主", "Hosts not installed"))} (${missing.length})</summary>
      <div class="hosts-list">${missing.map(hostRow).join("")}</div>
    </details>`
    : "";
  return `${list}${collapsed}`;
}

/** Full card for the upstreams page (rendered below the registered upstream list). */
export function renderUpstreamHostsSection() {
  const busy = ui.upstreamHostsLoading;
  return `<section class="card hosts-card" aria-label="${esc(L("本机 AI 宿主一键适配", "One-click local AI host setup"))}">
    <div class="hosts-head">
      <div class="hosts-head-main">
        <div class="hosts-title">${esc(L("本机 AI 宿主一键适配", "One-click local AI host setup"))}</div>
        <div class="hosts-sub">${esc(L("只写入 a-stand 专属的 MCP 条目、规则块与 Skills；检测到冲突时拒绝覆盖。", "Only the a-stand MCP entry, rules block and Skills are written; conflicts are never overwritten."))}</div>
      </div>
      <button type="button" class="btn xs" data-action="refresh-hosts" ${busy ? "disabled" : ""}>${iconSvg("refresh")} ${esc(busy ? L("探测中…", "Detecting…") : L("重新探测", "Re-detect"))}</button>
    </div>
    ${hostsState()}
  </section>`;
}

/** Compact strip for the setup modal: one-click connect above the 3 fallback tabs. */
export function renderHostQuickBar() {
  const hosts = normalizeUpstreamHosts(ui.upstreamHosts).filter((host) => host.installed);
  if (!hosts.length) return "";
  const rows = hosts
    .map((host) => `<div class="host-quick-item">
      <span class="client-avatar">${clientIconSvg(host.iconKey, 16)}</span>
      <span class="host-quick-name">${esc(host.label)}</span>
      ${statusPill(host)}
      <span class="host-side">${hostActions(host)}</span>
    </div>${hostWarnings(host)}${conflictAlert(host)}`)
    .join("");
  const conflict = hosts.some((host) => host.status === "conflict" || ui.upstreamHostNotice?.hostId === host.id);
  const banner = conflict
    ? `<div class="host-alert" role="alert">${esc(L("检测到冲突：未自动写入任何内容，请使用下方三个兜底标签页手动接入。", "Conflict: nothing was written. Use the three fallback tabs below."))}</div>`
    : "";
  return `<div class="hosts-quick">
    <div class="hosts-quick-title">${esc(L("本机宿主一键直连", "One-click local host connect"))}</div>
    ${rows}
    ${banner}
  </div>`;
}
