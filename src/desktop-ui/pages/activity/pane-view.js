/**
 * A.stand v2 — "实时任务" right canvas (head + chat-stream execution feed).
 *
 * Renders the collapsible lead prompt, Markdown assistant prose, grouped collapsible
 * command steps, the live status bar with the generated-character counter and the
 * tail-window elision hint. All dynamic strings pass through `esc()`.
 */

import { normText, formatErrorSnippet, splitAstandFooter } from "./text-utils.js";
import { buildStreamBlocks } from "./stream-blocks.js";
import { jobProjectName, projectRootOf } from "./job-groups.js";
import { renderMarkdown } from "./markdown.js";
import { countGeneratedChars, streamWindowHint } from "./stream-signature.js";
import { renderEngineSwap, renderFallbackRows } from "./engine-swap.js";

function stepGroupSummary(ctx, group) {
  const { L, isEn } = ctx;
  const parts = [];
  if (group.counts.edit > 0) {
    parts.push(isEn() ? `Edited ${group.counts.edit} file${group.counts.edit > 1 ? "s" : ""}` : `编辑了 ${group.counts.edit} 个文件`);
  }
  if (group.counts.cmd > 0) {
    parts.push(isEn() ? `Ran ${group.counts.cmd} command${group.counts.cmd > 1 ? "s" : ""}` : `运行了 ${group.counts.cmd} 条命令`);
  }
  if (group.counts.read > 0) {
    parts.push(isEn() ? `Inspected ${group.counts.read} item${group.counts.read > 1 ? "s" : ""}` : `读取/检索 ${group.counts.read} 项`);
  }
  if (!parts.length) return L("执行步骤", "Steps");
  const joined = parts.join(" · ");
  return group.running ? `${joined}…` : joined;
}

function renderStepGroup(ctx, jobId, group) {
  const { esc, L, iconSvg, fmtDuration, view } = ctx;
  const fullKey = `${jobId}:${group.key}`;
  const open = view.expandedGroups.has(fullKey);
  const summary = stepGroupSummary(ctx, group);
  const hasError = group.items.some((x) => x.raw.exitCode != null && x.raw.exitCode !== 0);

  return `<div class="act-step-group ${open ? "open" : ""} ${group.running ? "running" : ""}">
      <button class="act-step-toggle" data-action="act-toggle-group" data-key="${esc(fullKey)}" aria-expanded="${open}">
        <span class="act-step-ico">${group.running ? iconSvg("refresh", 13) : iconSvg("terminal", 13)}</span>
        <span class="act-step-summary">${esc(summary)}</span>
        ${hasError ? `<span class="tag red" style="height:17px;font-size:10px">${esc(L("含异常退出", "non-zero"))}</span>` : ""}
        <span class="act-step-chev">${iconSvg("chevron", 13)}</span>
      </button>
      ${open
        ? `<div class="act-step-body">
            ${group.items
              .map(({ cls, raw, key }) => {
                const stepKey = `${jobId}:${key}`;
                const stepOpen = view.expandedSteps.has(stepKey);
                const label = raw.title || raw.summary || cls;
                const dur = raw.durationSec != null ? fmtDuration(Number(raw.durationSec) * 1000) : "";
                const badExit = raw.exitCode != null && raw.exitCode !== 0;
                const rawDetail = normText(raw.detail || "").trim();
                const detail = rawDetail === "{}" || rawDetail === "[]" || rawDetail === '""' ? "" : rawDetail;
                const iconName = cls === "edit" ? "edit" : cls === "cmd" ? "terminal" : "search";
                return `<div class="act-step-row ${badExit ? "fail" : ""}">
                  <button class="act-step-row-btn" data-action="act-toggle-step" data-key="${esc(stepKey)}" ${detail ? "" : "disabled"}>
                    <span class="act-step-row-ico">${iconSvg(iconName, 12)}</span>
                    <span class="act-step-cmd truncate">${esc(label)}</span>
                    ${dur ? `<span class="act-step-meta nums">${esc(dur)}</span>` : ""}
                    ${raw.exitCode != null ? `<span class="act-step-exit ${badExit ? "fail" : ""}">exit ${esc(raw.exitCode)}</span>` : ""}
                  </button>
                  ${stepOpen && detail ? `<pre class="act-step-detail">${esc(detail)}</pre>` : ""}
                </div>`;
              })
              .join("")}
          </div>`
        : ""}
    </div>`;
}

