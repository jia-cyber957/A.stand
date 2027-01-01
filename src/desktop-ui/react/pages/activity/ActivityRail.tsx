import { useMemo } from "react";
import { clientSvg, iconMarkup } from "./activity-utils";
import {
  buildLiveGroups, fmtDurationSec, fmtRelativeTime, isLiveJob, modelDisplayOf, modelHoverTitle,
  queuePositionText, resolveChannelName, statusMetaOf,
} from "./activity-utils";
import { jobProjectName, projectRootOf, splitGroupHistory, splitPinnedRunning } from "../../../pages/activity/job-groups.js";
import { decideExpandedGroups } from "../../../pages/activity/job-groups.js";
import { EngineAvatar } from "./ActivityAvatars";
import type { AppState } from "../../types";
import type { JobMeta, Lang } from "./activity-utils";

interface ActivityRailProps {
  appState: AppState | null;
  meta: JobMeta;
  L: Lang;
  filter: "all" | "running";
  onFilter: (next: "all" | "running") => void;
  active: any[];
  recent: any[];
  interrupted: any[];
  selectedJobId: string;
  onSelect: (jobId: string) => void;
  onDismissInterrupted: (jobId?: string) => void;
  runningExpanded: boolean;
  onToggleRunningExpanded: () => void;
  groupState: Map<string, "open" | "closed">;
  onToggleGroup: (key: string) => void;
  expandedGroupHistory: Set<string>;
  onToggleGroupHistory: (key: string) => void;
  historyLoading: boolean;
  historyError: string;
  historyExhausted: boolean;
  onLoadHistory: () => void;
}

function QueueTags({ job, L }: { job: any; L: Lang }) {
  if (job?.status !== "queued") return null;
  const pos = queuePositionText(job, L);
  return (
    <span className="act-queue-tags" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
      <span className="tag queued" style={{ height: 18, fontSize: 10, padding: "0 6px" }}>{L("排队中", "Queued")}</span>
      {pos ? <span className="act-queue-pos" style={{ color: "var(--amber)", fontSize: 10.5 }}>{pos}</span> : null}
    </span>
  );
}

