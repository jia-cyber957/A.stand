/**
 * #25 / INTERACTIONS 模块 10 — 观测 v2 聚合与时间范围。
 *
 * Pure functions only: the page filters and aggregates whatever turns the daemon exposes
 * (`state.telemetry.recent` / `state.perf.recent`) plus the pricing table from 全局设置.
 * Nothing is invented — unpriced models cost `0` and unreported cache stays out of the
 * hit-rate denominator.
 */

import { num } from "../../core/formatting.js";
import { isEn } from "../../core/translations.js";
import { pricingConfig, usageModeOf } from "../settings/pricing-card.js";

const DAY = 86400000;

export const RANGE_KEYS = ["today", "7d", "30d", "all", "custom"];

/** Month-aligned 12-month window, so the heatmap always has 12 month-axis labels. */
export function monthWindow(now = Date.now(), months = 12) {
  const end = new Date(now);
  const start = new Date(end.getFullYear(), end.getMonth() - (months - 1), 1);
  return { from: start.getTime(), to: end.getTime() };
}

/**
 * #35 — exactly `weeks` Monday-aligned columns ending with the current week. The design calls
 * for a 50-week heatmap, so the window must be week-based rather than "last 12 calendar months"
 * (which drifts between 52 and 53 columns).
 */
export function weekWindow(now = Date.now(), weeks = 50) {
  const today = startOfDay(now);
  const mondayOffset = (new Date(today).getDay() + 6) % 7;
  const from = today - mondayOffset * DAY - Math.max(0, weeks - 1) * 7 * DAY;
  return { from, to: now };
}

export function startOfDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function parseLocal(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? ts : null;
}

/** `{ from, to }` in local epoch ms for a preset range (or the custom calendar values). */
export function rangeBounds(range, custom) {
  const now = Date.now();
  if (range === "today") return { from: startOfDay(now), to: now };
  if (range === "7d") return { from: startOfDay(now) - 6 * DAY, to: now };
  if (range === "30d") return { from: startOfDay(now) - 29 * DAY, to: now };
  if (range === "custom") {
    const from = parseLocal(custom?.from);
    const to = parseLocal(custom?.to);
    return { from: from ?? startOfDay(now), to: to ?? now };
  }
  return { from: 0, to: now };
}

/** Quick fills for the custom calendar popover. */
export function customPreset(preset, now = Date.now()) {
  const today = startOfDay(now);
  if (preset === "yesterday") return { from: toLocalInput(today - DAY), to: toLocalInput(today - 1) };
  if (preset === "month") return { from: toLocalInput(new Date(now).setDate(1)), to: toLocalInput(now) };
  if (preset === "lastMonth") {
    const first = new Date(now);
    first.setDate(1);
    const lastMonthEnd = first.getTime() - 1;
    const lastMonthStart = new Date(lastMonthEnd);
    lastMonthStart.setDate(1);
    return { from: toLocalInput(lastMonthStart.getTime()), to: toLocalInput(lastMonthEnd) };
  }
  if (preset === "90d") return { from: toLocalInput(today - 89 * DAY), to: toLocalInput(now) };
  return { from: "", to: "" };
}

