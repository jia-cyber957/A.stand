import { esc, fmtCountdown, fmtPct } from "./formatting.js";
import { isEn } from "./translations.js";
import { state, ui } from "./ui-state.js";

// Four quota shapes across provider accounts, role rows and sidebar/tray marks.
// Only real percentage windows get SVG arcs. A balance has no denominator.
export const QUOTA_MODES = new Set(["dual_ring", "single_ring", "value_only", "none"]);

const L = (zh, en) => (isEn() ? en : zh);

function toNum(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function number(value, digits = 2) {
  if (!Number.isFinite(value)) return "";
  return new Intl.NumberFormat(isEn() ? "en" : "zh", {
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  }).format(value);
}

/** Currency symbols read as a prefix (`$2.50`); ISO codes / words read as a suffix (`12.30 CNY`). */
export function quotaAmountText(amount, unit) {
  if (!Number.isFinite(amount)) return "";
  const code = String(unit || "").trim();
  if (!code) return number(amount);
  if (/^[^\w\s]/.test(code)) return `${code}${number(amount)}`;
  return `${number(amount)} ${code}`;
}

function windowsOf(snapshot) {
  const list = Array.isArray(snapshot?.windows) ? snapshot.windows : [];
  return list.filter((win) => win && typeof win === "object" && (
    toNum(win.remainingPercent) != null || toNum(win.usedPercent) != null ||
    toNum(win.remaining) != null || toNum(win.used) != null || toNum(win.limit) != null
  ));
}

/** Real remaining percentage of a window, or null when the daemon did not report one. */
export function windowPercent(win) {
  const remainingPercent = toNum(win?.remainingPercent);
  if (remainingPercent != null) return Math.max(0, Math.min(100, remainingPercent));
  const usedPercent = toNum(win?.usedPercent);
  if (usedPercent != null) return Math.max(0, Math.min(100, 100 - usedPercent));
  const remaining = toNum(win?.remaining);
  const limit = toNum(win?.limit);
  // A ring needs both the remaining amount and a real total; a lone balance must not become a ring.
  if (remaining != null && limit != null && limit > 0) return Math.max(0, Math.min(100, (remaining / limit) * 100));
  return null;
}

function windowMinutes(win) {
  const explicit = toNum(win?.windowDurationMins);
  if (explicit != null && explicit > 0) return explicit;
  const raw = String(win?.label || "").trim().toLowerCase();
  if (/^(?:5\s*h|5\s*小时|session|short|primary)/.test(raw)) return 300;
  if (/^(?:1\s*d|24\s*h|daily|每日)/.test(raw)) return 1440;
  if (/^(?:7\s*d|168\s*h|weekly|每周|week)/.test(raw)) return 10080;
  if (/^(?:30\s*d|monthly|每月|month)/.test(raw)) return 43200;
  const resetMs = win?.resetsAt ? Date.parse(win.resetsAt) : NaN;
  if (Number.isFinite(resetMs) && resetMs > Date.now()) {
    return Math.max(1, Math.round((resetMs - Date.now()) / 60_000));
  }
  return 0;
}

// The longer window is the lower arc.
function percentWindows(snapshot) {
  return windowsOf(snapshot)
    .map((win) => ({ win, pct: windowPercent(win) }))
    .filter((entry) => entry.pct !== null)
    .sort((a, b) => windowMinutes(b.win) - windowMinutes(a.win));
}

function balanceWindows(snapshot) {
  return windowsOf(snapshot).filter((win) => toNum(win.remaining) != null || toNum(win.used) != null);
}

// Older snapshots without displayMode derive it from the windows.
export function resolveDisplayMode(snapshot) {
  const declared = String(snapshot?.displayMode || "").trim().toLowerCase();
  if (QUOTA_MODES.has(declared)) return declared;
  const pct = percentWindows(snapshot);
  if (pct.length >= 2) return "dual_ring";
  if (pct.length === 1) return "single_ring";
  if (balanceWindows(snapshot).length) return "value_only";
  return "none";
}

function tone(pct) {
  if (pct === null) return "";
  return pct <= 10 ? "danger" : pct <= 30 ? "warn" : "";
}

function ringTrack(size, stroke) {
  const r = (size - stroke) / 2;
  const center = size / 2;
  return `<circle class="qw-track" cx="${center}" cy="${center}" r="${r}" fill="none" stroke-width="${stroke}" />`;
}

function arcPath(cx, cy, r, startDeg, endDeg, sweep) {
  const rad = (deg) => (deg * Math.PI) / 180;
  const x1 = cx + r * Math.cos(rad(startDeg));
  const y1 = cy + r * Math.sin(rad(startDeg));
  const x2 = cx + r * Math.cos(rad(endDeg));
  const y2 = cy + r * Math.sin(rad(endDeg));
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r.toFixed(2)} ${r.toFixed(2)} 0 0 ${sweep} ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}

