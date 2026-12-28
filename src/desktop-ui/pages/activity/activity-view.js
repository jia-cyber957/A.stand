/**
 * A.stand v2 — "实时任务" (Live Activity) master-detail entry.
 *
 * Thin orchestrator: owns selection / polling state and delegates rendering,
 * scrolling and action dispatch to `activity/*`. Left rail = pinned running area +
 * objective project groups; right canvas = chat-stream execution feed.
 *
 * Zero inline handlers; every dynamic string passes through `esc()`.
 */

import { createJobMeta } from "./job-meta.js";
import { buildJobGroups, decideExpandedGroups } from "./job-groups.js";
import { computeDetailSignature } from "./stream-signature.js";
import { renderRail } from "./rail-view.js";
import { renderPane } from "./pane-view.js";
import { createScrollKeeper } from "./scroll.js";
import { createActivityActions } from "./actions.js";

/** Hard ceiling for locally merged history so a runaway payload cannot lock the UI. */
const RECENT_RENDER_MAX = 500;

export function createActivityView(host) {
  const {
    esc,
    api,
    iconSvg,
    clientIconSvg,
    engineIconSvg,
    engineLabel,
    normalizeClientIconKey,
    scheduleRender,
    showToast,
    showError,
    copyText,
    isEn,
    getState,
    findClient,
    roleName,
    statusTag,
    fmtElapsedSec,
    fmtDuration,
    fmtRelative,
    fmtPct,
    isMasked,
    maskText,
    refreshState,
  } = host;

  const L = (zh, enText) => (isEn() ? enText : zh);

  const meta = createJobMeta({ getState, findClient, normalizeClientIconKey, engineLabel, isMasked, maskText });

  const view = {
    selectedJobId: "",
    filter: "all", // "all" | "running"
    detail: null,
    detailJobId: "",
    detailSignature: "",
    terminalDetailKey: "",
    loading: false,
    error: "",
    fetchSeq: 0,

    expandedPrompts: new Set(),
    expandedDiagnostics: new Set(),
    expandedGroups: new Set(),
    expandedSteps: new Set(),
    expandedThoughts: new Set(),

    // Pool A #16 — project grouping state.
    runningExpanded: false,
    groupState: new Map(), // group key -> "open" | "closed" (explicit user choice)
    expandedGroupHistory: new Set(), // group keys whose folded history is expanded

    // "Load more history" state (real daemon window, never fabricated rows).
    historyJobs: [],
    historyVersion: "",
    historyLimit: 0,
    historyLoading: false,
    historyError: "",
    historyExhausted: false,

    railScrollTop: 0,
    railAnchor: null, // { key, delta } snapshotted before a re-render (delta is real, never 8px)
    streamScrollTop: 0,
    autoFollow: true,
    forceScrollBottom: false,
    steerDraft: "",
    steering: false,
  };

  const ctx = {
    esc,
    L,
    isEn,
    api,
    iconSvg,
    clientIconSvg,
    engineIconSvg,
    engineLabel,
    scheduleRender,
    showToast,
    showError,
    copyText,
    getState,
    findClient,
    roleName,
    statusTag,
    fmtElapsedSec,
    fmtDuration,
    fmtRelative,
    fmtPct,
    isMasked,
    maskText,
    refreshState,
    meta,
    view,
  };

  function allJobsList() {
    const st = getState() || {};
    const running = Array.isArray(st.activeJobs) ? st.activeJobs : [];
    const runningIds = new Set(running.map((j) => j.jobId));
    const merged = [];
    const seen = new Set();
    for (const j of [...(!st.domainVersions && Array.isArray(st.recentJobs) ? st.recentJobs : []), ...view.historyJobs]) {
      if (!j || !j.jobId || seen.has(j.jobId)) continue;
      seen.add(j.jobId);
      merged.push(j);
    }
    const recent = merged
      .filter((j) => j.status !== "running" && !runningIds.has(j.jobId))
      .slice(0, RECENT_RENDER_MAX);
    return { running, recent, interrupted: Array.isArray(st.interruptedJobs) ? st.interruptedJobs : [] };
  }

  function currentGroups() {
    const { running, recent } = allJobsList();
    return buildJobGroups([...running, ...recent], meta.resolveUpstream);
  }

  function currentOpenGroups() {
    return decideExpandedGroups(currentGroups(), { selectedJobId: view.selectedJobId, userState: view.groupState });
  }

  function findSummary(jobId) {
    if (!jobId) return null;
    const { running, recent, interrupted } = allJobsList();
    return (
      running.find((j) => j.jobId === jobId) ||
      recent.find((j) => j.jobId === jobId) ||
      interrupted.find((j) => j.jobId === jobId) ||
      null
    );
  }

  function terminalDetailKey(summary) {
    return summary && summary.status !== "running"
      ? JSON.stringify([summary.jobId, summary.status, summary.stopReason])
      : "";
  }

  function ensureSelection() {
    const { running, recent, interrupted } = allJobsList();
    const all = [...running, ...recent, ...interrupted];
    if (!all.length) {
      view.selectedJobId = "";
      view.detail = null;
      view.detailJobId = "";
      view.terminalDetailKey = "";
      return;
    }
    const stillExists = view.selectedJobId && all.some((j) => j.jobId === view.selectedJobId);
    if (!stillExists) {
      const next = running[0] || recent[0] || interrupted[0];
      if (next) selectJob(next.jobId, { auto: true });
    }
  }

  function selectJob(jobId, { auto = false } = {}) {
    if (!jobId) return;
    const changed = view.selectedJobId !== jobId;
    view.selectedJobId = jobId;
    if (changed) {
      view.detail = null;
      view.detailJobId = "";
      view.detailSignature = "";
      view.error = "";
      view.streamScrollTop = 0;
      const summary = findSummary(jobId);
      const isRunning = summary?.status === "running";
      view.autoFollow = isRunning;
      view.forceScrollBottom = isRunning;
    }
    void fetchDetail(jobId, { silent: auto && !changed });
    if (!auto) scheduleRender();
  }

  async function fetchDetail(jobId, { silent = false } = {}) {
    if (!jobId || jobId !== view.selectedJobId) return;
    view.terminalDetailKey = terminalDetailKey(findSummary(jobId));
    const seq = ++view.fetchSeq;
    if (!silent && view.detailJobId !== jobId) {
      view.loading = true;
      view.error = "";
      scheduleRender();
    }
    try {
      const res = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
      if (seq !== view.fetchSeq || view.selectedJobId !== jobId) return;
      if (res?.ok && res.job) {
        const j = res.job;
        const sig = computeDetailSignature(j);
        const prevSig = view.detailSignature;
        view.detail = j;
        view.detailJobId = jobId;
        view.detailSignature = sig;
        view.error = "";
        view.loading = false;
        if (!silent || sig !== prevSig) scheduleRender();
      } else {
        view.loading = false;
        view.error = res?.error || L("任务日志加载失败", "Failed to load job log");
        scheduleRender();
      }
    } catch (err) {
      if (seq !== view.fetchSeq || view.selectedJobId !== jobId) return;
      view.loading = false;
      view.error = err?.message || L("任务日志加载失败", "Failed to load job log");
      scheduleRender();
    }
  }

  function onStateUpdated() {
    ensureHistory();
    ensureSelection();
    const jobId = view.selectedJobId;
    if (!jobId) return;
    const summary = findSummary(jobId);
    const key = terminalDetailKey(summary);
    if (key) {
      const detail = view.detailJobId === jobId ? view.detail : null;
      if (key !== view.terminalDetailKey && (summary.status !== detail?.status || summary.stopReason !== detail?.stopReason)) {
        void fetchDetail(jobId);
      }
    } else if (summary?.status === "running" || view.detailJobId !== jobId) {
      void fetchDetail(jobId, { silent: true });
    }
  }

  const scroller = createScrollKeeper(view);
  const actions = createActivityActions(ctx, { selectJob, fetchDetail, currentOpenGroups, onHistoryLoaded: ensureSelection });

  function ensureHistory() {
    const st = getState();
    if (!st || (!st.domainVersions && Array.isArray(st.recentJobs))) return;
    const key = `${st.daemon?.startedAt}|${st.domainVersions?.jobs ?? 0}`;
    if (view.historyVersion === key || view.historyLoading) return;
    view.historyVersion = key;
    void actions.loadMoreHistory({ reset: true });
  }

  function renderPage() {
    ensureHistory();
    ensureSelection();
    const { running, recent, interrupted } = allJobsList();
    const summary = findSummary(view.selectedJobId);
    const job = view.detailJobId === view.selectedJobId && view.detail ? view.detail : summary;
    return `<div class="act-shell">
      ${renderRail(ctx, { running, recent, interrupted })}
      ${renderPane(ctx, { summary, job })}
    </div>`;
  }

  return {
    renderPage,
    handleAction: actions.handleAction,
    handleInput: actions.handleInput,
    handleKeydown: actions.handleKeydown,
    onStateUpdated,
    captureScroll: scroller.captureScroll,
    restoreScroll: scroller.restoreScroll,
    selectJob,
    refreshSelected: () => {
      if (view.selectedJobId) void fetchDetail(view.selectedJobId, { silent: true });
    },
    getSelectedJobId: () => view.selectedJobId,
  };
}