export function ActivityRail(props: ActivityRailProps) {
  const {
    appState, meta, L, filter, onFilter, active, recent, interrupted, selectedJobId, onSelect,
    onDismissInterrupted, runningExpanded, onToggleRunningExpanded, groupState, onToggleGroup,
    expandedGroupHistory, onToggleGroupHistory, historyLoading, historyError, historyExhausted, onLoadHistory,
  } = props;

  const groups = useMemo(() => buildLiveGroups([...active, ...recent], meta), [active, recent, meta]);
  const openGroups = useMemo(
    () => decideExpandedGroups(groups, { selectedJobId, userState: groupState }),
    [groups, selectedJobId, groupState],
  );
  const { shown: shownActive, hidden: hiddenActive } = splitPinnedRunning(active, runningExpanded);
  const hasAny = active.length > 0 || recent.length > 0;
  const retentionDays = Number(appState?.settings?.retentionDays ?? 30);
  const retentionText = retentionDays > 0
    ? L(`最近 ${recent.length} 条 · 磁盘保留 ${retentionDays} 天`, `Last ${recent.length} jobs · ${retentionDays}d on disk`)
    : L(`最近 ${recent.length} 条 · 磁盘永久保留`, `Last ${recent.length} jobs · kept forever`);

  const renderItem = (job: any, showProject = false) => {
    const selected = job.jobId === selectedJobId;
    const live = isLiveJob(job);
    const queued = job.status === "queued";
    const role = job.role === "hephaestus" ? "hephaestus" : "oracle";
    const upstream = meta.resolveUpstream(job);
    const { channel } = meta.resolveJobRoute(job);
    const model = modelDisplayOf(job);
    const modelTitle = modelHoverTitle(job);
    const routeChannel = channel || resolveChannelName(job, appState);
    const st = statusMetaOf(job, L);
    const dotClass = queued ? "act-dot queued" : job.status === "running" ? "act-live-dot"
      : job.status === "failed" ? "act-dot-fail" : job.status === "interrupted" ? "act-dot-warn" : "act-dot-done";
    const pName = showProject ? jobProjectName(job) : "";
    const pRoot = showProject ? projectRootOf(job) : "";

    return (
      <button
        type="button"
        key={job.jobId}
        className={`act-item ${selected ? "selected" : ""} ${live ? "running" : ""} ${queued ? "queued" : ""}`.trim()}
        data-job={job.jobId}
        aria-current={selected ? "true" : "false"}
        onClick={() => onSelect(job.jobId)}
      >
        <div className="act-item-top">
          <EngineAvatar job={job} meta={meta} L={L} size={20} />
          <span className="act-item-title truncate">{job.title || job.jobId}</span>
          <span className={dotClass} title={st.label} />
        </div>
        <div className="act-item-meta">
          <span className={`act-role-meta ${role}`}>{role === "hephaestus" ? L("祝融", "Hephaestus") : L("白泽", "Oracle")}</span>
          <span className="sep">·</span>
          <span className="mono nums">{fmtDurationSec(job.elapsedSec)}</span>
          <span className="sep">·</span>
          <span className="truncate">{fmtRelativeTime(job.startedAt, L)}</span>
          {upstream.label ? (
            <span className="act-upstream-ico-only" title={L(`来自 ${upstream.label}`, `From ${upstream.label}`)}>
              <span className="display-contents" dangerouslySetInnerHTML={{ __html: clientSvg(upstream.iconKey, 13) }} />
            </span>
          ) : null}
        </div>
        {queued ? (
          <div className="act-item-queue"><QueueTags job={job} L={L} /></div>
        ) : null}
        {pName || pRoot ? (
          <div className="act-item-project" title={pRoot || ""}>
            <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconMarkup("folder", 12) }} />
            <span className="truncate">{pName || L("未指定项目", "No project")}</span>
          </div>
        ) : null}
        {model || routeChannel ? (
          <div className="act-item-route truncate" title={modelTitle || undefined}>
            {routeChannel ? `${routeChannel} · ` : ""}
            <span className="act-model-label" title={modelTitle}>{model}</span>
          </div>
        ) : null}
      </button>
    );
  };

  const renderGroup = (group: any) => {
    const open = openGroups.has(group.key);
    const historyOpen = expandedGroupHistory.has(group.key);
    const { shown, hidden } = splitGroupHistory(group, historyOpen);
    const name = group.name || L("未指定项目", "No project");
    const upTitle = group.upstream?.label ? L(`来自 ${group.upstream.label}`, `From ${group.upstream.label}`) : L("未知上游", "Unknown upstream");
    return (
      <div key={group.key} className={`act-group-block ${open ? "open" : "collapsed"}`}>
        <button
          type="button"
          className="act-group-head"
          style={{ position: "sticky", top: 0 }}
          data-group-key={group.key}
          data-group={group.key}
          aria-expanded={open}
          title={group.cwd || name}
          onClick={() => onToggleGroup(group.key)}
        >
          <span className="act-group-chev">{open ? "▾" : "▸"}</span>
          <span className="act-group-name truncate">{name}</span>
          <span className="act-group-up" title={upTitle} dangerouslySetInnerHTML={{ __html: clientSvg(group.upstream?.iconKey, 12) }} />
          <span className="act-group-spacer" />
          {group.runningCount ? (
            <span className="act-group-live" title={L(`${group.runningCount} 个活跃任务`, `${group.runningCount} active`)}>
              <span className="act-live-dot" /><span className="nums">{group.runningCount}</span>
            </span>
          ) : <span className="act-dot-done" />}
          <span className="act-group-total nums">{group.total}</span>
        </button>
        {open ? (
          <div className="act-group-body">
            {group.running.map((j: any) => renderItem(j))}
            {shown.map((j: any) => renderItem(j))}
            {hidden.length ? (
              <button type="button" className="act-more-btn" onClick={() => onToggleGroupHistory(group.key)}>
                {L(`展开其余 ${hidden.length} 条 ▾`, `Show ${hidden.length} more ▾`)}
              </button>
            ) : historyOpen && group.history.length > 3 ? (
              <button type="button" className="act-more-btn" onClick={() => onToggleGroupHistory(group.key)}>
                {L("收起历史记录 ▴", "Fold history ▴")}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <aside className="act-rail">
      <div className="act-rail-head">
        <div className="seg" role="group" aria-label={L("任务筛选", "Job filter")}>
          <button type="button" className={`seg-btn ${filter === "all" ? "active" : ""}`} aria-pressed={filter === "all"} onClick={() => onFilter("all")}>
            {L("全部", "All")} <span className="act-count nums">{active.length + recent.length}</span>
          </button>
          <button type="button" className={`seg-btn ${filter === "running" ? "active" : ""}`} aria-pressed={filter === "running"} onClick={() => onFilter("running")}>
            {L("运行中", "Live")} <span className="act-count nums">{active.length}</span>
          </button>
        </div>
      </div>
      <div className="act-rail-list">
        {interrupted.length ? (
          <div className="act-crash">
            <div className="act-crash-head">
              <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconMarkup("alert", 13) }} />
              <span>{L(`崩溃恢复 · ${interrupted.length}`, `Interrupted · ${interrupted.length}`)}</span>
              <button type="button" className="link-btn" style={{ marginLeft: "auto", fontSize: 10.5 }} onClick={() => onDismissInterrupted()}>
                {L("全部忽略", "Dismiss all")}
              </button>
            </div>
            {interrupted.slice(0, 4).map((job: any) => (
              <div key={job.jobId} className="act-crash-row">
                <button type="button" className="act-crash-open truncate" onClick={() => onSelect(job.jobId)}>{job.title || job.jobId}</button>
                <button type="button" className="chip-btn" title={L("忽略", "Dismiss")} onClick={() => onDismissInterrupted(job.jobId)}>×</button>
              </div>
            ))}
          </div>
        ) : null}

        {active.length ? (
          <div className="act-rail-sec act-pin-sec">
            <div className="act-rail-label"><span className="nav-dot" /><span>{L("运行中", "Running")}</span><span className="nums">{active.length}</span></div>
            <div className="act-rail-group">{shownActive.map((job) => renderItem(job, true))}</div>
            {hiddenActive.length ? (
              <button type="button" className="act-more-btn act-more-running" aria-expanded="false" onClick={onToggleRunningExpanded}>
                {L(`展开其余 ${hiddenActive.length} 个 ▾`, `Show ${hiddenActive.length} more ▾`)}
              </button>
            ) : runningExpanded && active.length > 4 ? (
              <button type="button" className="act-more-btn act-more-running" aria-expanded="true" onClick={onToggleRunningExpanded}>
                {L("收起运行中 ▴", "Fold running ▴")}
              </button>
            ) : null}
          </div>
        ) : filter === "running" ? (
          <div className="empty-state" style={{ padding: "26px 12px" }}>{L("当前没有运行中的任务", "No running jobs")}</div>
        ) : null}

        {filter !== "running" && groups.length ? (
          <div className="act-rail-sec">
            <div className="act-rail-label"><span>{L("按项目归组", "By project")}</span><span className="nums">{groups.length}</span></div>
            <div className="act-groups">{groups.map(renderGroup)}</div>
          </div>
        ) : null}

        {!hasAny && filter === "all" ? (
          <div className="empty-state" style={{ padding: "36px 14px" }}>
            <div className="empty-icon" dangerouslySetInnerHTML={{ __html: iconMarkup("history", 18) }} />
            <div style={{ fontWeight: 600, color: "var(--ink)", marginBottom: 4 }}>{L("暂无任务记录", "No jobs yet")}</div>
            <div>{L("上游 AI 委派白泽或祝融后，这里会像聊天室一样实时呈现进度。", "Once an upstream AI delegates to Oracle or Hephaestus, live execution streams appear here.")}</div>
          </div>
        ) : null}
      </div>
      <div className="act-rail-foot">
        <div>{retentionText}</div>
        {historyLoading ? <button type="button" className="act-foot-more" disabled>{L("正在加载历史…", "Loading history…")}</button>
          : historyError ? <button type="button" className="act-foot-more err" onClick={onLoadHistory}>{L("加载失败 · 点击重试", "Load failed · retry")}</button>
          : !historyExhausted && recent.length ? <button type="button" className="act-foot-more" onClick={onLoadHistory}>{L("加载更多历史", "Load more history")}</button> : null}
      </div>
    </aside>
  );
}