function splitArcTrackAndFill(size, stroke, pct, cls, { startDeg, endDeg, sweep }) {
  const r = (size - stroke) / 2;
  const c = size / 2;
  const d = arcPath(c, c, r, startDeg, endDeg, sweep);
  const clamped = Math.max(0, Math.min(100, pct));
  const fill = clamped > 0.2
    ? `<path class="qw-arc ${cls}" d="${d}" fill="none" stroke-width="${stroke}" stroke-linecap="round" pathLength="100" stroke-dasharray="${clamped.toFixed(2)} 100" />`
    : "";
  return `<path class="qw-track" d="${d}" fill="none" stroke-width="${stroke}" stroke-linecap="round" />${fill}`;
}

function ringArc(size, stroke, pct, cls) {
  const clamped = Math.max(0, Math.min(100, pct));
  if (clamped <= 0.2) return "";
  const r = (size - stroke) / 2;
  const circumference = 2 * Math.PI * r;
  const dash = circumference * clamped / 100;
  const center = size / 2;
  return `<circle class="qw-arc ${cls}" cx="${center}" cy="${center}" r="${r}" fill="none" stroke-width="${stroke}"
      stroke-linecap="round" stroke-dasharray="${dash.toFixed(2)} ${circumference.toFixed(2)}"
      transform="rotate(-90 ${center} ${center})" />`;
}

function ringsSvg(mode, snapshot, size) {
  // Keep the two backend headline meters (e.g. rolling + weekly, not weekly +
  // monthly). Sort only those two for the long/short arc geometry. Hover lists all.
  const pair = windowsOf(snapshot).filter(win => windowPercent(win) !== null).slice(0, 2);
  const pct = percentWindows({ windows: pair });
  const outer = pct[0];
  const inner = pct[1];
  const stroke = size >= 40 ? 4 : 3;
  if (mode === "dual_ring" && inner) {
    // Top = shorter window (5h), bottom = longer (weekly). Both deplete right to left.
    return `<svg class="qw-rings" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" aria-hidden="true">
      ${splitArcTrackAndFill(size, stroke, inner.pct, tone(inner.pct), { startDeg: -156, endDeg: -24, sweep: 1 })}
      ${splitArcTrackAndFill(size, stroke, outer.pct, tone(outer.pct), { startDeg: 156, endDeg: 24, sweep: 0 })}
    </svg>`;
  }
  if (!outer) return "";
  const single = outer.pct;
  return `<svg class="qw-rings" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" aria-hidden="true">
    ${ringTrack(size, stroke)}${ringArc(size, stroke, single, single <= 15 ? "danger" : tone(single))}
  </svg>`;
}