export function toLocalInput(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function rowTs(row) {
  const raw = row?.ts;
  if (raw == null) return null;
  const ts = typeof raw === "number" ? raw : Date.parse(raw);
  return Number.isFinite(ts) ? ts : null;
}

export function filterByRange(rows, bounds) {
  return (Array.isArray(rows) ? rows : []).filter((row) => {
    const ts = rowTs(row);
    return ts == null ? true : ts >= bounds.from && ts <= bounds.to;
  });
}

export function modelKey(row) {
  return row?.modelId || row?.modelName || "";
}

/** One day of `/api/telemetry` `byDay`; tolerant of the legacy `input/cached/output` aliases. */
function dayTs(date) {
  const raw = String(date || "").trim();
  if (!raw) return null;
  const ts = Date.parse(`${raw.slice(0, 10)}T00:00:00`);
  return Number.isFinite(ts) ? ts : null;
}

function tokenFields(source) {
  return {
    totalInputTokens: num(source?.totalInputTokens) ?? num(source?.inputTokens) ?? num(source?.input) ?? 0,
    cachedInputTokens: num(source?.cachedInputTokens) ?? num(source?.cached) ?? 0,
    outputTokens: num(source?.outputTokens) ?? num(source?.output) ?? 0,
  };
}

/**
 * Expand the daemon's daily index (`telemetry.byDay`, up to 370 days) into row-like objects so
 * pricing/cost and downstream-engine aggregation can reuse the exact same code path as
 * `telemetry.recent`. Prefers `byModel`, then `byEngine`, then the whole day.
 */
export function byDayRows(tel, bounds) {
  const days = Array.isArray(tel?.byDay) ? tel.byDay : [];
  const from = num(bounds?.from);
  const to = num(bounds?.to);
  // A daily bucket is a whole-day value, so the bucket of the day the range starts on must survive
  // even when `from` falls inside that day (its midnight precedes `from`): the caller then decides
  // between the exact `recent` slice and the whole-day fallback. Only days before the start day and
  // days after the end day are dropped.
  const fromDay = from == null ? null : startOfDay(from);
  const out = [];
  for (const day of days) {
    const ts = dayTs(day?.date);
    if (ts == null) continue;
    if (fromDay != null && ts < fromDay) continue;
    if (to != null && ts > to) continue;
    const turns = num(day?.turns) ?? 0;
    const cacheReported = (num(day?.reportedTurns) ?? 0) > 0 || day?.cacheReported === true;
    const models = Object.entries(day?.byModel && typeof day.byModel === "object" ? day.byModel : {});
    const engines = Object.entries(day?.byEngine && typeof day.byEngine === "object" ? day.byEngine : {});
    const base = { ts, cacheReported, engine: "unknown", modelId: "" };
    const push = (rows, engineOf, modelOf) => {
      rows.forEach(([key, value], index) => {
        const fields = tokenFields(value);
        // Never copy the day-level `reportedTurns` onto every engine: a mixed day can hold a
        // reported engine (CodeBuddy) and an unreported one (Doubao) at the same time.
        const entryReported =
          value?.cacheReported === false || num(value?.reportedTurns) === 0
            ? false
            : value?.cacheReported === true || (num(value?.reportedTurns) ?? 0) > 0
            ? true
            : fields.totalInputTokens > 0 || fields.cachedInputTokens > 0 || fields.outputTokens > 0;
        out.push({
          ...base,
          ...fields,
          cacheReported: entryReported,
          engine: engineOf(key, value),
          modelId: modelOf(key, value),
          requests: num(value?.turns) ?? (index === 0 ? turns : 0),
        });
      });
    };
    if (models.length) push(models, (_, value) => value?.engine || "unknown", (id) => id);
    else if (engines.length) push(engines, (id) => id, () => "");
    else out.push({ ...base, ...tokenFields(day), requests: turns });
  }
  return out;
}

function recentEarliest(recent) {
  let earliest = null;
  for (const row of Array.isArray(recent) ? recent : []) {
    const ts = rowTs(row);
    if (ts == null) continue;
    if (earliest == null || ts < earliest) earliest = ts;
  }
  return earliest;
}

/**
 * Range-aware source. Daily buckets are whole-day values, so a custom range whose start/end
 * falls inside a day must slice that boundary day from `telemetry.recent` by exact timestamp.
 * When recent no longer reaches the boundary day, the whole-day bucket is kept and
 * `boundaryWholeDay` tells the UI to show the small "边界日按整日汇总" hint.
 */
export function telemetryRange(tel, bounds, range) {
  const recent = Array.isArray(tel?.recent) ? tel.recent : [];
  const hasByDay = Array.isArray(tel?.byDay) && tel.byDay.length > 0;
  if (range === "today" || !hasByDay) {
    return { rows: filterByRange(recent, bounds), boundaryWholeDay: false };
  }
  const from = num(bounds?.from);
  const to = num(bounds?.to);
  if (from == null || to == null || to < from) return { rows: [], boundaryWholeDay: false };
  const byDay = byDayRows(tel, bounds);
  if (range !== "custom") return { rows: byDay, boundaryWholeDay: false };
  const fromDay = startOfDay(from);
  const toDay = startOfDay(to);
  // A "to" in the very minute this page rendered is effectively now: the whole-day bucket is exact
  // because no turn can exist after it yet.
  const tailPartial = to < startOfDay(to + DAY) && to < Date.now() - 60000;
  const boundaryDays = new Set();
  if (from > fromDay) boundaryDays.add(fromDay);
  if (tailPartial) boundaryDays.add(toDay);
  if (!boundaryDays.size) return { rows: byDay, boundaryWholeDay: false };
  const earliest = recentEarliest(recent);
  const covered = new Set();
  const fallback = new Set();
  for (const day of boundaryDays) {
    const needFrom = day === fromDay ? from : day;
    if (earliest != null && earliest <= needFrom) covered.add(day);
    else fallback.add(day);
  }
  if (!covered.size) return { rows: byDay, boundaryWholeDay: fallback.size > 0 };
  const interior = byDay.filter((row) => {
    const ts = rowTs(row);
    return ts == null || !covered.has(startOfDay(ts));
  });
  const boundaryRows = filterByRange(recent, bounds).filter((row) => {
    const ts = rowTs(row);
    return ts != null && covered.has(startOfDay(ts));
  });
  return { rows: [...interior, ...boundaryRows], boundaryWholeDay: fallback.size > 0 };
}

export function telemetryRows(tel, bounds, range) {
  return telemetryRange(tel, bounds, range).rows;
}

export function rowUsage(row) {
  const explicit = num(row?.totalInputTokens);
  const total = explicit ?? 0;
  const cached = num(row?.cachedInputTokens) ?? 0;
  const output = num(row?.outputTokens) ?? 0;
  return {
    total,
    cached,
    fresh: Math.max(0, total - cached),
    output,
    reported: row?.cacheReported === false ? false : row?.cacheReported === true || explicit != null,
  };
}

function rowRequests(row) {
  const n = num(row?.requests);
  return n == null ? 1 : Math.max(0, n);
}

/** 有效总消耗 = 新增输入 + 输出 + 缓存命中 × 倍率（单模型倍率优先，否则全局默认）。 */
export function effectiveTokens(row, config = pricingConfig()) {
  const usage = rowUsage(row);
  const entry = config.models?.[modelKey(row)] || {};
  const ratio = num(entry.ratio) ?? config.defaultCacheRatio;
  return usage.fresh + usage.output + usage.cached * ratio;
}

/** 预估费用（每百万 Token 单价）；未定价模型按 0 计，不报错。 */
export function rowCost(row, config = pricingConfig()) {
  const entry = config.models?.[modelKey(row)] || {};
  const usage = rowUsage(row);
  const input = num(entry.input);
  const output = num(entry.output);
  const cache = num(entry.cache);
  let cost = 0;
  if (input != null) cost += usage.fresh * input;
  if (output != null) cost += usage.output * output;
  if (cache != null) cost += usage.cached * cache;
  return cost / 1e6;
}

export function summarize(rows, config = pricingConfig()) {
  let effective = 0;
  let cost = 0;
  let requests = 0;
  let hitNum = 0;
  let hitDen = 0;
  let fresh = 0;
  let cached = 0;
  let output = 0;
  const roleRequests = { oracle: 0, hephaestus: 0 };
  const engines = new Map();
  for (const row of rows) {
    const usage = rowUsage(row);
    const effectiveValue = effectiveTokens(row, config);
    const rowCostValue = rowCost(row, config);
    const rowCount = rowRequests(row);
    effective += effectiveValue;
    cost += rowCostValue;
    requests += rowCount;
    fresh += usage.fresh;
    cached += usage.cached;
    output += usage.output;
    if (row?.role === "oracle" || row?.role === "hephaestus") roleRequests[row.role] += rowCount;
    if (usage.reported && usage.total > 0) {
      hitNum += usage.cached;
      hitDen += usage.total;
    }
    const engineId = row?.engine || "unknown";
    const acc = engines.get(engineId) || {
      engineId, input: 0, cached: 0, output: 0, requests: 0, cost: 0, effective: 0, hitNum: 0, hitDen: 0, usageReported: false,
    };
    if (usage.reported === true || (row?.cacheReported !== false && (usage.total > 0 || usage.cached > 0 || usage.output > 0))) {
      acc.usageReported = true;
    }
    acc.input += usage.fresh;
    acc.cached += usage.cached;
    acc.output += usage.output;
    acc.requests += rowCount;
    acc.cost += rowCostValue;
    acc.effective += effectiveValue;
    if (usage.reported && usage.total > 0) {
      acc.hitNum += usage.cached;
      acc.hitDen += usage.total;
    }
    engines.set(engineId, acc);
  }
  return {
    // `tokens` stays the effective total for the existing heatmap/downstream call sites.
    tokens: effective,
    effective,
    // #36 全额缓存口径：输入 + 输出 + 原始缓存累计（缓存不做倍率折减）。
    rawTokens: fresh + output + cached,
    fresh,
    cached,
    output,
    cost,
    requests,
    hitRate: hitDen > 0 ? (hitNum / hitDen) * 100 : null,
    roleRequests,
    engines: [...engines.values()].sort((a, b) =>
      Number(b.usageReported) - Number(a.usageReported) || b.effective - a.effective || b.requests - a.requests
    ),
  };
}

/** Persisted `settings.usageMode` (shared with the settings card so both stay in lockstep). */
export { usageModeOf };

/** Main KPI number for the active basis: effective (cache × ratio) or raw (100% cache). */
export function usageTokens(summary, mode = "effective") {
  return mode === "raw" ? summary?.rawTokens ?? 0 : summary?.effective ?? summary?.tokens ?? 0;
}

/**
 * Week-column heat grid for the 50-week observability window. Returns Monday-aligned columns
 * plus the month axis labels and the Mon/Wed/Fri/Sun row labels, so the card can reserve its
 * width up front (`--weeks`) and never overflow at 1280×800.
 * `mode` is "tokens" (有效总消耗) or "cost" (预估费用).
 */
export function heatmapCells(rows, bounds, mode = "tokens", config = pricingConfig()) {
  const buckets = new Map();
  for (const row of rows) {
    const ts = rowTs(row);
    if (ts == null) continue;
    const day = startOfDay(ts);
    const value = mode === "cost" ? rowCost(row, config) : effectiveTokens(row, config);
    buckets.set(day, (buckets.get(day) || 0) + value);
  }
  let from = startOfDay(bounds.from);
  const to = startOfDay(bounds.to);
  if (from === 0) {
    const earliest = [...buckets.keys()].sort((a, b) => a - b)[0];
    from = earliest ?? to;
  }
  let count = Math.floor((to - from) / DAY) + 1;
  let truncated = false;
  if (count > 366) {
    from = to - 365 * DAY;
    count = 366;
    truncated = true;
  }
  // Monday = 0, Sunday = 6: pad both ends so every column is a real calendar week.
  const mondayOffset = (new Date(from).getDay() + 6) % 7;
  const sundayTail = 6 - ((new Date(from + (count - 1) * DAY).getDay() + 6) % 7);
  const gridStart = from - mondayOffset * DAY;
  const totalDays = count + mondayOffset + sundayTail;
  const weeks = Math.ceil(totalDays / 7);
  const cells = [];
  let max = 0;
  for (let i = 0; i < weeks * 7; i += 1) {
    const day = gridStart + i * DAY;
    const inWindow = day >= from && day <= from + (count - 1) * DAY;
    const value = inWindow ? buckets.get(day) || 0 : 0;
    if (inWindow) max = Math.max(max, value);
    cells.push({ day, value, blank: !inWindow, column: Math.floor(i / 7), weekday: i % 7 });
  }
  const level = (value) => {
    if (!value || max <= 0) return 0;
    const ratio = value / max;
    return ratio > 0.75 ? 4 : ratio > 0.5 ? 3 : ratio > 0.25 ? 2 : 1;
  };
  // One label per calendar month, anchored to the week column that owns the month's 1st day.
  // Consecutive months deliberately never share a column, so the labels stay on one baseline
  // instead of being pushed onto extra grid rows by intersecting spans.
  const months = [];
  const monthFmt = isEn() ? new Intl.DateTimeFormat("en-US", { month: "short" }) : null;
  for (const cell of cells) {
    if (cell.blank) continue;
    const d = new Date(cell.day);
    if (d.getDate() !== 1) continue;
    months.push({
      key: `${d.getFullYear()}-${d.getMonth()}`,
      label: monthFmt ? monthFmt.format(d) : `${d.getMonth() + 1}月`,
      column: cell.column,
      span: 1,
    });
  }
  return { cells: cells.map((cell) => ({ ...cell, level: level(cell.value) })), max, truncated, weeks, months };
}
