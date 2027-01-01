import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isEn } from "../../core/translations.js";
import { applyPayload } from "../../core/ui-runtime.js";
import { getActivityView } from "../../core/view-bridges.js";
import { decideExpandedGroups } from "../../pages/activity/job-groups.js";
import { api, notifyStore, refreshState, setToast, useStoreSnapshot } from "../store";
import type { UiModal } from "../types";
import { ActivityRail } from "./activity/ActivityRail";
import { ActivityPane } from "./activity/ActivityPane";
import { buildLiveGroups, createActivityMeta, isLiveJob, makeLang } from "./activity/activity-utils";

const HISTORY_STEP = 120;
const HISTORY_MAX = 500;

async function copyReplyText(text: string, okMessage: string, failMessage: string) {
  if (!text) return;
  let ok = false;
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); ok = true; }
  } catch { ok = false; }
  if (!ok) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand("copy");
      ta.remove();
    } catch { ok = false; }
  }
  setToast(ok ? okMessage : failMessage, ok ? "ok" : "error");
}

export default function ActivityPage() {
  const { state: appState, ui: uiState, version } = useStoreSnapshot();
  const en = isEn();
  const L = useMemo(() => makeLang(en), [en]);
  const meta = useMemo(() => createActivityMeta(() => appState), [appState]);

  const [filter, setFilter] = useState<"all" | "running">("all");
  const initialLegacySel = useRef<string>(getActivityView().getSelectedJobId?.() || "");
  const lastLegacySelRef = useRef<string>(initialLegacySel.current);
  const [selectedJobId, setSelectedJobIdState] = useState<string>(initialLegacySel.current);
  const selectedRef = useRef<string>(selectedJobId);
  const [historyJobs, setHistoryJobs] = useState<any[]>([]);
  const historyJobsRef = useRef<any[]>([]);
  const historyOffsetRef = useRef(0);
  const historyBusyRef = useRef(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [historyExhausted, setHistoryExhausted] = useState(false);
  const [runningExpanded, setRunningExpanded] = useState(false);
  const [groupState, setGroupState] = useState<Map<string, "open" | "closed">>(() => new Map());
  const [expandedGroupHistory, setExpandedGroupHistory] = useState<Set<string>>(() => new Set());

  const [detail, setDetail] = useState<any>(null);
  const [detailJobId, setDetailJobId] = useState("");
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const fetchSeqRef = useRef(0);
  const [steerDraft, setSteerDraft] = useState("");
  const [steering, setSteering] = useState(false);
  const [stopping, setStopping] = useState(false);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const autoFollowRef = useRef(true);

  const active = useMemo(() => {
    const list = Array.isArray(appState?.activeJobs) ? appState!.activeJobs : [];
    return list.filter((j: any) => j && (isLiveJob(j) || !["completed", "failed", "interrupted", "cancelled"].includes(String(j.status))));
  }, [appState]);

  const recent = useMemo(() => {
    const activeIds = new Set(active.map((j: any) => j.jobId));
    const merged: any[] = [];
    const seen = new Set<string>();
    const fallback = !appState?.domainVersions && Array.isArray(appState?.recentJobs) ? appState.recentJobs : [];
    for (const j of [...fallback, ...historyJobs]) {
      if (!j?.jobId || seen.has(j.jobId) || isLiveJob(j) || activeIds.has(j.jobId)) continue;
      seen.add(j.jobId);
      merged.push(j);
    }
    return merged.slice(0, HISTORY_MAX);
  }, [active, historyJobs, appState]);

  const interrupted = Array.isArray(appState?.interruptedJobs) ? appState!.interruptedJobs : [];
  const allJobs = useMemo(() => {
    const seen = new Set<string>();
    return [...active, ...recent, ...interrupted].filter((j) => {
      if (seen.has(j.jobId)) return false;
      seen.add(j.jobId);
      return true;
    });
  }, [active, recent, interrupted]);

  const loadHistory = useCallback(async (reset = false) => {
    if (historyBusyRef.current) return;
    const offset = reset ? 0 : historyOffsetRef.current;
    const limit = reset ? HISTORY_STEP : Math.min(HISTORY_STEP, HISTORY_MAX - offset);
    if (limit <= 0) { setHistoryExhausted(true); return; }
    historyBusyRef.current = true;
    setHistoryLoading(true);
    setHistoryError("");
    try {
      const res = await api(`/api/jobs?limit=${limit}&offset=${offset}`);
      const items = Array.isArray(res?.items) ? res.items : null;
      if (!items) throw new Error(L("历史任务加载失败", "Failed to load job history"));
      const merged: any[] = [];
      const seen = new Set<string>();
      for (const j of (reset ? items : [...historyJobsRef.current, ...items])) {
        if (!j?.jobId || seen.has(j.jobId)) continue;
        seen.add(j.jobId);
        merged.push(j);
      }
      historyJobsRef.current = merged;
      historyOffsetRef.current = offset + items.length;
      setHistoryJobs(merged);
      setHistoryExhausted(!res?.hasMore || items.length === 0 || offset + items.length >= HISTORY_MAX);
    } catch (err: any) {
      setHistoryError(err?.message || L("历史任务加载失败", "Failed to load job history"));
    } finally {
      historyBusyRef.current = false;
      setHistoryLoading(false);
      notifyStore();
    }
  }, [L]);

  const historyVersionKey = `${appState?.daemon?.startedAt || ""}|${appState?.domainVersions?.jobs ?? "no-ver"}`;
  const loadedHistoryKeyRef = useRef("");
  useEffect(() => {
    if (loadedHistoryKeyRef.current === historyVersionKey) return;
    loadedHistoryKeyRef.current = historyVersionKey;
    void loadHistory(true);
  }, [historyVersionKey, loadHistory]);

  const fetchDetail = useCallback(async (jobId: string, opts: { silent?: boolean } = {}) => {
    if (!jobId || selectedRef.current !== jobId) return;
    const seq = ++fetchSeqRef.current;
    if (!opts.silent) { setDetailLoading(true); setDetailError(""); }
    try {
      const res = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
      if (seq !== fetchSeqRef.current || selectedRef.current !== jobId) return;
      const found = res?.job || (res?.jobId ? res : null);
      if (res?.ok !== false && found) {
        setDetail(found);
        setDetailJobId(jobId);
        setDetailError("");
        setDetailLoading(false);
      } else {
        setDetailLoading(false);
        setDetailError(res?.error || L("任务日志加载失败", "Failed to load job log"));
      }
    } catch (err: any) {
      if (seq !== fetchSeqRef.current || selectedRef.current !== jobId) return;
      setDetailLoading(false);
      setDetailError(err?.message || L("任务日志加载失败", "Failed to load job log"));
    }
  }, [L]);

  const selectJob = useCallback((jobId: string) => {
    if (!jobId) return;
    selectedRef.current = jobId;
    setSelectedJobIdState(jobId);
    setDetailError("");
    setSteerDraft("");
    const summary = [...active, ...recent].find((j: any) => j.jobId === jobId);
    autoFollowRef.current = !summary || isLiveJob(summary);
    if (detailJobId !== jobId) { setDetail(null); setDetailJobId(""); setDetailLoading(true); }
    void fetchDetail(jobId);
  }, [active, recent, detailJobId, fetchDetail]);

  const selectedSummary = allJobs.find((j: any) => j.jobId === selectedJobId) || null;

  useEffect(() => {
    const all = [...active, ...recent, ...interrupted];
    if (!all.length) {
      if (selectedJobId) { selectedRef.current = ""; setSelectedJobIdState(""); }
      return;
    }
    if (!all.some((j: any) => j.jobId === selectedJobId)) {
      selectJob((active[0] || recent[0] || interrupted[0]).jobId);
    }
  }, [allJobs.length, active, recent, interrupted, selectedJobId, selectJob]);

  useEffect(() => {
    const legacySel = getActivityView().getSelectedJobId?.() || "";
    if (legacySel && legacySel !== lastLegacySelRef.current) {
      lastLegacySelRef.current = legacySel;
      if (legacySel !== selectedRef.current) selectJob(legacySel);
    }
  }, [version, selectJob]);

  useEffect(() => {
    if (selectedJobId) void fetchDetail(selectedJobId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedJobId, fetchDetail]);

  const selectedStatus = selectedSummary?.status || "";
  const jobsVersion = appState?.domainVersions?.jobs;
  useEffect(() => {
    if (!selectedJobId) return;
    const timer = window.setTimeout(() => { void fetchDetail(selectedJobId, { silent: true }); }, selectedStatus === "running" ? 200 : 0);
    return () => window.clearTimeout(timer);
  }, [selectedJobId, jobsVersion, appState?.activeJobs, selectedStatus, fetchDetail]);

  useEffect(() => {
    if (autoFollowRef.current && streamRef.current) streamRef.current.scrollTop = streamRef.current.scrollHeight;
  }, [detail, selectedJobId]);

  const groups = useMemo(() => buildLiveGroups([...active, ...recent], meta), [active, recent, meta]);
  const openGroups = useMemo(
    () => decideExpandedGroups(groups, { selectedJobId, userState: groupState }),
    [groups, selectedJobId, groupState],
  );

  return (
    <div className="act-shell">
      <ActivityRail
        appState={appState}
        meta={meta}
        L={L}
        filter={filter}
        onFilter={setFilter}
        active={active}
        recent={recent}
        interrupted={interrupted}
        selectedJobId={selectedJobId}
        onSelect={selectJob}
        onDismissInterrupted={async (jobId) => {
          try {
            const res = await api("/api/dismiss-interrupted", { method: "POST", body: jobId ? { jobId } : {} });
            applyPayload(res);
            if (!res?.state) await refreshState({ silent: true });
            notifyStore();
          } catch (err) { setToast((err as Error)?.message || String(err), "error"); }
        }}
        runningExpanded={runningExpanded}
        onToggleRunningExpanded={() => setRunningExpanded((v) => !v)}
        groupState={groupState}
        onToggleGroup={(key) => setGroupState((prev) => {
          const next = new Map(prev);
          next.set(key, openGroups.has(key) ? "closed" : "open");
          return next;
        })}
        expandedGroupHistory={expandedGroupHistory}
        onToggleGroupHistory={(key) => setExpandedGroupHistory((prev) => {
          const next = new Set(prev);
          if (next.has(key)) next.delete(key); else next.add(key);
          return next;
        })}
        historyLoading={historyLoading}
        historyError={historyError}
        historyExhausted={historyExhausted}
        onLoadHistory={() => { void loadHistory(false); }}
      />
      <ActivityPane
        appState={appState}
        meta={meta}
        L={L}
        selectedJobId={selectedJobId}
        summary={selectedSummary}
        job={detailJobId === selectedJobId ? detail : null}
        loading={detailLoading}
        error={detailError}
        onRetry={() => { void fetchDetail(selectedJobId); }}
        onCopyFinal={(text) => { void copyReplyText(text, L("已复制回复", "Reply copied"), L("复制失败", "Copy failed")); }}
        stopping={stopping}
        onStop={async (jobId) => {
          if (!jobId || stopping) return;
          setStopping(true);
          try {
            await api("/api/session-action", { method: "POST", body: { action: "interrupt", jobId } });
            setToast(L("已发送停止指令", "Stop signal sent"));
            await refreshState({ silent: true });
            await fetchDetail(jobId, { silent: true });
          } catch (err: any) { setToast(err?.message || String(err), "error"); }
          finally { setStopping(false); }
        }}
        steerDraft={steerDraft}
        onSteerDraftChange={setSteerDraft}
        steering={steering}
        onSendSteer={async () => {
          const message = steerDraft.trim();
          const jobId = selectedJobId;
          if (!message || !jobId || steering) return;
          setSteering(true);
          try {
            const sessionId = (detailJobId === jobId ? detail?.sessionId : "") || selectedSummary?.sessionId || "";
            const res = await api("/api/session-action", { method: "POST", body: { action: "steer", jobId, sessionId, message } });
            setSteerDraft("");
            const actionResult = res?.actionResult || {};
            if (actionResult.ok === false) {
              setToast(actionResult.error || actionResult.text || L("当前引擎不支持运行中纠偏", "Engine does not support live steer"), "error");
            } else if (actionResult.steerMode === "soft_steer" || actionResult.steerMode === "soft") {
              setToast(L("已打断当前轮次，并在同一会话续跑纠偏", "Turn interrupted; resuming the same session with the correction"));
            } else {
              setToast(L("已发送中途纠偏给子 Agent", "Steer sent to the running subagent"));
            }
            await fetchDetail(jobId, { silent: true });
          } catch (err: any) { setToast(err?.message || String(err), "error"); }
          finally { setSteering(false); }
        }}
        streamRef={streamRef}
        onScrollStream={() => {
          const el = streamRef.current;
          if (el) autoFollowRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
        onJumpBottom={() => {
          autoFollowRef.current = true;
          const el = streamRef.current;
          if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
        }}
      />
    </div>
  );
}

export function PageModals({ modal }: { modal: UiModal }) {
  void modal;
  return null;
}
