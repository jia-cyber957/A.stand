/**
 * Silent background cleanup of stale, clean dedicated worktrees inside `<dataDir>/worktrees/`.
 *
 * Safety contract:
 * - Only direct real subdirectories (never symlinks/junctions) of the canonical worktrees root
 *   whose basename matches a job-id-shaped name are considered.
 * - References are matched by canonical worktreeRoot/cwd, never by basename alone.
 * - Unknown/unreferenced directories, non-terminal jobs, resumable interrupted jobs, fresh
 *   worktrees, live in-memory jobs and actively leased worktrees are always left untouched.
 * - Deletion is delegated exclusively to `finalizeJobWorktree(..., { autoWip: false })`; dirty,
 *   unmerged or otherwise unverified worktrees remain in place for manual review.
 */
import fs from "node:fs";
import path from "node:path";
import { finalizeJobWorktree, isWorktreeLeased } from "../worktree.mjs";
import { canonicalPath, sameCanonicalPath } from "../worktree-links.mjs";
import { git, hasGitMarker } from "./git.mjs";

const WORKTREE_NAME_RE = /^[a-zA-Z0-9_-]{3,48}$/;
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const GIT_PRUNE_TIMEOUT_MS = 5000;
const MAX_GIT_REPOS = 32;
const CRASH_RECOVERY_ERROR = "Host/MCP exited while job was running";
const TERMINAL_STATUSES = new Set(["completed", "failed", "interrupted", "archived"]);
const SESSION_NON_TERMINAL_STATUSES = new Set(["running", "queued", "pending"]);
const STATUS_SUFFIX = ".status.json";

