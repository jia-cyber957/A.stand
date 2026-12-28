import { esc, fmtCountdown } from "../core/formatting.js";
import { isEn, t } from "../core/translations.js";

const STATUS = {
  unknown: ["暂未读取到额度", "Quota unavailable"],
  unauthenticated: ["需要登录或配置凭据", "Sign in or configure credentials"],
  unsubscribed: ["未订阅", "No subscription"],
  not_subscribed: ["未订阅", "Not subscribed"],
  timeout: ["读取超时", "Refresh timed out"],
  error: ["读取失败", "Refresh failed"],
};

export function quotaStatusText(status, error) {
  // MiniMax keeps three different unauthenticated states apart: a dead token asks for a fresh
  // sign-in, while no session at all asks for the first sign-in. Neither guesses an expiry
  // date the provider never returned.
  if (error === "mmx_token_expired") return isEn() ? "MiniMax sign-in expired. Sign in to MiniMax again, then refresh quota." : "MiniMax 登录已过期，请重新登录 MiniMax 后再刷新额度。";
  if (error === "mmx_not_configured") return isEn() ? "Not signed in to MiniMax yet. Sign in to MiniMax first." : "尚未登录 MiniMax，请先登录 MiniMax。";
  if (error === "sqlite_busy") return isEn() ? "Kiro database is locked. Try again shortly." : "Kiro 数据库正被占用，稍后重试。";
  if (error === "sqlite_unavailable") return isEn() ? "This Node runtime cannot read Kiro's database." : "当前 Node 运行时无法读取 Kiro 数据库。";
  if (error === "unsupported_version") return isEn() ? "Requires agy 1.5.0 or newer." : "需要 agy 1.5.0 或更新版本。";
  return (STATUS[status] || STATUS.unknown)[isEn() ? 1 : 0];
}

/** Backend values are sometimes numeric strings; anything else is treated as absent. */
function toNum(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function number(value, fractionDigits = null) {
  if (!Number.isFinite(value)) return "";
  const digits = fractionDigits == null
    ? { maximumFractionDigits: 2 }
    : { minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits };
  return new Intl.NumberFormat(isEn() ? "en" : "zh", digits).format(value);
}

/** Currency symbols read as a prefix (`$2.50`); ISO codes / words read as a suffix (`12.30 CNY`). */
function amountText(amount, unit) {
  if (!Number.isFinite(amount)) return "";
  if (!unit) return number(amount);
  if (/^[^\w\s]/.test(unit)) return `${unit}${number(amount, 2)}`;
  return `${number(amount, 2)} ${unit}`;
}

function isRenderableWindow(window) {
  if (!window || typeof window !== "object") return false;
  return (
    toNum(window.remainingPercent) != null ||
    toNum(window.usedPercent) != null ||
    toNum(window.remaining) != null ||
    toNum(window.used) != null ||
    toNum(window.limit) != null
  );
}

function quotaWindow(window) {
  const label = String(window?.label || "");
  const remainingPercent = toNum(window?.remainingPercent);
  const usedPercent = toNum(window?.usedPercent);
  const used = toNum(window?.used);
  const limit = toNum(window?.limit);
  const remaining = toNum(window?.remaining);
  const unit = String(window?.unit || "").trim();
  const resetsAt = window?.resetsAt;
  const pct = remainingPercent != null
    ? Math.max(0, Math.min(100, remainingPercent))
    : usedPercent != null
    ? Math.max(0, Math.min(100, 100 - usedPercent))
    : null;
  const cls = pct !== null && pct <= 10 ? "danger" : pct !== null && pct <= 30 ? "warn" : "";
  // Non-percentage balance windows (Amp `$2.50 remaining`, DeepSeek `12.30 CNY`)
  // must still render when remainingPercent is null.
  const balance = remaining != null ? amountText(remaining, unit) : "";
  const usedLimit = used != null && limit != null ? `${number(used)} / ${number(limit)}${unit ? ` ${unit}` : ""}` : "";
  const count = balance ? `${balance} ${t("remaining")}` : usedLimit || (used != null ? amountText(used, unit) : "");
  const countdown = resetsAt ? fmtCountdown(new Date(resetsAt).getTime()) : "";
  // #42a — no standalone "剩余 XX%" chip: the progress bar (aria-valuenow kept) already
  // carries the percentage; balance/count + reset copy are the readable remainder.
  const details = [
    count,
    countdown ? `${t("resetsIn")} ${countdown}` : "",
  ].filter(Boolean);
  // Each detail is its own nowrap chip, so "5 小时窗口" / "重置 1h 33m" can never
  // break a single orphan character onto a second line.
  const valueHtml = details
    .map((part) => `<span class="quota-val-part">${esc(part)}</span>`)
    .join('<span class="quota-sep">·</span>');
  return `<div class="quota-win">
    <div class="quota-win-head"><span class="quota-win-label">${esc(label)}</span><span class="quota-val">${valueHtml}</span></div>
    ${pct !== null ? `<div class="progress ${cls}" role="progressbar" aria-label="${esc(label)}" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pct}%"></span></div>` : ""}
  </div>`;
}

export function renderSnapshotQuotaBars(snapshot, { showSource = true, refreshing = false } = {}) {
  const refreshHint = refreshing ? `<div class="field-hint" role="status">${esc(isEn() ? "Refreshing…" : "刷新中…")}</div>` : "";
  if (!snapshot) return refreshHint || `<div class="field-hint">${esc(quotaStatusText("unknown"))}</div>`;
  const plugin = snapshot.source === "plugin";
  const windows = Array.isArray(snapshot.windows) ? snapshot.windows.filter(isRenderableWindow) : [];
  const cached = windows.length && snapshot.stale && snapshot.lastRefreshError;
  const status = refreshing || cached || snapshot.status === "ok" ? "" : quotaStatusText(snapshot.status, snapshot.error);
  const cacheHint = cached && (snapshot.lastRefreshError === "timeout"
    ? (isEn() ? "Last refresh timed out. Showing cached quota." : "上次刷新超时，暂显示缓存")
    : (isEn() ? "Last refresh did not return quota. Showing cached quota." : "上次刷新未获取额度，暂显示缓存"));
  const bars = windows.map(quotaWindow).join("");
  const badges = showSource || snapshot.plan || snapshot.stale ? `<div class="quota-badges">
    ${showSource ? `<span class="tag ${plugin ? "amber" : "green"}">${esc(t(plugin ? "quotaPluginSource" : "quotaOfficialSource"))}</span>` : ""}
    ${snapshot.plan ? `<span class="tag">${esc(snapshot.plan)}</span>` : ""}
    ${snapshot.stale ? `<span class="tag amber">${esc(t("quotaStale"))}</span>` : ""}
  </div>` : "";
  return `${badges}${refreshHint}${bars ? `<div class="quota-grid">${bars}</div>` : ""}
    ${cacheHint ? `<div class="field-hint">${esc(cacheHint)}</div>` : ""}
    ${status ? `<div class="field-hint">${esc(status)}</div>` : ""}
    ${snapshot.backfillingResetTime ? `<div class="field-hint">${esc(t("quotaBackfill"))}</div>` : ""}`;
}
