import { useState } from "react";
import type { ReactNode, RefObject } from "react";
import { esc } from "../../../core/formatting.js";
import { renderMarkdown } from "../../../pages/activity/markdown.js";
import { buildStreamBlocks } from "../../../pages/activity/stream-blocks.js";
import { countGeneratedChars, streamWindowHint } from "../../../pages/activity/stream-signature.js";
import { formatErrorSnippet, normText, splitAstandFooter } from "../../../pages/activity/text-utils.js";
import { formatHandoffAt } from "../../../pages/activity/engine-swap.js";
import { jobProjectName, projectRootOf } from "../../../pages/activity/job-groups.js";
import { EngineAvatar } from "./ActivityAvatars";
import { clientSvg, iconMarkup } from "./activity-utils";
import {
  fallbackModelNames, fmtDurationMs, fmtDurationSec, isLiveJob, modelDisplayOf, modelHoverTitle,
  queuePositionText, resolveChannelName, statusMetaOf,
} from "./activity-utils";
import type { AppState } from "../../types";
import type { JobMeta, Lang } from "./activity-utils";

interface ActivityPaneProps {
  appState: AppState | null;
  meta: JobMeta;
  L: Lang;
  selectedJobId: string;
  summary: any;
  job: any;
  loading: boolean;
  error: string;
  onRetry: () => void;
  onCopyFinal: (text: string) => void;
  onStop: (jobId: string) => void;
  stopping: boolean;
  steerDraft: string;
  onSteerDraftChange: (value: string) => void;
  onSendSteer: () => void;
  steering: boolean;
  streamRef: RefObject<HTMLDivElement | null>;
  onScrollStream: () => void;
  onJumpBottom: () => void;
}

