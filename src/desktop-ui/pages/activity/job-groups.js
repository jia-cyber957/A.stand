/**
 * A.stand v2 — "实时任务" objective auto-grouping (pool A #16).
 *
 * Groups the job rail by normalised project directory + upstream source using only
 * metadata the daemon already reports — no AI tokens, no manual tagging. Pure
 * functions with no DOM/host dependency so the rules are unit-testable in Node.
 */

import { normalizeCwd, basenameOf } from "./text-utils.js";

/** Pinned "running" area shows this many cards before folding the rest. */
export const PINNED_RUNNING_MAX = 4;
/** Total groups expanded by default (running groups always count toward it). */
export const DEFAULT_EXPANDED_GROUPS = 3;
/** Finished jobs shown per expanded group before folding into "展开其余 N 条". */
export const HISTORY_PREVIEW_MAX = 3;

function toTs(value) {
  if (value == null) return 0;
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return n;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Most recent activity timestamp known for a job summary. */
export function jobActivityTs(job) {
  return Math.max(toTs(job?.lastActivityAt), toTs(job?.finishedAt), toTs(job?.startedAt));
}

/**
 * Project root a job belongs to.
 *
 * Worktree jobs run inside `<repo>/.worktrees/<jobId>`-style folders, so grouping on
 * `job.cwd` would file them under a per-job folder name (`job_6831e2ef`). The daemon
 * reports the original project root as `originCwd` (with `worktree.repoRoot` as the
 * older fallback), so both the group key and the displayed project name resolve to the
 * real project and a worktree task always lands beside its normal siblings.
 */
export function projectRootOf(job) {
  return normalizeCwd(job?.originCwd || job?.worktree?.repoRoot || job?.cwd || "");
}

/** Display name of the project a job belongs to (never the worktree folder name). */
export function jobProjectName(job) {
  return basenameOf(projectRootOf(job));
}

/** Stable upstream identity used inside the group key. */
export function upstreamGroupKey(job, upstream) {  const c = job?.client && typeof job.client === "object" ? job.client : null;
  const raw =
    c?.clientId ||
    job?.clientId ||
    c?.clientLabel ||
    job?.upstreamClientLabel ||
    upstream?.label ||
    upstream?.iconKey ||
    "generic";
  return String(raw).trim().toLowerCase() || "generic";
}

/**
 * @param {Array} jobs newest-first or any order; running jobs are separated internally
 * @param {(job) => {label: string, iconKey: string}} resolveUpstream
 */
export function buildJobGroups(jobs, resolveUpstream) {
  const map = new Map();
  for (const job of jobs || []) {
    if (!job || !job.jobId) continue;
    const cwd = projectRootOf(job);
    const upstream = typeof resolveUpstream === "function" ? resolveUpstream(job) : { label: "", iconKey: "generic" };
    const upKey = upstreamGroupKey(job, upstream);
    const key = `${cwd || "(no-cwd)"}::${upKey}`;
    let group = map.get(key);
    if (!group) {
      group = {
        key,
        cwd,
        name: basenameOf(cwd),
        upstream: { label: upstream?.label || "", iconKey: upstream?.iconKey || "generic", key: upKey },
        running: [],
        history: [],
        latestTs: 0,
      };
      map.set(key, group);
    }
    const ts = jobActivityTs(job);
    if (ts > group.latestTs) group.latestTs = ts;
    if (job.status === "running") group.running.push(job);
    else group.history.push(job);
  }

  const groups = [...map.values()];
  for (const g of groups) {
    g.running.sort((a, b) => jobActivityTs(b) - jobActivityTs(a));
    g.history.sort((a, b) => jobActivityTs(b) - jobActivityTs(a));
    g.jobs = [...g.running, ...g.history];
    g.total = g.jobs.length;
    g.runningCount = g.running.length;
    g.hasRunning = g.runningCount > 0;
  }
  // Dynamic bubbling: newest activity first, running groups win ties.
  groups.sort(
    (a, b) => b.latestTs - a.latestTs || b.runningCount - a.runningCount || a.key.localeCompare(b.key)
  );
  return groups;
}

/**
 * Default expansion: every group holding a running job is open, and the remaining
 * budget is filled with the newest idle groups up to `DEFAULT_EXPANDED_GROUPS`.
 * The group of the selected job stays open; explicit user choices win over both.
 *
 * @param {Array} groups output of buildJobGroups (already newest-first)
 * @param {{selectedJobId?: string, userState?: Map<string, "open"|"closed">}} opts
 */
export function decideExpandedGroups(groups, { selectedJobId = "", userState = null } = {}) {
  const open = new Set();
  for (const g of groups) {
    if (g.hasRunning) open.add(g.key);
  }
  let budget = DEFAULT_EXPANDED_GROUPS - open.size;
  if (budget > 0) {
    for (const g of groups) {
      if (budget <= 0) break;
      if (open.has(g.key)) continue;
      open.add(g.key);
      budget -= 1;
    }
  }
  if (selectedJobId) {
    const owner = groups.find((g) => g.jobs.some((j) => j.jobId === selectedJobId));
    if (owner) open.add(owner.key);
  }
  if (userState) {
    for (const [key, state] of userState.entries()) {
      if (state === "open") open.add(key);
      else if (state === "closed") open.delete(key);
    }
  }
  return open;
}

export function findGroupKeyForJob(groups, jobId) {
  if (!jobId) return "";
  const owner = (groups || []).find((g) => g.jobs.some((j) => j.jobId === jobId));
  return owner ? owner.key : "";
}

/** Pinned running area: first N cards plus the folded remainder. */
export function splitPinnedRunning(running, expanded = false) {
  const list = Array.isArray(running) ? running : [];
  if (expanded || list.length <= PINNED_RUNNING_MAX) return { shown: list, hidden: [] };
  return { shown: list.slice(0, PINNED_RUNNING_MAX), hidden: list.slice(PINNED_RUNNING_MAX) };
}

/** Finished jobs of one group: newest `HISTORY_PREVIEW_MAX` plus the folded remainder. */
export function splitGroupHistory(group, expanded = false) {
  const history = Array.isArray(group?.history) ? group.history : [];
  if (expanded || history.length <= HISTORY_PREVIEW_MAX) return { shown: history, hidden: [] };
  return { shown: history.slice(0, HISTORY_PREVIEW_MAX), hidden: history.slice(HISTORY_PREVIEW_MAX) };
}
