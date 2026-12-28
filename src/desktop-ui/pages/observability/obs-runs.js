/**
 * #55 — 近期运行记录与任务统计（自 observability-view.js 自然拆出）。
 *
 * 数据源合并任务记录（recentJobs）与 perf 行（按 jobId 去重、perf 字段优先、任务字段补齐）；
 * 安全红线：只消费后端已脱敏的 diagnostic，原始 error 文本一律不进 DOM。
 */
import { esc, fmtClock, fmtDuration, num, roleName, statusTag } from "../../core/formatting.js";
import { engineLabel } from "../../core/model-catalog.js";
import { accountSlotLabel } from "../../core/quota-widget.js";
import { isEn, t } from "../../core/translations.js";
import { state } from "../../core/ui-state.js";
import { kindLabel } from "../roles/cooldown-display.js";

const L = (zh, en) => (isEn() ? en : zh);

/** Errors/fallbacks from the bounded recent-job window; never invented when the payload lacks it. */
export function jobStats(bounds) {
  const jobs = Array.isArray(state?.recentJobs) ? state.recentJobs : [];
  const inRange = jobs.filter((job) => {
    const ts = num(job?.startedAt) ?? num(job?.finishedAt);
    return ts == null || (ts >= bounds.from && ts <= bounds.to);
  });
  if (inRange.length) {
    return {
      switches: inRange.filter((job) => Array.isArray(job.fallbackChain) && job.fallbackChain.length > 0).length,
      errors: inRange.filter((job) => job.status === "failed").length,
    };
  }
  const perf = (Array.isArray(state?.perf?.recent) ? state.perf.recent : []).filter((row) => {
    const ts = Date.parse(row?.ts);
    return !Number.isFinite(ts) || (ts >= bounds.from && ts <= bounds.to);
  });
  if (!perf.length) return null;
  return { switches: null, errors: perf.filter((row) => row.status === "failed").length };
}

/* #41 — 近期运行记录重排为 6 列（角色 / 模型 / 引擎·账号 / 耗时 / 时间 / 状态），
 * 异常不单拆区：切备 / 偶发 / 熔断原位标在状态列，点异常行轻展开脱敏报错。
 * 数据源合并任务记录（recentJobs，rotation/failureClass 未来由后端 #38 落）与 perf 行
 * （按 jobId 去重、perf 字段优先、任务字段补齐）；两边都没有新字段时优雅降级为普通状态标。 */
function runSlotText(engineId, profileId, fallback) {
  const slot = accountSlotLabel(engineId, profileId || "");
  if (slot) return slot;
  const pid = String(profileId || "").trim();
  if (!pid || pid === "default") return L("主", "Main");
  return fallback;
}

function normalizeRunRow(perfRow, job, fallbackIndex) {
  const perf = perfRow && typeof perfRow === "object" ? perfRow : {};
  const task = job && typeof job === "object" ? job : {};
  const rotation = task.rotation && typeof task.rotation === "object" ? task.rotation
    : perf.rotation && typeof perf.rotation === "object" ? perf.rotation : null;
  const failureClass = typeof task.failureClass === "string" && task.failureClass ? task.failureClass
    : typeof perf.failureClass === "string" && perf.failureClass ? perf.failureClass : "";
  const engineId = String(perf.engine || task.engine || "");
  const tsMs = num(perf.ts != null ? Date.parse(perf.ts) : null)
    ?? num(task.finishedAt) ?? num(task.startedAt) ?? 0;
  const durationMs = num(perf.elapsedMs)
    ?? (num(task.elapsedSec) != null ? num(task.elapsedSec) * 1000 : null)
    ?? (num(task.finishedAt) != null && num(task.startedAt) != null
      ? Math.max(0, num(task.finishedAt) - num(task.startedAt))
      : null);
  const account = rotation
    ? `${runSlotText(engineId, rotation.fromProfileId, L("主", "Main"))}→${runSlotText(engineId, rotation.toProfileId, L("备1", "B1"))}`
    : runSlotText(engineId, task.profileId || perf.profileId || "", "");
  // 安全红线：观测页只消费后端已脱敏（redactDiagnostic）的 diagnostic。
  // task.error 是原始投影、perf.error 仅弱脱敏（sanitizeHandoffText ≠ redactDiagnostic），
  // 两者都没有等同脱敏保证，一律不进 DOM。
  const errorText = String(task.diagnostic || perf.diagnostic || "");
  const diagLines = [];
  if (rotation) {
    const kindText = rotation.kind ? kindLabel({ kind: String(rotation.kind) }) : "";
    diagLines.push([`${runSlotText(engineId, rotation.fromProfileId, L("主", "Main"))} → ${runSlotText(engineId, rotation.toProfileId, L("备1", "B1"))}`, kindText].filter(Boolean).join(" · "));
  }
  if (failureClass === "circuit") diagLines.push(`${t("obsCircuitMark")} · ${t("cdKindCircuit")}`);
  else if (failureClass === "transient") diagLines.push(`${t("obsTransientMark")} · ${t("cdKindTransient")}`);
  else if (failureClass === "hard_wall") diagLines.push(`${t("obsHardWallMark")} · ${t("cdKindGeneric")}`);
  if (errorText) diagLines.push(errorText);
  return {
    id: String(task.jobId || perf.jobId || `run-${fallbackIndex}`),
    role: perf.role || task.role || "",
    model: perf.modelName || task.modelDisplayName || task.modelName || task.modelId || perf.modelId || "—",
    engineId,
    engineText: `${engineLabel(engineId) || engineId || "—"}${account ? ` (${account})` : ""}`,
    durationMs,
    tsMs,
    status: perf.status || task.status || "",
    rotation,
    failureClass,
    diag: diagLines.join("\n"),
  };
}