function pathKey(value) {
  const canonical = canonicalPath(value);
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function isSameOrDescendant(rootPath, targetPath) {
  const rootKey = pathKey(rootPath);
  const targetKey = pathKey(targetPath);
  return targetKey === rootKey || targetKey.startsWith(rootKey.endsWith(path.sep) ? rootKey : rootKey + path.sep);
}

function toTimestamp(value) {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : 0;
  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

function isSnapshotResumable(snapshot, orchestrator) {
  if (!snapshot || typeof snapshot !== "object") return false;
  if (snapshot.canResumeHandoff === true || snapshot.resumable === true) return true;
  if (typeof orchestrator?.canResumeHandoff === "function") {
    try { if (orchestrator.canResumeHandoff(snapshot)) return true; } catch {}
  }
  return snapshot.status === "interrupted" && snapshot.stopReason !== "manual_stop" && Boolean(
    (snapshot.hostInterrupted || snapshot.error === CRASH_RECOVERY_ERROR) &&
      snapshot.sessionId && snapshot.modelId && snapshot.cwd && snapshot.engine && !snapshot.resumedBy);
}

function isSnapshotTerminal(snapshot, orchestrator) {
  if (!snapshot || typeof snapshot !== "object") return false;
  if (snapshot.canResumeHandoff === true || snapshot.resumable === true) return false;
  if (typeof orchestrator?.canResumeHandoff === "function") {
    try { if (orchestrator.canResumeHandoff(snapshot)) return false; } catch {}
  }
  const status = snapshot.status;
  if (status === "completed" || status === "failed") return true;
  if (status === "interrupted") return !isSnapshotResumable(snapshot, orchestrator);
  return false;
}

function listManagedWorktreeCandidates(dataDir) {
  if (!dataDir) return { root: "", candidates: [] };
  const rootPath = path.join(path.resolve(dataDir), "worktrees");
  const rootStat = fs.lstatSync(rootPath, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { root: "", candidates: [] };
  const root = canonicalPath(rootPath);
  let names = [];
  try { names = fs.readdirSync(root); } catch { return { root, candidates: [] }; }
  const candidates = [];
  for (const name of names) {
    if (!WORKTREE_NAME_RE.test(name)) continue;
    const childPath = path.join(root, name);
    const stat = fs.lstatSync(childPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    const real = canonicalPath(childPath);
    if (pathKey(real) !== pathKey(childPath) || !isSameOrDescendant(root, real)) continue;
    if (path.dirname(real) !== root && pathKey(path.dirname(real)) !== pathKey(root)) continue;
    const realStat = fs.lstatSync(real, { throwIfNoEntry: false });
    if (!realStat || realStat.isSymbolicLink() || !realStat.isDirectory()) continue;
    candidates.push({
      name, dir: real, key: pathKey(real),
      references: [], snapshots: [], sessions: [], live: [],
    });
  }
  return { root, candidates };
}

function matchingCandidates(value, candidates) {
  const raw = String(value || "").trim();
  if (!raw || !candidates.length) return [];
  let canonical;
  try {
    canonical = canonicalPath(raw);
  } catch {
    return [];
  }
  return candidates.filter((candidate) => isSameOrDescendant(candidate.dir, canonical));
}

function addReference(candidate, ref) {
  candidate.references.push(ref);
  if (ref.kind === "snapshot") candidate.snapshots.push(ref);
  else if (ref.kind === "session") candidate.sessions.push(ref);
  else if (ref.kind === "live") candidate.live.push(ref);
}

function collectRepoRoot(value, repoRoots) {
  const raw = String(value || "").trim();
  if (!raw) return;
  try {
    const resolved = canonicalPath(raw);
    const key = pathKey(resolved);
    if (!repoRoots.has(key)) repoRoots.set(key, resolved);
  } catch {}
}

/**
 * Collect every managed worktree candidate plus every trusted reference to it across persisted
 * job snapshots, persisted sessions and live in-memory orchestrator jobs.
 */
export function collectWorktreeReferences({ store = null, orchestrator = null, dataDir = "" } = {}) {
  const resolvedDataDir = dataDir || store?.dataDir || "";
  const { root, candidates } = listManagedWorktreeCandidates(resolvedDataDir);
  const repoRoots = new Map();
  const snapshots = [];

  const jobsDir = resolvedDataDir ? path.join(path.resolve(resolvedDataDir), "jobs") : "";
  let statusNames = [];
  if (jobsDir) {
    try {
      statusNames = fs.readdirSync(jobsDir).filter((name) => name.endsWith(STATUS_SUFFIX)).sort();
    } catch {
      statusNames = [];
    }
  }

  for (const name of statusNames) {
    const id = name.slice(0, -STATUS_SUFFIX.length);
    if (!WORKTREE_NAME_RE.test(id)) continue;
    let snapshot;
    try {
      snapshot = JSON.parse(fs.readFileSync(path.join(jobsDir, name), "utf8"));
    } catch {
      continue;
    }
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) continue;
    if (snapshot.jobId !== id) continue;
    snapshots.push(snapshot);
    collectRepoRoot(snapshot.worktree?.repoRoot, repoRoots);
    const timestamp = Math.max(toTimestamp(snapshot.finishedAt), toTimestamp(snapshot.updatedAt));
    const terminal = isSnapshotTerminal(snapshot, orchestrator);
    const resumable = snapshot.status === "interrupted" && !terminal;
    const matched = new Set();
    for (const value of [snapshot.worktree?.worktreeRoot, snapshot.cwd]) {
      for (const candidate of matchingCandidates(value, candidates)) matched.add(candidate);
    }
    for (const candidate of matched) {
      addReference(candidate, {
        kind: "snapshot",
        jobId: id,
        status: snapshot.status,
        resumable,
        terminal,
        timestamp,
        worktree: snapshot.worktree && typeof snapshot.worktree === "object" ? snapshot.worktree : null,
        snapshot,
      });
    }
  }

  const sessionRecords = store?.sessions?.records;
  if (sessionRecords && typeof sessionRecords === "object") {
    for (const [sessionKey, record] of Object.entries(sessionRecords)) {
      if (!record || typeof record !== "object") continue;
      const matched = new Set();
      for (const value of [record.worktree?.worktreeRoot, record.cwd]) {
        for (const candidate of matchingCandidates(value, candidates)) matched.add(candidate);
      }
      if (!matched.size) continue;
      const timestamp = Math.max(toTimestamp(record.updatedAt), toTimestamp(record.createdAt));
      const status = String(record.status || "").toLowerCase();
      const resumable = record.canResumeHandoff === true;
      const terminal = !resumable && !SESSION_NON_TERMINAL_STATUSES.has(status);
      for (const candidate of matched) {
        addReference(candidate, {
          kind: "session",
          sessionKey,
          sessionId: record.sessionId || sessionKey,
          status,
          resumable,
          terminal,
          timestamp,
          worktree: record.worktree && typeof record.worktree === "object" ? record.worktree : null,
        });
      }
    }
  }

  const liveJobs = orchestrator?.jobs;
  let liveValues = [];
  if (liveJobs instanceof Map) liveValues = [...liveJobs.values()];
  else if (Array.isArray(liveJobs)) liveValues = liveJobs;
  else if (liveJobs && typeof liveJobs === "object") liveValues = Object.values(liveJobs);
  for (const job of liveValues) {
    if (!job || typeof job !== "object") continue;
    const matched = new Set();
    for (const value of [job.worktree?.worktreeRoot, job.cwd]) {
      for (const candidate of matchingCandidates(value, candidates)) matched.add(candidate);
    }
    for (const candidate of matched) {
      addReference(candidate, {
        kind: "live",
        jobId: String(job.jobId || ""),
        status: String(job.status || ""),
      });
    }
  }

  return {
    worktreesRoot: root,
    candidates,
    snapshots,
    repoRoots: [...repoRoots.values()],
  };
}

function hasActiveOrchestratorLease(root, orchestrator) {
  if (!root || !orchestrator) return false;
  for (const source of [orchestrator.activeWorktreeLeases, orchestrator.worktreeLeases]) {
    if (!source) continue;
    let values = [];
    if (source instanceof Map) values = [...source.keys(), ...source.values()];
    else if (source instanceof Set) values = [...source];
    else if (Array.isArray(source)) values = source;
    else if (typeof source === "object") values = Object.values(source);
    for (const value of values) {
      const candidatePath = typeof value === "string"
        ? value
        : value?.worktreeRoot || value?.dir || value?.path || value?.cwd || "";
      if (candidatePath && sameCanonicalPath(candidatePath, root)) return true;
    }
  }
  return false;
}

function referenceIsTerminal(ref, orchestrator) {
  if (ref?.kind === "live") return false;
  if (ref?.kind === "snapshot" || ref?.snapshot) {
    if (typeof ref.terminal === "boolean") return ref.terminal;
    return isSnapshotTerminal(ref.snapshot || ref, orchestrator);
  }
  if (ref?.kind === "session") {
    if (ref.resumable === true) return false;
    if (typeof ref.terminal === "boolean") return ref.terminal;
    return !SESSION_NON_TERMINAL_STATUSES.has(String(ref.status || "").toLowerCase());
  }
  return false;
}

/**
 * Decide whether one collected candidate may be handed to the worktree finalizer.
 */
export function isStaleWorktreeCandidate(candidate, {
  now = Date.now(),
  minAgeMs = DEFAULT_MIN_AGE_MS,
  orchestrator = null,
} = {}) {
  if (!candidate || typeof candidate !== "object") return false;
  const dir = String(candidate.dir || "");
  const name = String(candidate.name || (dir ? path.basename(dir) : ""));
  if (!dir || !WORKTREE_NAME_RE.test(name)) return false;
  if (Array.isArray(candidate.live) && candidate.live.length) return false;
  const references = Array.isArray(candidate.references) ? candidate.references : [];
  const snapshotRefs = references.filter((ref) => ref?.kind === "snapshot" || ref?.snapshot);
  if (!snapshotRefs.length) return false;
  if (references.some((ref) => !referenceIsTerminal(ref, orchestrator))) return false;

  let newest = 0;
  for (const ref of references) {
    if (ref?.kind === "live") return false;
    const timestamp = toTimestamp(ref?.timestamp);
    if (!(timestamp > 0)) return false;
    if (timestamp > newest) newest = timestamp;
  }
  if (!(newest > 0)) return false;
  const cutoff = Number(now) - Math.max(0, Number(minAgeMs) || 0);
  if (!(newest < cutoff)) return false;

  if (isWorktreeLeased(dir)) return false;
  if (hasActiveOrchestratorLease(dir, orchestrator)) return false;
  return true;
}

/**
 * Prune eligible stale worktrees through the existing safe finalizer and sweep stale Git admin
 * metadata for trusted repositories referenced by status snapshots.
 */
export function pruneStaleWorktrees({
  store = null,
  orchestrator = null,
  now = Date.now(),
  minAgeMs = DEFAULT_MIN_AGE_MS,
  gitPrune = true,
} = {}) {
  const summary = {
    checked: 0,
    cleaned: 0,
    retained: 0,
    skipped: 0,
    gitPruned: 0,
    gitPruneErrors: 0,
    results: [],
  };
  const dataDir = store?.dataDir || "";
  if (!dataDir) return summary;
  const collected = collectWorktreeReferences({ store, orchestrator, dataDir });

  for (const candidate of collected.candidates) {
    summary.checked++;
    if (!isStaleWorktreeCandidate(candidate, { now, minAgeMs, orchestrator })) {
      summary.skipped++;
      continue;
    }
    const newestRef = [...candidate.snapshots].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))[0];
    const recorded = newestRef?.worktree && typeof newestRef.worktree === "object" ? newestRef.worktree : {};
    try {
      const wt = {
        ...recorded,
        worktreeRoot: candidate.dir,
        dataDir: store.dataDir,
        jobId: recorded.jobId || candidate.name,
        branch: recorded.branch || `astand/${candidate.name}`,
      };
      const outcome = finalizeJobWorktree({ ...wt, dataDir: store.dataDir }, { autoWip: false });
      const cleaned = Boolean(outcome?.removed || outcome?.pruned);
      if (cleaned) summary.cleaned++;
      else summary.retained++;
      summary.results.push({ name: candidate.name, dir: candidate.dir, cleaned, outcome });
    } catch (error) {
      summary.retained++;
      summary.results.push({
        name: candidate.name,
        dir: candidate.dir,
        cleaned: false,
        error: error?.message || String(error),
      });
    }
  }

  if (gitPrune) {
    for (const repoRoot of collected.repoRoots.slice(0, MAX_GIT_REPOS)) {
      try {
        const stat = fs.lstatSync(repoRoot, { throwIfNoEntry: false });
        if (!stat || stat.isSymbolicLink() || !stat.isDirectory() || !hasGitMarker(repoRoot)) continue;
        git(repoRoot, ["worktree", "prune", "--expire", "now"], GIT_PRUNE_TIMEOUT_MS);
        summary.gitPruned++;
      } catch {
        summary.gitPruneErrors++;
      }
    }
  }
  return summary;
}

/**
 * Silent background janitor: one non-blocking initial pass via an unref'd timer, then a periodic
 * unref'd interval with a no-overlap guard. `stop()` is idempotent and cancels everything.
 */
export function createWorktreeJanitor({
  store = null,
  orchestrator = null,
  intervalMs = DEFAULT_INTERVAL_MS,
  minAgeMs = DEFAULT_MIN_AGE_MS,
  now = () => Date.now(),
} = {}) {
  let initialTimer = null;
  let intervalTimer = null;
  let running = false;

  async function runOnce(overrides = {}) {
    if (running) return null;
    running = true;
    try {
      return pruneStaleWorktrees({
        store,
        orchestrator,
        now: typeof overrides.now === "number" ? overrides.now : now(),
        minAgeMs: overrides.minAgeMs ?? minAgeMs,
      });
    } catch {
      return null;
    } finally {
      running = false;
    }
  }

  const tick = () => {
    if (intervalTimer === null && initialTimer === null) return;
    void runOnce();
  };

  return {
    start() {
      if (initialTimer || intervalTimer) return this;
      initialTimer = setTimeout(() => {
        initialTimer = null;
        void runOnce();
      }, 0);
      initialTimer.unref?.();
      const period = Number(intervalMs) > 0 ? Number(intervalMs) : DEFAULT_INTERVAL_MS;
      intervalTimer = setInterval(tick, period);
      intervalTimer.unref?.();
      return this;
    },
    stop() {
      if (initialTimer) {
        clearTimeout(initialTimer);
        initialTimer = null;
      }
      if (intervalTimer) {
        clearInterval(intervalTimer);
        intervalTimer = null;
      }
      return this;
    },
    runOnce,
    isRunning() {
      return running;
    },
    isStarted() {
      return Boolean(initialTimer || intervalTimer);
    },
  };
}
