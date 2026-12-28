/**
 * A.stand v2 — "实时任务" left rail (pinned running area + auto-grouped projects).
 *
 * Keeps every existing card element (engine avatar, role colour, elapsed, channel /
 * model route, status dot) and only wraps the list in project groups. Sticky group
 * headers carry the collapse affordance; no extra "collapse" text button is added.
 */

import { renderEngineSwap } from "./engine-swap.js";
import {
  buildJobGroups,
  decideExpandedGroups,
  jobProjectName,
  projectRootOf,
  splitGroupHistory,
  splitPinnedRunning,
} from "./job-groups.js";

function renderRailItem(ctx, job, { showProject = false } = {}) {
  const { esc, L, iconSvg, clientIconSvg, roleName, statusTag, fmtElapsedSec, fmtRelative, meta, view } = ctx;
  const running = job.status === "running";
  const selected = job.jobId === view.selectedJobId;
  const role = job.role === "hephaestus" ? "hephaestus" : "oracle";
  const upstream = meta.resolveUpstream(job);
  const { channel, model } = meta.resolveJobRoute(job);
  const routeText = [channel, model].filter(Boolean).join(" · ");
  const st = meta.isManualStop(job)
    ? { ...statusTag(job.status), label: L("已手动停止", "Stopped") }
    : statusTag(job.status);

  const statusBadge = running
    ? `<span class="act-live-dot" title="${esc(st.label)}"></span>`
    : job.status === "failed"
    ? `<span class="act-dot-fail" title="${esc(st.label)}"></span>`
    : job.status === "interrupted"
    ? `<span class="act-dot-warn" title="${esc(st.label)}"></span>`
    : `<span class="act-dot-done" title="${esc(st.label)}"></span>`;

  const projectName = showProject ? jobProjectName(job) : "";
  const projectPath = showProject ? projectRootOf(job) : "";
  const projectChip = showProject
    ? `<div class="act-item-project" title="${esc(projectPath || "")}">
        ${iconSvg("folder", 12)}
        <span class="truncate">${esc(projectName || L("未指定项目", "No project"))}</span>
      </div>`
    : "";

  return `<button class="act-item ${selected ? "selected" : ""} ${running ? "running" : ""}" data-action="act-select" data-job="${esc(job.jobId)}" aria-current="${selected ? "true" : "false"}">
      <div class="act-item-top">
        ${renderEngineSwap(ctx, job, 20)}
        <span class="act-item-title truncate">${esc(job.title || job.jobId)}</span>
        ${statusBadge}
      </div>
      <div class="act-item-meta">
        <span class="act-role-meta ${role}">${esc(roleName(role))}</span>
        <span class="sep">·</span>
        <span class="mono nums">${esc(fmtElapsedSec(job.elapsedSec))}</span>
        <span class="sep">·</span>
        <span class="truncate">${esc(fmtRelative(job.startedAt))}</span>
        ${upstream.label
          ? `<span class="act-upstream-ico-only" title="${esc(L(`来自 ${upstream.label}`, `From ${upstream.label}`))}">${clientIconSvg(upstream.iconKey, 13)}</span>`
          : ""}
      </div>
      ${projectChip}
      ${routeText ? `<div class="act-item-route truncate" title="${esc(routeText)}">${esc(routeText)}</div>` : ""}
    </button>`;
}

function renderCrashStrip(ctx, interrupted) {
  const { esc, L, iconSvg } = ctx;
  if (!interrupted.length) return "";
  return `<div class="act-crash">
      <div class="act-crash-head">
        ${iconSvg("alert", 13)}
        <span>${esc(L(`崩溃恢复 · ${interrupted.length}`, `Interrupted · ${interrupted.length}`))}</span>
        <button class="link-btn" style="margin-left:auto;font-size:10.5px" data-action="dismiss-interrupted">${esc(L("全部忽略", "Dismiss all"))}</button>
      </div>
      ${interrupted
        .slice(0, 4)
        .map(
          (job) => `<div class="act-crash-row">
            <button class="act-crash-open truncate" data-action="act-select" data-job="${esc(job.jobId)}">${esc(job.title || job.jobId)}</button>
            <button class="chip-btn" data-action="dismiss-interrupted" data-job="${esc(job.jobId)}" title="${esc(L("忽略", "Dismiss"))}">×</button>
          </div>`
        )
        .join("")}
    </div>`;
}

function renderPinnedRunning(ctx, running) {
  const { esc, L, view } = ctx;
  if (!running.length) {
    return view.filter === "running"
      ? `<div class="empty-state" style="padding:26px 12px">${esc(L("当前没有运行中的任务", "No running jobs"))}</div>`
      : "";
  }
  const { shown, hidden } = splitPinnedRunning(running, view.runningExpanded);
  return `<div class="act-rail-sec act-pin-sec">
      <div class="act-rail-label"><span class="nav-dot"></span><span>${esc(L("运行中", "Running"))}</span><span class="nums">${running.length}</span></div>
      <div class="act-rail-group">${shown.map((job) => renderRailItem(ctx, job, { showProject: true })).join("")}</div>
      ${
        hidden.length
          ? `<button class="act-more-btn" data-action="act-toggle-running" aria-expanded="false">${esc(
              L(`展开其余 ${hidden.length} 个运行中 ▾`, `Show ${hidden.length} more running ▾`)
            )}</button>`
          : view.runningExpanded && running.length > 4
          ? `<button class="act-more-btn" data-action="act-toggle-running" aria-expanded="true">${esc(L("收起运行中 ▴", "Fold running ▴"))}</button>`
          : ""
      }
    </div>`;
}