/** Optional expiry copy (`expiresAt` / `expiryBatches`) — consumed when the daemon sends it, never fabricated. */
export function quotaExpiryText(snapshot) {
  const parts = [];
  const stamp = (value) => {
    const text = String(value || "").trim();
    if (!text) return "";
    const ts = Date.parse(text) || Number(text);
    if (!Number.isFinite(ts) || ts <= 0) return text;
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const at = stamp(snapshot?.expiresAt);
  if (at) parts.push(at);
  const batches = Array.isArray(snapshot?.expiryBatches) ? snapshot.expiryBatches : [];
  for (const batch of batches.slice(0, 3)) {
    if (!batch || typeof batch !== "object") continue;
    const when = stamp(batch.expiresAt || batch.expiryDate || batch.date || batch.expiry);
    const amount = typeof batch.valueText === "string" && batch.valueText.trim()
      ? batch.valueText.trim()
      : (toNum(batch.amount) != null ? quotaAmountText(toNum(batch.amount), batch.unit) : "");
    const text = [amount, when].filter(Boolean).join(" · ");
    if (text) parts.push(text);
  }
  return parts.join(" · ");
}

function compactNumber(n) {
  if (!Number.isFinite(n)) return "";
  const abs = Math.abs(n);
  const trim = (s) => s.replace(/\.0$/, "");
  if (abs >= 1_000_000) return `${trim((n / 1_000_000).toFixed(1))}M`;
  if (abs >= 1_000) return `${trim((n / 1_000).toFixed(1))}k`;
  if (abs >= 100) return `${Math.round(n)}`;
  return trim(n.toFixed(1));
}

const CURRENCY_SYMBOL = { CNY: "¥", USD: "$", EUR: "€", JPY: "¥", GBP: "£" };

// Queue marks stay within eight characters. Expiry details belong in the portal.
export function compactQuotaInlineText(snapshot) {
  const win = balanceWindows(snapshot)[0];
  const numeric = win ? (toNum(win.remaining) ?? toNum(win.used)) : null;
  const declared = balanceValue(snapshot);
  let value = numeric;
  let prefix = "";
  let suffix = "";
  if (value == null && declared) {
    const m = declared.match(/^([^\d\-+]*?)\s*([\d,]+(?:\.\d+)?)\s*(.*)$/);
    if (m) {
      prefix = m[1].trim();
      value = Number(m[2].replace(/,/g, ""));
      suffix = m[3].trim();
    }
  }
  if (value == null) {
    const pct = percentWindows(snapshot)[0]?.pct;
    return pct != null ? `${Math.round(pct)}%`.slice(0, 8) : "";
  }
  const unit = String(win?.unit || suffix || "").trim();
  if (declared.length <= 8 && /^[€¥£$][\d,.]+$/.test(declared)) return declared;
  const code = (CURRENCY_SYMBOL[unit.toUpperCase()] || (/^[^\w\s]/.test(prefix) ? prefix : "") || "");
  if (/^credits?$/i.test(unit) || /credits?|积分/i.test(`${prefix} ${suffix} ${unit}`)) {
    return compactNumber(value).slice(0, 8);
  }
  if (code) return `${code}${compactNumber(value)}`.slice(0, 8);
  if (unit && !/^\d/.test(unit)) return `${compactNumber(value)}${unit}`.slice(0, 8);
  return compactNumber(value).slice(0, 8);
}

function balanceValue(snapshot) {
  // The daemon already renders the canonical compact balance (`$42.80` / `¥42.8` / `12 积分`)
  // through formatQuotaWindowValue; re-deriving it here used to print `42.8 USD` instead.
  const declared = typeof snapshot?.valueText === "string" ? snapshot.valueText.trim() : "";
  if (declared) return declared;
  const win = balanceWindows(snapshot)[0];
  if (!win) return "";
  const remaining = toNum(win.remaining);
  const used = toNum(win.used);
  if (remaining != null) return quotaAmountText(remaining, win.unit);
  return quotaAmountText(used, win.unit);
}

function friendlyWindowLabel(win) {
  const raw = String(win?.label || "").trim();
  const mins = windowMinutes(win);
  if (mins === 300 || /^5\s*h$/i.test(raw)) return L("5 小时", "5h");
  if (mins === 10080 || /^(7\s*d|168\s*h|weekly)$/i.test(raw)) return L("每周", "Weekly");
  if (/^balance$/i.test(raw)) return L("可用余额", "Balance");
  if (/^plan credits$/i.test(raw)) return L("套餐积分", "Plan credits");
  if (/^add-on credits$/i.test(raw)) return L("加量包积分", "Add-on credits");
  if (/^team credits$/i.test(raw)) return L("团队积分", "Team credits");
  if (/^total credits$/i.test(raw)) return L("总积分", "Total credits");
  if (/^base credits$/i.test(raw)) return L("基础积分", "Base credits");
  if (/^extra credits$/i.test(raw)) return L("额外积分", "Extra credits");
  return raw || L("当前周期", "Window");
}

function formatAmountDisplay(amount, unit) {
  const code = String(unit || "").trim();
  if (/^credits?$/i.test(code)) return `${number(amount, 2)} ${L("积分", "credits")}`;
  return quotaAmountText(amount, unit);
}

function tooltipRow(win, pct, prefix = "") {
  const baseName = friendlyWindowLabel(win);
  const name = prefix ? `${prefix} · ${baseName}` : baseName;
  const remaining = toNum(win?.remaining);
  const limit = toNum(win?.limit);
  const used = toNum(win?.used);
  const amount = pct !== null && /^(?:%|percent)$/i.test(win?.unit || "") ? ""
    : remaining != null && limit != null && limit > 0
    ? `${number(remaining, 2)} / ${number(limit, 2)}${/^credits?$/i.test(String(win?.unit || "")) ? ` ${L("积分", "credits")}` : win?.unit ? ` ${win.unit}` : ""}`
    : remaining != null ? formatAmountDisplay(remaining, win.unit)
    : used != null && limit != null ? `${number(used, 2)} / ${number(limit, 2)}`
    : "";
  const metric = pct !== null
    ? `${L("剩余", "Left")} ${fmtPct(pct, 0)}${amount ? ` (${amount})` : ""}`
    : amount;
  const reset = win?.resetsAt ? fmtCountdown(new Date(win.resetsAt).getTime()) : "";
  const resetText = reset ? L(`（${reset} 重置）`, ` (resets ${reset})`) : "";
  const cls = pct === null ? "" : tone(pct);
  return `<span class="qw-tip-row"><span class="qw-tip-name">${esc(name)}</span><span class="qw-tip-sep">·</span><span class="qw-tip-val ${cls}">${esc(metric)}</span>${resetText ? `<span class="qw-tip-reset">${esc(resetText)}</span>` : ""}</span>`;
}

function regionPrefix(item, multi) {
  const region = String(item?.region || "").trim().toLowerCase();
  if (item?.engineId === "minimax") return region === "en" ? "Global" : "CN";
  if (!multi || !region || region === "default") return "";
  if (region === "cn") return L("国内", "CN");
  if (region === "en" || region === "global") return L("国际", "Global");
  return region.toUpperCase();
}

function cardItemRows(item, multi) {
  const prefix = regionPrefix(item, multi);
  const itemMode = resolveDisplayMode(item);
  const rows = [];
  const expiry = quotaExpiryText(item);
  const expiryShort = expiry.match(/\d{4}-\d{2}-\d{2}/)?.[0] || "";
  const expiryTail = expiryShort ? `<span class="qw-tip-reset">${esc(L(`（${expiryShort} 到期）`, ` (exp ${expiryShort})`))}</span>` : "";
  if (itemMode === "dual_ring" || itemMode === "single_ring") {
    const pctList = percentWindows(item);
    const ordered = [...pctList].reverse();
    for (const { win, pct } of ordered) rows.push(tooltipRow(win, pct, prefix));
    // Also surface zero-limit sibling windows (e.g. Qoder Plan 0/0 alongside Add-on 0/400).
    for (const win of windowsOf(item)) {
      if (windowPercent(win) !== null) continue;
      if (toNum(win.remaining) != null || (toNum(win.limit) === 0 && toNum(win.used) != null)) rows.push(tooltipRow(win, null, prefix));
    }
    if (expiryShort) {
      const label = prefix ? `${prefix} · ${L("到期", "Expiry")}` : L("到期", "Expiry");
      rows.push(`<span class="qw-tip-row"><span class="qw-tip-name">${esc(label)}</span><span class="qw-tip-sep">·</span><span class="qw-tip-reset">${esc(expiryShort)}</span></span>`);
    }
  } else if (itemMode === "value_only") {
    const wins = balanceWindows(item);
    if (wins.length) {
      for (const [idx, win] of wins.entries()) {
        const rem = toNum(win.remaining);
        const used = toNum(win.used);
        const lim = toNum(win.limit);
        const metric = lim === 0 && used != null
          ? `${item.plan ? `${item.plan} · ` : ""}${number(used, 2)} / ${number(lim, 2)}`
          : rem != null && idx === 0 && /^[€¥£$]/.test(item.valueText || "") ? balanceValue(item)
          : rem != null ? formatAmountDisplay(rem, win.unit)
          : balanceValue(item);
        const name = prefix || friendlyWindowLabel(win);
        rows.push(`<span class="qw-tip-row"><span class="qw-tip-name">${esc(name)}</span><span class="qw-tip-sep">·</span><span class="qw-tip-val">${esc(metric || "—")}</span>${idx === 0 ? expiryTail : ""}</span>`);
      }
    } else if (balanceValue(item)) {
      rows.push(`<span class="qw-tip-row"><span class="qw-tip-name">${esc(prefix || L("积分", "Credits"))}</span><span class="qw-tip-sep">·</span><span class="qw-tip-val">${esc(balanceValue(item))}</span>${expiryTail}</span>`);
    }
  } else if (item?.engineId === "minimax") {
    rows.push(`<span class="qw-tip-row"><span class="qw-tip-name">${esc(prefix)}</span><span class="qw-tip-sep">·</span><span class="qw-tip-reset">${esc(L("暂无额度", "No quota"))}</span></span>`);
  }
  return rows;
}

// Status notes for the global tooltip portal.
function evidenceRows(item) {
  const notes = [];
  const stale = item?.stale;
  const status = item?.lastRefreshError || item?.status;
  if (stale) notes.push(L("上次读数", "Last reading"));
  if (item?.estimated) notes.push(L("本地估算", "Local estimate"));
  if (status === "timeout") notes.push(L("查询超时", "Timed out"));
  else if (status === "error") notes.push(L("刷新失败", "Refresh failed"));
  else if (status === "unauthenticated") notes.push(L("未验证登录", "Login unverified"));
  else if (status === "not_subscribed" || status === "unsubscribed") notes.push(L("未订阅", "No plan"));
  else if (status === "unsupported" && !item?.hint) notes.push(L("暂不支持自动读取", "No automatic reader"));
  else if (status === "unknown" && item?.evidence) notes.push(L("暂无可用读数", "Reading unavailable"));

  if (!notes.length && item?.hint && !item?.refreshing && !item?.windows?.length) notes.push(L(item.hint,item.hintEn || item.hint));

  return (notes.length ? [notes.join(" · ")] : []).map(note => '<span class="qw-tip-row"><span class="qw-tip-reset">' + esc(note) + '</span></span>').join("");
}

export function quotaTipPayloadHtml(mode, snapshot, opts = {}) {
  const { cardMode = false, items = null, tipHeader = "", tipNote = "" } = opts;
  if (!cardMode && mode !== "value_only") {
    if (mode !== "dual_ring" && mode !== "single_ring") return evidenceRows(snapshot);
    const pctList = percentWindows(snapshot);
    if (!pctList.length) return "";
    const ordered = [...pctList].reverse();
    const amounts = balanceWindows(snapshot).filter(win => windowPercent(win) === null && toNum(win.remaining) != null);
    const expiry = quotaExpiryText(snapshot);
    const expiryRow = expiry
      ? `<span class="qw-tip-row"><span class="qw-tip-name">${esc(L("到期", "Expiry"))}</span><span class="qw-tip-sep">·</span><span class="qw-tip-val">${esc(expiry.replace(/^到期\s*/, ""))}</span></span>`
      : "";
    const header = tipHeader ? `<span class="qw-tip-head">${esc(tipHeader)}</span>` : "";
    return `${header}${ordered.map(({ win, pct }) => tooltipRow(win, pct)).join("")}${amounts.map(win => tooltipRow(win, null)).join("")}${expiryRow}${evidenceRows(snapshot)}`;
  }
  const list = Array.isArray(items) && items.length ? items : snapshot ? [snapshot] : [];
  const multi = list.length > 1;
  const rows = [];
  if (tipHeader) rows.push(`<span class="qw-tip-head">${esc(tipHeader)}</span>`);
  for (const item of list) rows.push(...cardItemRows(item, multi));
  if (tipNote && !rows.some((row) => row.includes("qw-tip-row"))) {
    rows.push(`<span class="qw-tip-row"><span class="qw-tip-reset">${esc(tipNote)}</span></span>`);
  }
  for (const item of list) rows.push(evidenceRows(item));
  return rows.join("");
}

export function quotaInitial(label) {
  const text = String(label || "").trim();
  if (!text) return "?";
  const first = [...text][0];
  return /[\p{L}\p{N}]/u.test(first) ? first.toUpperCase() : first;
}

// Prefer a supplied role label. Otherwise use the CLI profile order.
const ROLE_LABEL_RE = /^(主|主账号|main|primary)(?:\s*account)?$/i;
const BACKUP_LABEL_RE = /^(?:备(?:用)?|backup|secondary)\s*(\d+)(?:\s*账号|\s*account)?$/i;

/** Normalise a backend-supplied role label; returns "" when the text is a plain identity. */
export function quotaRoleLabel(label) {
  const text = String(label || "").trim();
  if (!text) return "";
  if (ROLE_LABEL_RE.test(text)) return "主";
  const backup = BACKUP_LABEL_RE.exec(text);
  return backup ? `备${Number(backup[1])}` : "";
}

/** Ordered index of an account snapshot inside its CLI profile list (null when unknowable). */
function accountProfileIndex(snapshot) {
  const engineId = String(snapshot?.engineId || "");
  const profileId = String(snapshot?.profileId || "");
  if (!engineId) return null;
  const profiles = state?.cliAccountProfiles?.[engineId];
  if (Array.isArray(profiles) && profiles.length) {
    const index = profiles.findIndex((profile) => profile && profile.id === profileId);
    if (index >= 0) return index;
    // The default slot is always the first/main account, even before a profile list exists.
    if (!profileId || profileId === "default") return 0;
    return null;
  }
  if (!profileId || profileId === "default") return 0;
  // Plugin / channel items carry no profile list; their quota order still defines 主 → 备n.
  const items = Array.isArray(ui.quotaItems)
    ? ui.quotaItems.filter((item) => item && item.engineId === engineId)
    : [];
  const index = items.findIndex((item) => item.profileId === profileId);
  return index >= 0 ? index : null;
}

/** Slot wording for one CLI account (`主` at index 0, `备n` after) — "" when the slot is unknowable. */
export function accountSlotLabel(engineId, profileId) {
  const index = accountProfileIndex({ engineId: String(engineId || ""), profileId: String(profileId || "") });
  return index === null ? "" : index === 0 ? "主" : `备${index}`;
}

const LEGACY_GROUP_LABEL_RE = /^(?:默(?:认|认账号)?|#.*|default(?:\s*account)?)$/i;

// Group heads prefer slot order, never a legacy placeholder.
export function accountGroupLabel(engineId, profileId, profile = {}) {
  const slot = accountSlotLabel(engineId, profileId);
  if (slot) return slot;
  const raw = String(profile?.label || profile?.accountLabel || profile?.email || profile?.username ||
    profile?.nickname || "").trim();
  return raw && !LEGACY_GROUP_LABEL_RE.test(raw) && !/^\d+$/.test(raw) ? raw : (isEn() ? "Account" : "账号");
}

/** Badge text for an account-variant quota widget: 主 / 备1 / 备2 (never `默` / `#`). */
export function accountRoleText(snapshot, label) {
  const declared = [snapshot?.accountRole, snapshot?.roleLabel, snapshot?.accountLabel]
    .map(quotaRoleLabel)
    .find(Boolean);
  if (declared) return declared;
  // schema.quotaAccountLabel parity: a channel segment is always its own main slot.
  if (snapshot?.channelId) return "主";
  const index = accountProfileIndex(snapshot);
  if (index !== null) return index === 0 ? "主" : `备${index}`;
  const hinted = quotaRoleLabel(label);
  if (hinted) return hinted;
  // Legacy default-account wording produced 默 (and `Default account` produced D).
  if (/^(默认账号|默认|default account|default)$/i.test(String(label || "").trim())) return "主";
  const initial = quotaInitial(label);
  // A bare fingerprint produced #; neither legacy glyph may ever reach the account circle.
  return initial === "默" || initial === "#" ? "主" : initial;
}

function cardBalance(snapshot, note) {
  const win = balanceWindows(snapshot)[0];
  const amount = toNum(win?.remaining);
  const value = amount != null && /^credits?$/i.test(win.unit)
    ? formatAmountDisplay(amount, win.unit) : balanceValue(snapshot);
  const batch = snapshot.expiryBatches?.[0];
  const expiry = quotaExpiryText({ expiresAt: batch?.expiresAt || snapshot.expiresAt });
  const date = expiry.match(/^\d{4}-(\d\d)-(\d\d)$/);
  if (date) {
    const when = `${date[1]}/${date[2]}`;
    const part = number(toNum(batch?.amount));
    note = L(`${when} 到期 ${part}`, `${when} expires ${part}`).trim();
  }
  return `<span class="qw-balance">${esc(value)}</span>${note ? `<span class="qw-balance-note${date ? " exp" : ""}">${esc(note)}</span>` : ""}`;
}

export function renderQuotaWidget(snapshot, options = {}) {
  const { variant = "mark", icon = "", label = "", size = 28, initial = "", cardMode, balanceNote } = options;
  const mode = resolveDisplayMode(snapshot);
  const px = Math.max(16, Math.min(64, Math.round(Number(size) || 28)));
  let content;
  if (cardMode && mode === "value_only") {
    // Detail rows already list the balances below the profile. Keep their slot label and hover.
    content = options.items && label && balanceNote === undefined
      ? `<span class="qw-core">${esc(accountRoleText(snapshot, label))}</span>`
      : cardBalance(snapshot, balanceNote);
  } else {
    const inner = variant === "account"
      ? `<span class="qw-initial">${esc(initial ? quotaInitial(initial) : accountRoleText(snapshot, label))}</span>`
      : (icon || `<span class="qw-initial">${esc(quotaInitial(label))}</span>`);
    const rings = mode === "single_ring" || mode === "dual_ring" ? ringsSvg(mode, snapshot, px) : "";
    content = `<span class="qw-circle${rings ? "" : " plain"}">${rings}<span class="qw-core">${inner}</span></span>`;
    if (mode === "value_only") content += `<span class="qw-value">${esc(compactQuotaInlineText(snapshot) || "—")}</span>`;
  }
  const payload = quotaTipPayloadHtml(mode, snapshot, options);
  const tipAttrs = payload ? ` data-qw-tip="1"` : "";
  const tipTpl = payload ? `<template class="qw-tip-payload">${payload}</template>` : "";
  return `<span class="qw qw-${mode} qw-${variant}${payload ? " qw-has-portal-tip" : ""}" data-qw-mode="${mode}"${tipAttrs} style="--qw-size:${px}px">${content}${tipTpl}</span>`;
}
