/**
 * A.stand v2 — "实时任务" action / input dispatch.
 *
 * Keeps every delegated `data-action` handler for the rail and the pane in one place:
 * selection, folding (pinned running / project groups / group history), stream
 * disclosure toggles, jump-to-latest, copy, mid-run steer and history paging.
 */

/** Each "load more history" request widens the daemon window by this many jobs. */
const HISTORY_LIMIT_STEP = 120;
const HISTORY_LIMIT_MAX = 500;

export function createActivityActions(ctx, deps) {
  const { api, L, scheduleRender, showToast, showError, copyText, view } = ctx;
  const { selectJob, fetchDetail, currentOpenGroups } = deps;

  function toggleSet(set, key) {
    if (set.has(key)) set.delete(key);
    else set.add(key);
  }

  /** Fetch the next real history page; refresh the loaded window after job changes. */
  async function loadMoreHistory({ reset = false } = {}) {
    if (view.historyLoading) return;
    view.historyLoading = true;
    view.historyError = "";
    scheduleRender();
    try {
      const offset = reset ? 0 : view.historyJobs.length;
      const limit = reset ? Math.max(HISTORY_LIMIT_STEP, view.historyJobs.length) : Math.min(HISTORY_LIMIT_STEP, HISTORY_LIMIT_MAX - offset);
      if (limit <= 0) { view.historyExhausted = true; return; }
      const res = await api(`/api/jobs?limit=${limit}&offset=${offset}`);
      const jobs = Array.isArray(res?.items) ? res.items : null;
      if (!jobs) throw new Error(L("历史任务加载失败", "Failed to load job history"));
      view.historyJobs = reset ? jobs : [...view.historyJobs, ...jobs];
      view.historyLimit = view.historyJobs.length;
      view.historyExhausted = !res.hasMore || view.historyJobs.length >= HISTORY_LIMIT_MAX;
      deps.onHistoryLoaded?.();
    } catch (err) {
      view.historyError = err?.message || L("历史任务加载失败", "Failed to load job history");
      showError("", err);
    } finally {
      view.historyLoading = false;
      scheduleRender();
    }
  }

  async function sendSteer(target) {
    const msg = view.steerDraft.trim();
    const jobId = target.dataset.job || view.selectedJobId;
    if (!msg || !jobId || view.steering) return;
    view.steering = true;
    scheduleRender();
    try {
      const res = await api("/api/session-action", {
        method: "POST",
        body: { action: "steer", jobId, sessionId: view.detail?.sessionId || "", message: msg },
      });
      view.steerDraft = "";
      const actionResult = res?.actionResult || {};
      if (actionResult.ok === false) {
        showToast(actionResult.error || actionResult.text || L("当前引擎不支持运行中纠偏", "Engine does not support live steer"), "error");
      } else if (actionResult.steerMode === "soft_steer") {
        showToast(L("已打断当前轮次，并在同一会话续跑纠偏", "Turn interrupted; resuming the same session with the correction"));
      } else {
        showToast(L("已发送中途纠偏给子 Agent（原生插话）", "Steer sent to the running subagent (native)"));
      }
      await fetchDetail(jobId, { silent: true });
    } catch (err) {
      showError("", err);
    } finally {
      view.steering = false;
      scheduleRender();
    }
  }

  async function handleAction(action, target) {
    if (action === "act-select") {
      const jobId = target.dataset.job;
      if (jobId) selectJob(jobId);
      return true;
    }
    if (action === "act-filter") {
      view.filter = target.dataset.filter === "running" ? "running" : "all";
      scheduleRender();
      return true;
    }
    if (action === "act-toggle-running") {
      view.runningExpanded = !view.runningExpanded;
      scheduleRender();
      return true;
    }
    if (action === "act-toggle-project") {
      const key = target.dataset.group || "";
      if (!key) return true;
      const open = currentOpenGroups();
      const collapsing = open.has(key);
      view.groupState.set(key, collapsing ? "closed" : "open");
      // Fold state never reorders groups; the rail keeps the exact same relative
      // viewport delta (snapshotted by the scroll keeper) so nothing jumps.
      scheduleRender();
      return true;
    }
    if (action === "act-toggle-group-history") {
      const key = target.dataset.group || "";
      if (!key) return true;
      toggleSet(view.expandedGroupHistory, key);
      scheduleRender();
      return true;
    }
    if (action === "act-load-history") {
      await loadMoreHistory();
      return true;
    }
    if (action === "act-toggle-diagnostic") {
      const jobId = target.dataset.job || view.selectedJobId;
      if (!(view.expandedDiagnostics instanceof Set)) view.expandedDiagnostics = new Set();
      toggleSet(view.expandedDiagnostics, jobId);
      scheduleRender();
      return true;
    }
    if (action === "act-toggle-prompt") {
      const jobId = target.dataset.job || view.selectedJobId;
      toggleSet(view.expandedPrompts, jobId);
      scheduleRender();
      return true;
    }
    if (action === "act-toggle-group") {
      const key = target.dataset.key;
      if (!key) return true;
      toggleSet(view.expandedGroups, key);
      scheduleRender();
      return true;
    }
    if (action === "act-toggle-step") {
      const key = target.dataset.key;
      if (!key) return true;
      toggleSet(view.expandedSteps, key);
      scheduleRender();
      return true;
    }
    if (action === "act-toggle-thought") {
      const key = target.dataset.key;
      if (!key) return true;
      toggleSet(view.expandedThoughts, key);
      scheduleRender();
      return true;
    }
    if (action === "act-jump-bottom") {
      view.autoFollow = true;
      const stream = document.querySelector('[data-act-stream="1"]');
      if (stream) stream.scrollTo({ top: stream.scrollHeight, behavior: "smooth" });
      return true;
    }
    if (action === "act-copy-final") {
      const text = view.detail?.finalText || "";
      if (text) void copyText(text, L("已复制回复", "Reply copied"));
      return true;
    }
    if (action === "act-send-steer") {
      await sendSteer(target);
      return true;
    }
    return false;
  }

  function handleInput(el) {
    if (el.dataset.actField === "steer") {
      view.steerDraft = el.value;
      scheduleRender();
      return true;
    }
    return false;
  }

  function handleKeydown(ev) {
    if (ev.key === "Enter" && !ev.shiftKey && ev.target?.dataset?.actField === "steer") {
      ev.preventDefault();
      const btn = document.querySelector('[data-action="act-send-steer"]');
      if (btn && !btn.disabled) btn.click();
      return true;
    }
    return false;
  }

  return { handleAction, handleInput, handleKeydown, loadMoreHistory };
}
