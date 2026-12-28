/**
 * Pool A #16 — "实时任务" grouping / sticky rail / stream-dedupe unit tests.
 *
 * Pure Node, no daemon, no DOM: covers the objective auto-grouping rules, the
 * pinned-running fold, the sticky group header markup, the content-signature
 * dedupe fix for fixed-length tail windows, and the relaxed recent-job window.
 *
 * Usage: node scripts/test-activity-groups.mjs
 */

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { normalizeCwd, contentSignature } from "../src/desktop-ui/pages/activity/text-utils.js";
import {
  buildJobGroups,
  decideExpandedGroups,
  jobProjectName,
  projectRootOf,
  splitGroupHistory,
  splitPinnedRunning,
  PINNED_RUNNING_MAX,
  DEFAULT_EXPANDED_GROUPS,
  HISTORY_PREVIEW_MAX,
} from "../src/desktop-ui/pages/activity/job-groups.js";
import { steerAttribution } from "../src/desktop-ui/pages/activity/stream-blocks.js";
import {
  computeDetailSignature,
  countGeneratedChars,
  streamWindowHint,
} from "../src/desktop-ui/pages/activity/stream-signature.js";
import { renderRail } from "../src/desktop-ui/pages/activity/rail-view.js";
import { resolveRecentLimit, RECENT_JOBS_MIN_LIMIT, RECENT_JOBS_MAX_LIMIT } from "../src/core/orchestrator/job-view.mjs";
import { handleLazyState } from "../src/daemon/routes/lazy-state.mjs";
import { createSnapshotCache } from "../src/daemon/state-snapshot.mjs";
import { handleStateAndJobs } from "../src/daemon/routes/state-and-jobs.mjs";

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const upstream = (job) => ({ label: job.client?.clientLabel || "", iconKey: job.client?.iconKey || "generic" });

function job(overrides = {}) {
  return {
    jobId: overrides.jobId || "job_1",
    status: "done",
    startedAt: 1_000,
    finishedAt: 2_000,
    cwd: "C:\\Users\\alice\\proj",
    client: { clientId: "cli_1", clientLabel: "Cursor", iconKey: "cursor" },
    ...overrides,
  };
}

/* ------------------------------ cwd normalisation ------------------------------ */

test("normalizeCwd unifies separators, trailing slashes and drive-letter case", () => {
  assert.equal(normalizeCwd("c:\\Users\\alice\\proj"), "C:\\Users\\alice\\proj");
  assert.equal(normalizeCwd("C:/Users/alice/proj/"), "C:\\Users\\alice\\proj");
  assert.equal(normalizeCwd("C:\\Users\\alice\\proj\\\\"), "C:\\Users\\alice\\proj");
  assert.equal(normalizeCwd("c:/"), "C:\\");
  assert.equal(normalizeCwd("  "), "");
  // UNC prefixes survive the duplicate-separator collapse.
  assert.equal(normalizeCwd("\\\\server\\share\\proj"), "\\\\server\\share\\proj");
});

/* --------------------------------- grouping ---------------------------------- */

test("buildJobGroups merges equivalent project paths and splits by upstream", () => {
  const groups = buildJobGroups(
    [
      job({ jobId: "a", cwd: "c:\\Users\\alice\\proj" }),
      job({ jobId: "b", cwd: "C:/Users/alice/proj/", client: { clientId: "cli_1", clientLabel: "Cursor" } }),
      job({ jobId: "c", client: { clientId: "cli_2", clientLabel: "Warp" } }),
      job({ jobId: "d", cwd: "D:\\other" }),
    ],
    upstream
  );
  assert.equal(groups.length, 3);
  const cursorProj = groups.find((g) => g.cwd === "C:\\Users\\alice\\proj" && g.upstream.key === "cli_1");
  assert.ok(cursorProj, "same directory + same upstream must collapse into one group");
  assert.equal(cursorProj.total, 2);
});

test("buildJobGroups bubbles running jobs to the top of their group and sorts groups by recency", () => {
  const groups = buildJobGroups(
    [
      job({ jobId: "old", finishedAt: 5_000, cwd: "C:\\p1" }),
      job({ jobId: "run", status: "running", startedAt: 9_000, cwd: "C:\\p1" }),
      job({ jobId: "newest", finishedAt: 20_000, cwd: "C:\\p2" }),
    ],
    upstream
  );
  assert.equal(groups[0].cwd, "C:\\p2", "newest activity group first");
  const p1 = groups.find((g) => g.cwd === "C:\\p1");
  assert.equal(p1.running.length, 1);
  assert.equal(p1.jobs[0].jobId, "run", "running job pinned inside its group");
  assert.equal(p1.hasRunning, true);
});