export function recentRunRows() {
  const jobs = Array.isArray(state?.recentJobs) ? state.recentJobs : [];
  const perfRows = Array.isArray(state?.perf?.recent) ? state.perf.recent : [];
  const jobById = new Map();
  for (const job of jobs) {
    if (job?.jobId) jobById.set(String(job.jobId), job);
  }
  const seen = new Set();
  const rows = [];
  for (const perfRow of perfRows) {
    const job = perfRow?.jobId ? jobById.get(String(perfRow.jobId)) : null;
    if (job?.jobId) seen.add(String(job.jobId));
    rows.push(normalizeRunRow(perfRow, job, rows.length));
  }
  for (const job of jobs) {
    if (job?.jobId && seen.has(String(job.jobId))) continue;
    rows.push(normalizeRunRow(null, job, rows.length));
  }
  return rows.sort((a, b) => (b.tsMs || 0) - (a.tsMs || 0));
}

function runBadge(row) {
  if (row.failureClass === "circuit") {
    return `<span class="tag red"><span class="obs-run-dot red"></span>${esc(t("obsCircuitMark"))}</span>`;
  }
  if (row.rotation) {
    return `<span class="tag amber"><span class="obs-run-dot amber"></span>${esc(t("obsFailoverMark"))}</span>`;
  }
  if (row.failureClass === "transient") {
    return `<span class="tag amber"><span class="obs-run-dot amber"></span>${esc(t("obsTransientMark"))}</span>`;
  }
  if (row.failureClass === "hard_wall") {
    return `<span class="tag red"><span class="obs-run-dot red"></span>${esc(t("obsHardWallMark"))}</span>`;
  }
  const status = statusTag(row.status);
  return `<span class="tag ${status.cls}">${esc(status.label)}</span>`;
}

export function runRow(row, open) {
  const clickable = Boolean(row.diag);
  const timeText = row.tsMs ? fmtClock(new Date(row.tsMs).toISOString()) : "";
  return `<div class="obs-run-item">
    <div class="obs-run-row6${clickable ? " clickable" : ""}"${clickable ? ` data-action="obs-toggle-run" data-run="${esc(row.id)}" role="button" tabindex="0" aria-expanded="${open}"` : ""}>
      <span class="strong truncate">${esc(row.role ? roleName(row.role) : "—")}</span>
      <span class="mono truncate" title="${esc(row.model)}">${esc(row.model)}</span>
      <span class="truncate" title="${esc(row.engineText)}">${esc(row.engineText)}</span>
      <span class="num">${esc(row.durationMs != null ? fmtDuration(row.durationMs) : "—")}</span>
      <span class="num">${esc(timeText || "—")}</span>
      <span class="obs-run-status">${runBadge(row)}</span>
    </div>
    ${open && row.diag ? `<div class="obs-run-diag"><pre>${esc(row.diag)}</pre></div>` : ""}
  </div>`;
}