function renderHead(ctx, job, summary) {
  const { esc, L, iconSvg, clientIconSvg, roleName, statusTag, fmtElapsedSec, fmtPct, meta, view } = ctx;
  const role = job?.role === "hephaestus" ? "hephaestus" : "oracle";
  const statusJob = summary && summary.status !== "running" ? summary : job;
  const status = meta.isManualStop(statusJob)
    ? { ...statusTag(statusJob.status), label: L("已手动停止", "Stopped") }
    : statusTag(statusJob?.status || "running");
  const running = statusJob?.status === "running";
  const upstream = meta.resolveUpstream(job || summary);
  const { channel: channelName, model: modelName } = meta.resolveJobRoute(job || summary);
  const workspaceName = jobProjectName(job);
  const workspacePath = projectRootOf(job);
  const hitRate = job?.hitRate;

  // #31/§3 — the page already has exactly one <header> (the topbar); this panel head is a
  // visual row only, so it must not be a second semantic header.
  return `<div class="act-head">
      <div class="act-head-main">
        <div class="act-head-title-row">
          ${renderEngineSwap(ctx, job || summary, 24, "act-engine-ico-lg")}
          <h2 class="act-head-title truncate">${esc(job?.title || view.selectedJobId)}</h2>
        </div>
        <div class="act-head-meta">
          <span class="act-role-meta ${role}">${esc(roleName(role))}</span>
          ${channelName ? `<span class="sep">·</span><span class="act-channel-pill truncate" title="${esc(`${L("渠道", "Channel")}: ${channelName}`)}">${esc(channelName)}</span>` : ""}
          ${modelName ? `<span class="sep">·</span><span class="mono truncate" title="${esc(modelName)}">${esc(modelName)}</span>` : ""}
          ${hitRate != null ? `<span class="sep">·</span><span class="act-cache-pill nums">${esc(L("缓存", "Cache"))} ${esc(fmtPct(hitRate, 1))}</span>` : ""}
          ${job?.elapsedSec != null ? `<span class="sep">·</span><span class="mono nums">${esc(fmtElapsedSec(job.elapsedSec))}</span>` : ""}
          ${running && job?.silentSec != null ? `<span class="sep">·</span><span>${esc(L("静默", "Silent"))} ${esc(fmtElapsedSec(job.silentSec))}</span>` : ""}
          ${workspaceName ? `<span class="sep">·</span><span class="mono" title="${esc(workspacePath || "")}">${esc(workspaceName)}</span>` : ""}
          ${upstream.label
            ? `<span class="sep">·</span><span class="act-upstream-ico-only inline" title="${esc(L(`来自 ${upstream.label}`, `From ${upstream.label}`))}">${clientIconSvg(upstream.iconKey, 13)}</span>`
            : ""}
        </div>
      </div>
      <div class="act-head-actions">
        <span class="tag ${status.cls}">${esc(status.label)}</span>
        ${running ? `<button class="btn xs danger" data-action="stop-job" data-job="${esc(view.selectedJobId)}">${iconSvg("stop")} ${esc(L("停止", "Stop"))}</button>` : ""}
        ${job?.finalText ? `<button class="btn xs" data-action="act-copy-final">${iconSvg("copy")} ${esc(L("复制回复", "Copy reply"))}</button>` : ""}
      </div>
    </div>`;
}

/**
 * #22 — the gray fallback strip is now an expandable handoff ledger: from model →
 * to model, switch reason, timestamp and the raw log file path.
 */
function renderFallbackBlock(ctx, job, blk) {
  const { esc, L, iconSvg } = ctx;
  const chain = ctx.meta.resolveEngineSwap(job)?.chain || [];
  const rows = renderFallbackRows(ctx, chain, blk.detail);
  if (!rows) {
    return `<div class="act-fallback act-fallback-static">
        ${iconSvg("refresh", 13)}
        <div class="act-fallback-main"><div>${esc(blk.text)}</div></div>
      </div>`;
  }
  return `<details class="act-fallback">
      <summary class="act-fallback-summary">
        ${iconSvg("refresh", 13)}
        <span class="act-fallback-title">${esc(blk.text)}</span>
        <span class="act-fallback-chev">${iconSvg("chevron", 12)}</span>
      </summary>
      <div class="act-fallback-body">${rows}</div>
    </details>`;
}