test("decideExpandedGroups opens every running group and fills up to the default", () => {  const groups = buildJobGroups(
    [
      job({ jobId: "r1", status: "running", startedAt: 9_000, cwd: "C:\\p1" }),
      job({ jobId: "r2", status: "running", startedAt: 9_500, cwd: "C:\\p2" }),
      job({ jobId: "h1", finishedAt: 8_000, cwd: "C:\\p3" }),
      job({ jobId: "h2", finishedAt: 7_000, cwd: "C:\\p4" }),
      job({ jobId: "h3", finishedAt: 6_000, cwd: "C:\\p5" }),
    ],
    upstream
  );
  const open = decideExpandedGroups(groups, {});
  assert.equal(open.size, DEFAULT_EXPANDED_GROUPS);
  assert.ok(open.has(groups[0].key) && open.has(groups[1].key), "running groups always open");
  assert.ok(open.has(groups[2].key), "budget filled with the newest idle group");
  assert.ok(!open.has(groups[3].key), "4th group stays collapsed");
});

test("decideExpandedGroups honours explicit user state and the selected job", () => {
  const groups = buildJobGroups(
    [
      job({ jobId: "a", finishedAt: 9_000, cwd: "C:\\p1" }),
      job({ jobId: "b", finishedAt: 8_000, cwd: "C:\\p2" }),
      job({ jobId: "c", finishedAt: 7_000, cwd: "C:\\p3" }),
      job({ jobId: "d", finishedAt: 6_000, cwd: "C:\\p4" }),
    ],
    upstream
  );
  const userState = new Map([[groups[0].key, "closed"]]);
  const open = decideExpandedGroups(groups, { selectedJobId: "d", userState });
  assert.ok(!open.has(groups[0].key), "explicit collapse wins");
  assert.ok(open.has(groups[3].key), "group of the selected job stays open");
});

/* --------------------------- worktree origin grouping -------------------------- */

test("projectRootOf prefers originCwd, then worktree.repoRoot, then cwd", () => {
  assert.equal(projectRootOf(job({ cwd: "C:\\proj\\.worktrees\\job_6831e2ef", originCwd: "C:\\proj" })), "C:\\proj");
  assert.equal(projectRootOf(job({ cwd: "C:\\proj\\.worktrees\\job_1", worktree: { repoRoot: "c:/proj/" } })), "C:\\proj");
  assert.equal(projectRootOf(job({ cwd: "C:\\proj" })), "C:\\proj");
  assert.equal(projectRootOf({}), "");
});

test("buildJobGroups files a worktree job under its original project, never the job folder", () => {
  const groups = buildJobGroups(
    [
      job({ jobId: "plain", cwd: "C:\\Users\\alice\\proj", finishedAt: 3_000 }),
      job({
        jobId: "wt",
        status: "running",
        startedAt: 9_000,
        cwd: "C:\\Users\\alice\\proj\\.worktrees\\job_6831e2ef",
        originCwd: "C:\\Users\\alice\\proj",
        worktree: { repoRoot: "C:\\Users\\alice\\proj" },
      }),
    ],
    upstream
  );
  assert.equal(groups.length, 1, "worktree and normal job of one project share a group");
  assert.equal(groups[0].cwd, "C:\\Users\\alice\\proj");
  assert.equal(groups[0].name, "proj");
  assert.doesNotMatch(groups[0].name, /job_6831e2ef/);
  assert.equal(groups[0].total, 2);
  assert.equal(groups[0].running[0].jobId, "wt");
  assert.equal(jobProjectName({ cwd: "C:\\p\\.worktrees\\job_6831e2ef", originCwd: "C:\\p" }), "p");
});

test("renderRail shows the project root on worktree cards", () => {
  const view = { filter: "all", selectedJobId: "", groupState: new Map(), expandedGroupHistory: new Set(), runningExpanded: false, historyLoading: false, historyError: "", historyExhausted: false };
  const html = renderRail(railCtx(view), {
    running: [job({ jobId: "wt", status: "running", cwd: "C:\\proj\\.worktrees\\job_6831e2ef", originCwd: "C:\\proj" })],
    recent: [],
    interrupted: [],
  });
  assert.match(html, /act-item-project/);
  assert.match(html, />proj</, "card shows the real project name");
  assert.doesNotMatch(html, /job_6831e2ef/, "the worktree folder name never surfaces");
});

/* ------------------------------ steer attribution ----------------------------- */

test("steerAttribution labels only console steers as 你", () => {
  assert.deepEqual(steerAttribution({ steerSource: "ui" }), { fromMcp: false, name: "你", nameEn: "You" });
  assert.deepEqual(steerAttribution({}), { fromMcp: false, name: "你", nameEn: "You" });
  assert.deepEqual(steerAttribution({ steerSource: "ui", steerClientName: "Antigravity" }), { fromMcp: false, name: "你", nameEn: "You" });
});