function renderGroupBlock(ctx, group, { open, historyExpanded }) {
  const { esc, L, clientIconSvg } = ctx;
  const { shown, hidden } = splitGroupHistory(group, historyExpanded);
  const name = group.name || L("未指定项目", "No project");
  const upstreamTitle = group.upstream.label
    ? L(`来自 ${group.upstream.label}`, `From ${group.upstream.label}`)
    : L("未知上游", "Unknown upstream");
  const live = group.runningCount
    ? `<span class="act-group-live" title="${esc(L(`${group.runningCount} 个运行中`, `${group.runningCount} running`))}"><span class="act-live-dot"></span><span class="nums">${group.runningCount}</span></span>`
    : `<span class="act-dot-done"></span>`;

  return `<div class="act-group-block ${open ? "open" : "collapsed"}">
      <button class="act-group-head" data-action="act-toggle-project" data-group="${esc(group.key)}" data-act-group="${esc(group.key)}" aria-expanded="${open}" title="${esc(group.cwd || name)}">
        <span class="act-group-chev">${open ? "▾" : "▸"}</span>
        <span class="act-group-name truncate">${esc(name)}</span>
        <span class="act-group-up" title="${esc(upstreamTitle)}">${clientIconSvg(group.upstream.iconKey, 12)}</span>
        <span class="act-group-spacer"></span>
        ${live}
        <span class="act-group-total nums">${group.total}</span>
      </button>
      ${
        open
          ? `<div class="act-group-body">
              ${group.running.map((job) => renderRailItem(ctx, job)).join("")}
              ${shown.map((job) => renderRailItem(ctx, job)).join("")}
              ${
                hidden.length
                  ? `<button class="act-more-btn" data-action="act-toggle-group-history" data-group="${esc(group.key)}">${esc(
                      L(`展开其余 ${hidden.length} 条 ▾`, `Show ${hidden.length} more ▾`)
                    )}</button>`
                  : ""
              }
            </div>`
          : ""
      }
    </div>`;
}

function renderGroups(ctx, running, recent) {
  const { esc, L, view } = ctx;
  const groups = buildJobGroups([...running, ...recent], ctx.meta.resolveUpstream);
  if (!groups.length) return "";
  const open = decideExpandedGroups(groups, {
    selectedJobId: view.selectedJobId,
    userState: view.groupState,
  });
  const blocks = groups.map((group) =>
    renderGroupBlock(ctx, group, {
      open: open.has(group.key),
      historyExpanded: view.expandedGroupHistory.has(group.key),
    })
  );
  return `<div class="act-rail-sec">
      <div class="act-rail-label"><span>${esc(L("按项目归组", "By project"))}</span><span class="nums">${groups.length}</span></div>
      <div class="act-groups">${blocks.join("")}</div>
    </div>`;
}

function renderFoot(ctx, recent) {
  const { esc, L, getState, view } = ctx;
  const retentionDays = Number(getState()?.settings?.retentionDays ?? 30);
  const retentionText =
    retentionDays > 0
      ? L(`最近 ${recent.length} 条 · 磁盘保留 ${retentionDays} 天`, `Last ${recent.length} jobs · ${retentionDays}d on disk`)
      : L(`最近 ${recent.length} 条 · 磁盘永久保留`, `Last ${recent.length} jobs · kept forever`);

  const more = view.historyLoading
    ? `<button class="act-foot-more" disabled>${esc(L("正在加载历史…", "Loading history…"))}</button>`
    : view.historyError
    ? `<button class="act-foot-more err" data-action="act-load-history">${esc(L("加载失败 · 点击重试", "Load failed · retry"))}</button>`
    : view.historyExhausted || !recent.length
    ? ""
    : `<button class="act-foot-more" data-action="act-load-history">${esc(L("加载更多历史", "Load more history"))}</button>`;

  return `<div class="act-rail-foot"><div>${esc(retentionText)}</div>${more}</div>`;
}

export function renderRail(ctx, { running, recent, interrupted }) {
  const { esc, L, iconSvg, view } = ctx;
  const showGroups = view.filter !== "running";
  const hasAny = running.length > 0 || recent.length > 0;

  return `<aside class="act-rail">
      <div class="act-rail-head">
        <div class="seg" role="group">
          <button class="seg-btn ${view.filter === "all" ? "active" : ""}" data-action="act-filter" data-filter="all">${esc(L("全部", "All"))} <span class="act-count nums">${running.length + recent.length}</span></button>
          <button class="seg-btn ${view.filter === "running" ? "active" : ""}" data-action="act-filter" data-filter="running">${esc(L("运行中", "Live"))} <span class="act-count nums">${running.length}</span></button>
        </div>
      </div>
      <div class="act-rail-list" data-act-rail="1">
        ${renderCrashStrip(ctx, interrupted)}
        ${renderPinnedRunning(ctx, running)}
        ${showGroups ? renderGroups(ctx, running, recent) : ""}
        ${!hasAny && view.filter === "all"
          ? `<div class="empty-state" style="padding:36px 14px">
              <div class="empty-icon">${iconSvg("history", 18)}</div>
              <div style="font-weight:600;color:var(--ink);margin-bottom:4px">${esc(L("暂无任务记录", "No jobs yet"))}</div>
              <div>${esc(L("上游 AI 委派白泽或祝融后，这里会像聊天室一样实时呈现进度。", "Once an upstream AI delegates to Oracle or Hephaestus, live execution streams appear here."))}</div>
            </div>`
          : ""}
      </div>
      ${renderFoot(ctx, recent)}
    </aside>`;
}