function renderFeed(ctx, job, running) {
  const { esc, L, iconSvg, clientIconSvg, roleName, meta, view } = ctx;
  const role = job?.role === "hephaestus" ? "hephaestus" : "oracle";
  const upstream = meta.resolveUpstream(job);
  const { eng } = meta.resolveJobRoute(job);

  const promptText = normText(job?.prompt || "").trim();
  const promptLong = promptText.length > 210 || promptText.split("\n").length > 3;
  const promptExpanded = view.expandedPrompts.has(view.selectedJobId);

  const promptCard = promptText
    ? `<div class="act-prompt ${promptExpanded || !promptLong ? "expanded" : "clamped"}">
            <div class="act-prompt-head">
              ${upstream.label ? `<span class="act-source-ico">${clientIconSvg(upstream.iconKey, 14)}</span>` : iconSvg("user", 13)}
              <span class="act-prompt-label">${esc(upstream.label ? L(`${upstream.label} 派发指令`, `Prompt from ${upstream.label}`) : L("主 Agent 指令", "Lead agent prompt"))}</span>
              ${promptLong
                ? `<button class="link-btn" style="margin-left:auto" data-action="act-toggle-prompt" data-job="${esc(view.selectedJobId)}">${esc(promptExpanded ? L("收起", "Collapse") : L("展开完整指令", "Expand prompt"))}</button>`
                : ""}
            </div>
            <div class="act-prompt-body">${esc(promptText)}</div>
          </div>`
    : "";

  const blocks = buildStreamBlocks(job?.activities || []);
  const feedParts = [];
  let lastProseText = "";

  for (const blk of blocks) {
    if (blk.type === "steps") {
      feedParts.push(renderStepGroup(ctx, view.selectedJobId, blk));
    } else if (blk.type === "thought") {
      const tKey = `${view.selectedJobId}:${blk.key}`;
      const open = view.expandedThoughts.has(tKey);
      feedParts.push(`<div class="act-thought ${open ? "open" : ""}">
            <button class="act-thought-btn" data-action="act-toggle-thought" data-key="${esc(tKey)}" aria-expanded="${open}">
              ${iconSvg("spark", 12)}
              <span>${esc(L("思考过程", "Reasoning"))}</span>
              <span class="act-step-chev">${iconSvg("chevron", 12)}</span>
            </button>
            ${open ? `<div class="act-thought-body">${esc(blk.text)}</div>` : ""}
          </div>`);
    } else if (blk.type === "prose") {
      lastProseText = blk.text;
      feedParts.push(`<div class="act-prose">${renderMarkdown(esc, blk.text)}</div>`);
    } else if (blk.type === "steer") {
      const who = blk.attribution || { fromMcp: false, name: "你", nameEn: "You" };
      const whoLabel = who.fromMcp
        ? L(`${who.name} · 运行中纠偏`, `${who.nameEn} · Mid-run steer`)
        : L("你 · 运行中纠偏", "You · Mid-run steer");
      feedParts.push(`<div class="act-steer-msg ${who.fromMcp ? "from-mcp" : ""}">
            <div class="act-steer-head">${iconSvg(who.fromMcp ? "link" : "user", 12)}<span>${esc(whoLabel)}</span></div>
            <div class="act-steer-body">${esc(blk.text)}</div>
          </div>`);
    } else if (blk.type === "inspector") {
      feedParts.push(`<div class="act-inspector ${blk.alert ? "alert" : ""}">
            <div class="act-inspector-head">
              ${iconSvg("shield", 13)}
              <span>${esc(L("卡顿守门员 AI", "Stall Inspector AI"))}</span>
              <span class="tag ${blk.alert ? "amber" : "plain"}" style="height:18px;font-size:10px">${esc(blk.alert ? L("疑似卡顿 / 介入提醒", "Stall alert") : L("巡检结论", "Check-in"))}</span>
            </div>
            <div class="act-inspector-body">${esc(blk.summary)}</div>
            ${blk.detail ? `<div class="act-inspector-detail">${esc(blk.detail)}</div>` : ""}
          </div>`);
    } else if (blk.type === "fallback") {
      feedParts.push(renderFallbackBlock(ctx, job, blk));
    } else if (blk.type === "notice") {
      feedParts.push(`<div class="act-notice">${iconSvg("zap", 12)}<span>${esc(blk.text)}</span></div>`);
    } else if (blk.type === "error") {
      feedParts.push(`<div class="act-error">${iconSvg("alert", 14)}<span>${esc(blk.text)}</span></div>`);
    }
  }

  const { body: finalBody, footer: finalFooter } = splitAstandFooter(job?.finalText || "");
  const showFinal = Boolean(finalBody && finalBody !== lastProseText.trim());

  const finalHtml = showFinal
    ? `<div class="act-final">
            <div class="act-final-head">
              <span class="act-engine-ico" title="${esc(eng.label)}">${typeof engineIconSvg === "function" ? engineIconSvg(eng.id, 16) : ""}</span>
              <span class="act-role-meta ${role}">${esc(roleName(role))}</span>
              <span>${esc(L("最终回复", "Final response"))}</span>
            </div>
            <div class="act-prose">${renderMarkdown(esc, finalBody)}</div>
            ${finalFooter ? `<div class="act-final-foot mono">${esc(finalFooter)}</div>` : ""}
          </div>`
    : finalFooter
    ? `<div class="act-final-foot mono" style="margin-top:4px">${esc(finalFooter)}</div>`
    : "";

  const errHtml =
    job?.error && !blocks.some((b) => b.type === "error" && b.text.includes(job.error.slice(0, 40)))
      ? `<div class="act-error">${iconSvg("alert", 14)}<span>${esc(formatErrorSnippet(job.error))}</span></div>`
      : "";

  // #42a — the already-redacted `diagnostic` projection (job-view) gets its entry on the
  // exception card: same toggle pattern as the cooldown "查看原始报错", no new log source.
  const diagnosticText = typeof job?.diagnostic === "string" ? job.diagnostic.trim() : "";
  const diagOpen = Boolean(view.expandedDiagnostics?.has?.(view.selectedJobId));
  const diagHtml = diagnosticText && (job?.status === "failed" || job?.status === "interrupted" || errHtml)
    ? `<div class="act-diagnostic">
        <button class="link-btn" data-action="act-toggle-diagnostic" data-job="${esc(view.selectedJobId)}" aria-expanded="${diagOpen}">${esc(diagOpen ? L("收起原始报错", "Hide raw error") : L("查看原始报错", "View raw error"))}</button>
        ${diagOpen ? `<pre class="act-diagnostic-body">${esc(diagnosticText)}</pre>` : ""}
      </div>`
    : "";

  const windowHint = streamWindowHint(job);
  const hintHtml = windowHint
    ? `<div class="act-stream-hint">${iconSvg("info", 12)}<span>${esc(
        L(
          `仅显示最新 ${windowHint.shownChars} 字（共生成 ${windowHint.totalChars} 字）`,
          `Showing the latest ${windowHint.shownChars} of ${windowHint.totalChars} generated chars`
        )
      )}</span></div>`
    : "";

  const generatedChars = countGeneratedChars(job);
  const liveFooter = running
    ? `<div class="act-live-status">
            <span class="nav-dot"></span>
            <span>${esc(L(`${roleName(role)}正在执行中…`, `${roleName(role)} is working…`))}</span>
            ${job?.silentSec != null ? `<span class="mono nums">${esc(L(`静默 ${fmtElapsedSecSafe(ctx, job.silentSec)}`, `quiet ${fmtElapsedSecSafe(ctx, job.silentSec)}`))}</span>` : ""}
            <span class="mono nums act-live-chars">${esc(L(`已生成 ${generatedChars} 字`, `${generatedChars} chars so far`))}</span>
          </div>`
    : !feedParts.length && !finalHtml && !errHtml
    ? `<div class="empty-state" style="padding:36px 12px">${esc(L("暂无步骤输出记录", "No execution steps recorded"))}</div>`
    : "";

  return `<div class="act-stream-inner">
        ${hintHtml}
        ${promptCard}
        <div class="act-feed">${feedParts.join("")}</div>
        ${errHtml}
        ${diagHtml}
        ${finalHtml}
        ${liveFooter}
      </div>`;
}