function useToggleSet() {
  const [set, setSet] = useState<Set<string>>(() => new Set());
  const toggle = (key: string) => setSet((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  return [set, toggle] as const;
}

function stepGroupSummary(group: any, L: Lang, en: boolean): string {
  const parts: string[] = [];
  if (group.counts?.edit > 0) parts.push(en ? `Edited ${group.counts.edit} file${group.counts.edit > 1 ? "s" : ""}` : `编辑了 ${group.counts.edit} 个文件`);
  if (group.counts?.cmd > 0) parts.push(en ? `Ran ${group.counts.cmd} command${group.counts.cmd > 1 ? "s" : ""}` : `运行了 ${group.counts.cmd} 条命令`);
  if (group.counts?.read > 0) parts.push(en ? `Inspected ${group.counts.read} item${group.counts.read > 1 ? "s" : ""}` : `读取/检索 ${group.counts.read} 项`);
  if (!parts.length) return L("执行步骤", "Steps");
  const joined = parts.join(" · ");
  return group.running ? `${joined}…` : joined;
}

export function ActivityPane(props: ActivityPaneProps) {
  const {
    appState, meta, L, selectedJobId, summary, job, loading, error, onRetry, onCopyFinal,
    onStop, stopping, steerDraft, onSteerDraftChange, onSendSteer, steering, streamRef, onScrollStream, onJumpBottom,
  } = props;
  const [expandedPrompts, togglePrompt] = useToggleSet();
  const [expandedGroups, toggleGroup] = useToggleSet();
  const [expandedSteps, toggleStep] = useToggleSet();
  const [expandedThoughts, toggleThought] = useToggleSet();
  const en = L("zh", "en") === "en";

  if (!selectedJobId) {
    return (
      <section className="act-pane act-pane-empty">
        <div className="empty-state">
          <div className="empty-icon" dangerouslySetInnerHTML={{ __html: iconMarkup("activity", 18) }} />
          <div style={{ fontSize: 13.5, fontWeight: 620, color: "var(--ink)", marginBottom: 4 }}>{L("选择一个任务查看执行过程", "Select a job to inspect")}</div>
          <div style={{ maxWidth: 360, margin: "0 auto" }}>{L("右侧会以聊天室流式视图展示子 Agent 的思考、命令折叠组与最终回复。", "The right canvas streams the subagent's prose, collapsible command groups, and final response.")}</div>
        </div>
      </section>
    );
  }

  const current: any = job || summary || { jobId: selectedJobId, status: "running" };
  const statusJob = summary && summary.status !== "running" ? summary : current;
  const status = statusMetaOf(statusJob, L);
  const live = isLiveJob(statusJob);
  const running = statusJob?.status === "running";
  const queued = statusJob?.status === "queued";
  const role = current?.role === "hephaestus" ? "hephaestus" : "oracle";
  const roleLabel = role === "hephaestus" ? L("祝融", "Hephaestus") : L("白泽", "Oracle");
  const upstream = meta.resolveUpstream(current);
  const modelName = modelDisplayOf(current);
  const modelTitle = modelHoverTitle(current);
  const channelName = String(current?.channelName || resolveChannelName(current, appState) || "").trim();
  const workspaceName = jobProjectName(current);
  const workspacePath = projectRootOf(current);
  const hitRate = current?.hitRate;
  const queuePos = queuePositionText(statusJob, L);
  const engineLabel = meta.resolveJobEngine(current).label;

  const promptText = normText(current?.prompt || "").trim();
  const promptLong = promptText.length > 210 || promptText.split("\n").length > 3;
  const promptExpanded = expandedPrompts.has(selectedJobId);

  const blocks = buildStreamBlocks(current?.activities || []);
  const fallbackChain = Array.isArray(current?.fallbackChain) && current.fallbackChain.length
    ? current.fallbackChain
    : meta.resolveEngineSwap(current)?.chain || [];
  let lastProseText = "";
  const feedNodes: any[] = [];

  blocks.forEach((blk: any, index: number) => {
    if (blk.type === "steps") {
      const fullKey = `${selectedJobId}:${blk.key}`;
      const open = expandedGroups.has(fullKey);
      const hasError = blk.items.some((x: any) => x.raw.exitCode != null && x.raw.exitCode !== 0);
      feedNodes.push(
        <div key={`sg-${blk.key}-${index}`} className={`act-step-group ${open ? "open" : ""} ${blk.running ? "running" : ""}`}>
          <button type="button" className="act-step-toggle" aria-expanded={open} onClick={() => toggleGroup(fullKey)}>
            <span className="act-step-ico" dangerouslySetInnerHTML={{ __html: iconMarkup(blk.running ? "refresh" : "terminal", 13) }} />
            <span className="act-step-summary">{stepGroupSummary(blk, L, en)}</span>
            {hasError ? <span className="tag red" style={{ height: 17, fontSize: 10 }}>{L("含异常退出", "non-zero")}</span> : null}
            <span className="act-step-chev" dangerouslySetInnerHTML={{ __html: iconMarkup("chevron", 13) }} />
          </button>
          {open ? (
            <div className="act-step-body">
              {blk.items.map(({ cls, raw, key }: any) => {
                const stepKey = `${selectedJobId}:${key}`;
                const stepOpen = expandedSteps.has(stepKey);
                const label = raw.title || raw.summary || cls;
                const dur = raw.durationSec != null ? fmtDurationMs(Number(raw.durationSec) * 1000) : "";
                const badExit = raw.exitCode != null && raw.exitCode !== 0;
                const rawDetail = normText(raw.detail || "").trim();
                const detail = rawDetail === "{}" || rawDetail === "[]" || rawDetail === '""' ? "" : rawDetail;
                return (
                  <div key={stepKey} className={`act-step-row ${badExit ? "fail" : ""}`}>
                    <button type="button" className="act-step-row-btn" disabled={!detail} onClick={() => toggleStep(stepKey)}>
                      <span className="act-step-row-ico" dangerouslySetInnerHTML={{ __html: iconMarkup(cls === "edit" ? "edit" : cls === "cmd" ? "terminal" : "search", 12) }} />
                      <span className="act-step-cmd truncate">{label}</span>
                      {dur ? <span className="act-step-meta nums">{dur}</span> : null}
                      {raw.exitCode != null ? <span className={`act-step-exit ${badExit ? "fail" : ""}`}>exit {raw.exitCode}</span> : null}
                    </button>
                    {stepOpen && detail ? <pre className="act-step-detail">{detail}</pre> : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>,
      );
    } else if (blk.type === "thought") {
      const tKey = `${selectedJobId}:${blk.key}`;
      const open = expandedThoughts.has(tKey);
      feedNodes.push(
        <div key={tKey} className={`act-thought ${open ? "open" : ""}`}>
          <button type="button" className="act-thought-btn" aria-expanded={open} onClick={() => toggleThought(tKey)}>
            <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconMarkup("spark", 12) }} />
            <span>{L("思考过程", "Reasoning")}</span>
            <span className="act-step-chev" dangerouslySetInnerHTML={{ __html: iconMarkup("chevron", 12) }} />
          </button>
          {open ? <div className="act-thought-body">{blk.text}</div> : null}
        </div>,
      );
    } else if (blk.type === "prose") {
      lastProseText = blk.text;
      feedNodes.push(<div key={`pr-${blk.key}-${index}`} className="act-prose" dangerouslySetInnerHTML={{ __html: renderMarkdown(esc, blk.text) }} />);
    } else if (blk.type === "steer") {
      const who = blk.attribution || { fromMcp: false, name: "你", nameEn: "You" };
      feedNodes.push(
        <div key={`st-${blk.key}-${index}`} className={`act-steer-msg ${who.fromMcp ? "from-mcp" : ""}`}>
          <div className="act-steer-head">
            <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconMarkup(who.fromMcp ? "link" : "user", 12) }} />
            <span>{who.fromMcp ? L(`${who.name} · 运行中纠偏`, `${who.nameEn} · Mid-run steer`) : L("你 · 运行中纠偏", "You · Mid-run steer")}</span>
          </div>
          <div className="act-steer-body">{blk.text}</div>
        </div>,
      );
    } else if (blk.type === "inspector") {
      feedNodes.push(
        <div key={`ins-${blk.key}-${index}`} className={`act-inspector ${blk.alert ? "alert" : ""}`}>
          <div className="act-inspector-head">
            <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconMarkup("shield", 13) }} />
            <span>{L("卡顿守门员 AI", "Stall Inspector AI")}</span>
            <span className={`tag ${blk.alert ? "amber" : "plain"}`} style={{ height: 18, fontSize: 10 }}>{blk.alert ? L("疑似卡顿 / 介入提醒", "Stall alert") : L("巡检结论", "Check-in")}</span>
          </div>
          <div className="act-inspector-body">{blk.summary}</div>
          {blk.detail ? <div className="act-inspector-detail">{blk.detail}</div> : null}
        </div>,
      );
    } else if (blk.type === "fallback") {
      feedNodes.push(
        fallbackChain.length ? (
          <details key={`fb-${blk.key}-${index}`} className="act-fallback">
            <summary className="act-fallback-summary">
              <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconMarkup("refresh", 13) }} />
              <span className="act-fallback-title">{blk.text}</span>
              <span className="act-fallback-chev" dangerouslySetInnerHTML={{ __html: iconMarkup("chevron", 12) }} />
            </summary>
            <div className="act-fallback-body">
              {fallbackChain.map((entry: any, idx: number) => {
                const from = fallbackModelNames(entry, current, "from");
                const to = fallbackModelNames(entry, current, "to");
                const stamp = formatHandoffAt(entry.at);
                return (
                  <div key={idx} className="act-fallback-row">
                    <div className="act-fallback-route">
                      <span className="truncate" title={from.raw}>{from.label}</span>
                      <span className="act-fallback-arrow">→</span>
                      <span className="truncate" title={to.raw}>{to.label}</span>
                    </div>
                    {entry.reason ? <div className="act-fallback-reason">{entry.reason}</div> : null}
                    <div className="act-fallback-meta">
                      {stamp ? <span className="mono">{stamp}</span> : null}
                      {entry.logPath ? <span className="mono truncate act-fallback-log" title={entry.logPath}>{entry.logPath}</span> : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </details>
        ) : (
          <div key={`fb-${blk.key}-${index}`} className="act-fallback act-fallback-static">
            <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconMarkup("refresh", 13) }} />
            <div className="act-fallback-main"><div>{blk.text}</div></div>
          </div>
        ),
      );
    } else if (blk.type === "notice") {
      feedNodes.push(<div key={`nt-${blk.key}-${index}`} className="act-notice"><span className="display-contents" dangerouslySetInnerHTML={{ __html: iconMarkup("zap", 12) }} /><span>{blk.text}</span></div>);
    } else if (blk.type === "error") {
      feedNodes.push(<div key={`er-${blk.key}-${index}`} className="act-error"><span className="display-contents" dangerouslySetInnerHTML={{ __html: iconMarkup("alert", 14) }} /><span>{blk.text}</span></div>);
    }
  });

  const { body: finalBody, footer: finalFooter } = splitAstandFooter(current?.finalText || "");
  const showFinal = Boolean(finalBody && finalBody !== lastProseText.trim());
  const errText = current?.error && !blocks.some((b: any) => b.type === "error" && b.text.includes(String(current.error).slice(0, 40)))
    ? formatErrorSnippet(current.error) : "";
  const diagnosticText = typeof current?.diagnostic === "string" ? current.diagnostic.trim() : "";
  const windowHint = streamWindowHint(current);
  const generatedChars = countGeneratedChars(current);
  const steerMode = !running ? "" : current?.engine === "codex" ? "native" : (current?.sessionId || current?.supportsSteer ? "soft" : "");
  const canSteer = Boolean(steerMode);
  const steerPlaceholder = canSteer
    ? L("输入补充指令或纠偏（回车发送）...", "Add an instruction or correction (Enter to send)…")
    : L("当前引擎没有可续跑的持久会话，无法运行中纠偏", "This engine has no resumable persistent session, so mid-run steering is unavailable");

  let streamBody: ReactNode;
  if (loading && (!job || job.jobId !== selectedJobId)) {
    streamBody = <div className="empty-state" style={{ padding: "48px 18px" }}>{L("正在加载执行流…", "Loading execution stream…")}</div>;
  } else if (error && (!job || job.jobId !== selectedJobId)) {
    streamBody = (
      <div className="empty-state" style={{ color: "var(--red)", padding: "48px 18px" }}>
        <div>{error}</div>
        <button type="button" className="btn xs" style={{ marginTop: 10 }} onClick={onRetry}>{L("重试", "Retry")}</button>
      </div>
    );
  } else {
    streamBody = (
      <div className="act-stream-inner">
        {windowHint ? (
          <div className="act-stream-hint">
            <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconMarkup("info", 12) }} />
            <span>{L(`仅显示最新 ${windowHint.shownChars} 字（共生成 ${windowHint.totalChars} 字）`, `Showing the latest ${windowHint.shownChars} of ${windowHint.totalChars} generated chars`)}</span>
          </div>
        ) : null}
        {promptText ? (
          <div className={`act-prompt ${promptExpanded || !promptLong ? "expanded" : "clamped"}`}>
            <div className="act-prompt-head">
              {upstream.label ? (
                <span className="act-source-ico" dangerouslySetInnerHTML={{ __html: clientSvg(upstream.iconKey, 14) }} />
              ) : <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconMarkup("user", 13) }} />}
              <span className="act-prompt-label">{upstream.label ? L(`${upstream.label} 派发指令`, `Prompt from ${upstream.label}`) : L("主 Agent 指令", "Lead agent prompt")}</span>
              {promptLong ? (
                <button type="button" className="link-btn" style={{ marginLeft: "auto" }} onClick={() => togglePrompt(selectedJobId)}>
                  {promptExpanded ? L("收起", "Collapse") : L("展开完整指令", "Expand prompt")}
                </button>
              ) : null}
            </div>
            <div className="act-prompt-body">{promptText}</div>
          </div>
        ) : null}
        <div className="act-feed">{feedNodes}</div>
        {errText ? (
          <div className="act-error">
            <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconMarkup("alert", 14) }} />
            <span>{errText}</span>
          </div>
        ) : null}
        {diagnosticText ? (
          <details className="act-diagnostic">
            <summary className="link-btn" style={{ cursor: "pointer" }}>{L("查看原始报错", "View raw error")}</summary>
            <pre className="act-diagnostic-body">{diagnosticText}</pre>
          </details>
        ) : null}
        {showFinal ? (
          <div className="act-final">
            <div className="act-final-head">
              <span className="act-engine-ico" title={engineLabel} dangerouslySetInnerHTML={{ __html: iconMarkup("spark", 16) }} />
              <span className={`act-role-meta ${role}`}>{roleLabel}</span>
              <span>{L("最终回复", "Final response")}</span>
              <button type="button" className="btn xs act-copy-final-inline" style={{ marginLeft: "auto" }} onClick={() => onCopyFinal(current.finalText)}>
                {L("复制回复", "Copy reply")}
              </button>
            </div>
            <div className="act-prose" dangerouslySetInnerHTML={{ __html: renderMarkdown(esc, finalBody) }} />
            {finalFooter ? <div className="act-final-foot mono">{finalFooter}</div> : null}
          </div>
        ) : finalFooter ? <div className="act-final-foot mono" style={{ marginTop: 4 }}>{finalFooter}</div> : null}
        {running ? (
          <div className="act-live-status">
            <span className="nav-dot" />
            <span>{L(`${roleLabel}正在执行中…`, `${roleLabel} is working…`)}</span>
            {current?.silentSec != null ? <span className="mono nums">{L(`静默 ${fmtDurationSec(current.silentSec)}`, `quiet ${fmtDurationSec(current.silentSec)}`)}</span> : null}
            <span className="mono nums act-live-chars">{L(`已生成 ${generatedChars} 字`, `${generatedChars} chars so far`)}</span>
          </div>
        ) : !feedNodes.length && !showFinal && !errText ? (
          <div className="empty-state" style={{ padding: "36px 12px" }}>{L("暂无步骤输出记录", "No execution steps recorded")}</div>
        ) : null}
      </div>
    );
  }

  return (
    <section className="act-pane">
      <div className="act-head">
        <div className="act-head-main">
          <div className="act-head-title-row">
            <EngineAvatar job={current} meta={meta} L={L} size={24} className="act-engine-ico-lg" />
            <h2 className="act-head-title truncate">{current?.title || selectedJobId}</h2>
          </div>
          <div className="act-head-meta">
            <span className={`act-role-meta ${role}`}>{roleLabel}</span>
            {channelName ? (
              <>
                <span className="sep">·</span>
                <span className="act-channel-pill truncate" title={`${L("渠道", "Channel")}: ${channelName}`}>{channelName}</span>
              </>
            ) : null}
            {modelName ? (
              <>
                <span className="sep">·</span>
                <span className="mono truncate act-head-model" title={modelTitle}>{modelName}</span>
              </>
            ) : null}
            {hitRate != null ? <><span className="sep">·</span><span className="act-cache-pill nums">{L("缓存", "Cache")} {Number(hitRate).toFixed(1)}%</span></> : null}
            {current?.elapsedSec != null ? <><span className="sep">·</span><span className="mono nums">{fmtDurationSec(current.elapsedSec)}</span></> : null}
            {running && current?.silentSec != null ? <><span className="sep">·</span><span>{L("静默", "Silent")} {fmtDurationSec(current.silentSec)}</span></> : null}
            {workspaceName ? <><span className="sep">·</span><span className="mono" title={workspacePath || ""}>{workspaceName}</span></> : null}
            {upstream.label ? (
              <>
                <span className="sep">·</span>
                <span className="act-upstream-ico-only inline" title={L(`来自 ${upstream.label}`, `From ${upstream.label}`)} dangerouslySetInnerHTML={{ __html: clientSvg(upstream.iconKey, 13) }} />
              </>
            ) : null}
          </div>
        </div>
        <div className="act-head-actions">
          <span className={`tag ${status.cls}`}>{status.label}{queued && queuePos ? ` · ${queuePos}` : ""}</span>
          {live ? (
            <button type="button" className="btn xs danger act-stop-btn" disabled={stopping} onClick={() => onStop(current.jobId || selectedJobId)}>
              <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconMarkup("stop", 13) }} /> {L("停止", "Stop")}
            </button>
          ) : null}
          {current?.finalText ? (
            <button type="button" className="btn xs act-copy-final" onClick={() => onCopyFinal(current.finalText)}>
              <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconMarkup("copy", 13) }} /> {L("复制回复", "Copy reply")}
            </button>
          ) : null}
        </div>
      </div>
      <div className="act-stream" ref={streamRef} onScroll={onScrollStream}>{streamBody}</div>
      {running ? (
        <div className="act-steer-bar">
          <div className={`act-composer ${canSteer ? "" : "disabled"}`}>
            <input
              className="act-composer-input"
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={steerDraft}
              disabled={!canSteer || steering}
              placeholder={steerPlaceholder}
              aria-label={L("运行中纠偏", "Mid-run steer")}
              onChange={(e) => onSteerDraftChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  if (canSteer && !steering && steerDraft.trim()) onSendSteer();
                }
              }}
            />
            <button
              type="button"
              className="act-composer-send"
              disabled={!canSteer || steering || !steerDraft.trim()}
              aria-label={steering ? L("发送中…", "Sending…") : L("发送", "Send")}
              title={steering ? L("发送中…", "Sending…") : L("发送", "Send")}
              onClick={() => onSendSteer()}
              dangerouslySetInnerHTML={{ __html: iconMarkup("arrowUp", 15) }}
            />
          </div>
        </div>
      ) : null}
      <button type="button" className="act-jump-btn" title={L("回到最新", "Jump to latest")} aria-label={L("回到最新", "Jump to latest")} onClick={onJumpBottom}>
        <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconMarkup("arrowDown", 16) }} />
      </button>
    </section>
  );
}
