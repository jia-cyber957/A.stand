import { iconSvg } from "./icons.js";
import { isEn, t } from "./translations.js";

export function maskPrivacyText(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.includes("@")) {
    const [u, d] = s.split("@");
    return `${u.slice(0, 2)}***@${d}`;
  }
  if (/^\d{7,}$/.test(s)) return `${s.slice(0, 3)}****${s.slice(-4)}`;
  if (s.length <= 4) return "••••";
  return `${s.slice(0, 2)}••••${s.slice(-2)}`;
}

/**
 * Magpie-style blur for truly sensitive text (account id, API key, base URL).
 * The real text stays in place and is only visually blurred; providers and
 * engine display names are never passed through here.
 */
export function privacyBlur(value, masked = false) {
  const text = String(value ?? "");
  if (!text) return "";
  return masked ? `<span class="privacy-blur">${esc(text)}</span>` : esc(text);
}

/* ==========================================================================
   Utilities
   ========================================================================== */
export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function num(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function fmtInt(value) {
  const n = num(value);
  if (n == null) return "—";
  return Math.round(n).toLocaleString("en-US");
}

export function fmtCompact(value) {
  const n = num(value);
  if (n == null) return "—";
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (Math.abs(n) >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return Math.round(n).toLocaleString("en-US");
}

export function fmtBytes(value) {
  const n = num(value);
  if (n == null || n < 0) return "—";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function fmtPct(value, digits = 1) {
  const n = num(value);
  if (n == null) return "—";
  return `${n.toFixed(digits)}%`;
}

export function cachePercent(value) {
  const rate = num(value);
  return rate == null ? null : Math.min(100, Math.max(0, rate));
}

export function fmtCachePct(value, digits) {
  return fmtPct(cachePercent(value), digits);
}

export function fmtDuration(ms) {
  const n = num(ms);
  if (n == null || n < 0) return "—";
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
  const totalSec = Math.round(n / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function fmtElapsedSec(sec) {
  const n = num(sec);
  if (n == null) return "—";
  return fmtDuration(n * 1000);
}

export function fmtClock(iso) {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toTimeString().slice(0, 8);
  } catch {
    return "";
  }
}

export function fmtRelative(iso) {
  if (!iso) return t("never");
  const ts = typeof iso === "number" ? iso : Date.parse(iso);
  if (!Number.isFinite(ts)) return t("never");
  const diff = Date.now() - ts;
  if (diff < 45_000) return t("justNow");
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return t("minutesAgo", mins);
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t("hoursAgo", hours);
  return t("daysAgo", Math.floor(hours / 24));
}

export function fmtCountdown(msUntil) {
  const n = num(msUntil);
  if (n == null) return "";
  const diff = n - Date.now();
  if (diff <= 0) return "";
  const mins = Math.ceil(diff / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h${mins % 60 ? ` ${mins % 60}m` : ""}`;
  return `${Math.floor(hours / 24)}d`;
}

export function maskToken(token) {
  const value = String(token || "");
  if (!value) return "—";
  if (value.length <= 8) return "••••••••";
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}

export function roleName(role) {
  return role === "hephaestus" ? t("roleHephaestus") : t("roleOracle");
}

export function statusTag(status) {
  if (status === "running") return { cls: "green", label: t("jobStatusRunning") };
  if (status === "failed") return { cls: "red", label: t("jobStatusFailed") };
  if (status === "interrupted") return { cls: "amber", label: t("jobStatusInterrupted") };
  return { cls: "blue", label: t("jobStatusCompleted") };
}

export function effortLabel(effort) {
  if (effort === "off") return t("effortOff");
  if (effort === "low") return t("effortLow");
  if (effort === "high") return t("effortHigh");
  return t("effortMedium");
}

export function overlayShell(inner, extraClass = "") {
  return `<div class="overlay ${extraClass}" data-action="overlay-bg">
    ${inner}
  </div>`;
}

export function modalHeader(title, sub, closeAction = "close-modal") {
  return `<div class="modal-head">
    <div class="modal-head-main">
      <div class="modal-title">${esc(title)}</div>
      ${sub ? `<div class="modal-sub">${esc(sub)}</div>` : ""}
    </div>
    <button class="icon-btn sm plain" data-action="${closeAction}" aria-label="${esc(t("close"))}">${iconSvg("close")}</button>
  </div>`;
}

export function bilingual(zh, en) { return isEn() ? en : zh; }