function fmtElapsedSecSafe(ctx, sec) {
  return typeof ctx.fmtElapsedSec === "function" ? ctx.fmtElapsedSec(sec) : `${sec}s`;
}

export function renderPane(ctx, { summary, job }) {
  const { esc, L, iconSvg, view } = ctx;

  if (!view.selectedJobId) {
    return `<section class="act-pane act-pane-empty">
        <div class="empty-state">
          <div class="empty-icon">${iconSvg("activity", 18)}</div>
          <div style="font-size:13.5px;font-weight:620;color:var(--ink);margin-bottom:4px">${esc(L("选择一个任务查看执行过程", "Select a job to inspect"))}</div>
          <div style="max-width:360px;margin:0 auto">${esc(L("右侧会以聊天室流式视图展示子 Agent 的思考、命令折叠组与最终回复。", "The right canvas streams the subagent's prose, collapsible command groups, and final response."))}</div>
        </div>
      </section>`;
  }

  const statusJob = summary && summary.status !== "running" ? summary : job;
  const running = statusJob?.status === "running";

  let streamBody = "";
  if (view.loading && !view.detail) {
    streamBody = `<div class="empty-state" style="padding:48px 18px">${esc(L("正在加载执行流…", "Loading execution stream…"))}</div>`;
  } else if (view.error && !view.detail) {
    streamBody = `<div class="empty-state" style="color:var(--red);padding:48px 18px">${esc(view.error)}</div>`;
  } else {
    streamBody = renderFeed(ctx, job, running);
  }

  // Codex steers natively inside the live turn; every other persistent-session engine is
  // soft-steered: the running turn is gracefully interrupted and resumes on the same session.
  const steerMode = !running
    ? ""
    : job?.engine === "codex"
      ? "native"
      : (job?.sessionId || job?.supportsSteer ? "soft" : "");
  const canSteer = Boolean(steerMode);
  const steerPlaceholder = canSteer
    ? L("输入补充指令或纠偏（回车发送）...", "Add an instruction or correction (Enter to send)…")
    : L("当前引擎没有可续跑的持久会话，无法运行中纠偏", "This engine has no resumable persistent session, so mid-run steering is unavailable");
  const steerSendLabel = view.steering ? L("发送中…", "Sending…") : L("发送", "Send");
  // Codex-style centered floating capsule composer (no left mode badge).
  const steerBar = running
    ? `<div class="act-steer-bar">
          <div class="act-composer ${canSteer ? "" : "disabled"}">
            <input class="act-composer-input" type="text" autocomplete="off" spellcheck="false" data-act-field="steer" data-focus-key="act-steer-input" placeholder="${esc(steerPlaceholder)}" value="${esc(view.steerDraft)}" aria-label="${esc(L("运行中纠偏", "Mid-run steer"))}" ${canSteer && !view.steering ? "" : "disabled"} />
            <button class="act-composer-send" data-action="act-send-steer" data-job="${esc(view.selectedJobId)}" title="${esc(steerSendLabel)}" aria-label="${esc(steerSendLabel)}" ${canSteer && !view.steering && view.steerDraft.trim() ? "" : "disabled"}>
              ${iconSvg("arrowUp", 15)}
            </button>
          </div>
        </div>`
    : "";

  return `<section class="act-pane">
      ${renderHead(ctx, job, summary)}
      <div class="act-stream" data-act-stream="1">${streamBody}</div>
      ${steerBar}
      <button class="act-jump-btn" data-act-jump="1" data-action="act-jump-bottom" title="${esc(L("回到最新", "Jump to latest"))}" aria-label="${esc(L("回到最新", "Jump to latest"))}">
        ${iconSvg("arrowDown", 16)}
      </button>
    </section>`;
}