test("steerAttribution names the upstream AI for MCP steers", () => {
  assert.deepEqual(steerAttribution({ steerSource: "mcp", steerClientName: "Antigravity" }), { fromMcp: true, name: "Antigravity", nameEn: "Antigravity" });
  assert.deepEqual(steerAttribution({ steerSource: "mcp" }), { fromMcp: true, name: "上游 AI", nameEn: "Upstream AI" });
  // Legacy activities that only carry the client name are still upstream, never the user.
  assert.deepEqual(steerAttribution({ steerClientName: "Antigravity" }), { fromMcp: true, name: "Antigravity", nameEn: "Antigravity" });
});

/* ---------------------------------- folding ---------------------------------- */

test("splitPinnedRunning folds beyond the pinned maximum", () => {
  const running = Array.from({ length: 7 }, (_, i) => job({ jobId: `r${i}`, status: "running" }));
  const folded = splitPinnedRunning(running, false);
  assert.equal(folded.shown.length, PINNED_RUNNING_MAX);
  assert.equal(folded.hidden.length, 3);
  const expanded = splitPinnedRunning(running, true);
  assert.equal(expanded.shown.length, 7);
  assert.equal(expanded.hidden.length, 0);
});

test("splitGroupHistory keeps the newest three and folds the rest", () => {
  const group = buildJobGroups(
    Array.from({ length: 40 }, (_, i) => job({ jobId: `h${i}`, finishedAt: 1_000 + i, cwd: "C:\\p1" })),
    upstream
  )[0];
  const folded = splitGroupHistory(group, false);
  assert.equal(folded.shown.length, HISTORY_PREVIEW_MAX);
  assert.equal(folded.hidden.length, 40 - HISTORY_PREVIEW_MAX);
  assert.equal(folded.shown[0].jobId, "h39", "newest first");
  const expanded = splitGroupHistory(group, true);
  assert.equal(expanded.shown.length, 40);
});

/* --------------------------- stream dedupe (bug fix) --------------------------- */

test("computeDetailSignature changes when a fixed-length tail window scrolls", () => {
  const window = 4000;
  const first = "A".repeat(window);
  const scrolled = `${"A".repeat(window - 1)}B`; // tail window advanced by one char
  const rewritten = `B${"A".repeat(window - 1)}`; // same length, different content
  assert.equal(first.length, scrolled.length, "precondition: identical lengths");
  assert.equal(first.length, rewritten.length, "precondition: identical lengths");
  const base = { jobId: "j", status: "running", activities: [{ id: 1, status: "running", kind: "output", detail: first }] };
  const sigA = computeDetailSignature(base);
  const sigTail = computeDetailSignature({ ...base, activities: [{ id: 1, status: "running", kind: "output", detail: scrolled }] });
  const sigHead = computeDetailSignature({ ...base, activities: [{ id: 1, status: "running", kind: "output", detail: rewritten }] });
  assert.notEqual(sigA, sigTail, "a scrolled tail window must not look frozen");
  assert.notEqual(sigA, sigHead, "same-length rewrites must be detected too");
  assert.equal(sigA, computeDetailSignature(base), "identical payload keeps the same signature");
});

test("contentSignature tracks content, not just length", () => {
  assert.notEqual(contentSignature("AAAA"), contentSignature("AAAB"));
  assert.equal(contentSignature("AAAA"), contentSignature("AAAA"));
  assert.equal(contentSignature(""), "0:0");
});

test("countGeneratedChars prefers the daemon counter and never invents one", () => {
  assert.equal(countGeneratedChars({ outputChars: 1234, finalText: "abc" }), 1234);
  const fallback = countGeneratedChars({ activities: [{ detail: "12345" }, { summary: "12" }], finalText: "abc" });
  assert.equal(fallback, 10);
});

test("streamWindowHint reports truncation only when the daemon says so", () => {
  assert.equal(streamWindowHint({ outputChars: 100, finalText: "x".repeat(100) }), null);
  assert.equal(streamWindowHint({ finalText: "x".repeat(10) }), null);
  const hint = streamWindowHint({ outputChars: 9000, finalText: "x".repeat(4000) });
  assert.deepEqual(hint, { totalChars: 9000, shownChars: 4000 });
});

/* ------------------------------ rail markup ---------------------------------- */

function railCtx(view) {
  const L = (zh) => zh;
  return {
    esc: (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;"),
    L,
    isEn: () => false,
    iconSvg: () => "",
    clientIconSvg: () => "",
    engineIconSvg: () => "",
    roleName: (r) => r,
    statusTag: () => ({ cls: "tag-done", label: "done" }),
    fmtElapsedSec: () => "1s",
    fmtRelative: () => "just now",
    getState: () => ({ settings: { retentionDays: 30 } }),
    meta: {
      isManualStop: () => false,
      resolveUpstream: upstream,
      resolveJobRoute: (j) => ({ eng: { id: "codex", label: "Codex" }, channel: "ch", model: "m" }),
      resolveJobEngine: () => ({ id: "codex", label: "Codex" }),
    },
    view,
  };
}

test("renderRail emits sticky group headers with chevrons and no extra collapse button", () => {
  const running = Array.from({ length: 6 }, (_, i) => job({ jobId: `r${i}`, status: "running", startedAt: 9_000 + i, cwd: "C:\\p1" }));
  const recent = [
    ...Array.from({ length: 5 }, (_, i) => job({ jobId: `h${i}`, finishedAt: 9_000 - i, cwd: "C:\\p2" })),
    job({ jobId: "h5", finishedAt: 8_000, cwd: "C:\\p3" }),
    job({ jobId: "h6", finishedAt: 7_000, cwd: "C:\\p4" }),
  ];
  const view = { filter: "all", selectedJobId: "", groupState: new Map(), expandedGroupHistory: new Set(), runningExpanded: false, historyLoading: false, historyError: "", historyExhausted: false };
  const html = renderRail(railCtx(view), { running, recent, interrupted: [] });

  assert.match(html, /data-act-group=/, "group headers carry their anchor key");
  assert.match(html, /class="act-group-head"/, "sticky header class present");
  assert.match(html, /▾/, "open groups show the collapse chevron");
  assert.match(html, /▸/, "collapsed groups show the expand chevron");
  assert.match(html, /act-group-block collapsed/, "groups beyond the default stay collapsed");
  assert.doesNotMatch(html, /收起当前组/, "no redundant collapse text button");
  assert.match(html, /展开其余 2 个运行中 ▾/, "running overflow folded behind one button");
  assert.match(html, /展开其余 2 条 ▾/, "group history folded behind one button");
  assert.match(html, /act-foot-more/, "load-more-history affordance present");
});

test("renderRail keeps the engine avatar, route, role and status dot on every card", () => {
  const view = { filter: "all", selectedJobId: "", groupState: new Map(), expandedGroupHistory: new Set(), runningExpanded: false, historyLoading: false, historyError: "", historyExhausted: false };
  const html = renderRail(railCtx(view), { running: [job({ jobId: "r1", status: "running" })], recent: [], interrupted: [] });
  for (const cls of ["act-engine-ico", "act-role-meta", "act-item-route", "act-live-dot", "act-item-project"]) {
    assert.match(html, new RegExp(cls), `card must keep ${cls}`);
  }
});

/* ---------------------------- recent-job window ------------------------------ */

test("resolveRecentLimit lifts the legacy 30-row cap and clamps the ceiling", () => {
  assert.equal(resolveRecentLimit(30), RECENT_JOBS_MIN_LIMIT);
  assert.equal(resolveRecentLimit(undefined), RECENT_JOBS_MIN_LIMIT);
  assert.equal(resolveRecentLimit("abc"), RECENT_JOBS_MIN_LIMIT);
  assert.equal(resolveRecentLimit(200), 200);
  assert.equal(resolveRecentLimit(200, 480), 480);
  assert.equal(resolveRecentLimit(999_999), RECENT_JOBS_MAX_LIMIT);
});

test("GET /api/jobs honors ?limit= per request without mutating shared state; #54 light state ignores pagination", async () => {
  const seen = [], orchestrator = {listRecentJobs: async n => {seen.push(n); return [];}};
  const ctx = {orchestrator, snapshotCache:createSnapshotCache(), buildStatePayload:async (...args)=>{
    assert.equal(args.length,2);return {ok:true,recentJobs:[]};
  }};
  const request = async (resource,query) => {
    const res = {setHeader(){},writeHead(status){this.code=status;},end(body){this.body=JSON.parse(body);}};
    const handler=resource==="state"?handleStateAndJobs:handleLazyState;
    assert.equal(await handler(ctx,{method:"GET",headers:{}},res,new URL("http://127.0.0.1/api/"+resource+query),["api",resource]),true);
    assert.equal(res.code,200);
    return res.body;
  };
  await request("state","?limit=240");
  assert.equal(seen.length,0);
  assert.equal((await request("jobs","?limit=240")).limit,240);
  assert.equal((await request("jobs","")).limit,RECENT_JOBS_MIN_LIMIT);
  assert.equal((await request("jobs","?limit=abc")).limit,RECENT_JOBS_MIN_LIMIT);
  assert.deepEqual(seen,[241,121,121]); // one extra row for hasMore
  assert.equal(orchestrator.recentJobsLimitOverride,undefined);
});

/* --------------------------------- runner ----------------------------------- */

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL  ${name}`);
    console.log(`      ${err && err.message ? err.message.split("\n").join("\n      ") : err}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed) process.exit(1);

// Keep the module path import side-effect free for bundlers.
export const __testFile = path.basename(fileURLToPath(import.meta.url));
