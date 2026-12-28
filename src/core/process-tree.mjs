import { ChildProcess, execFile } from "node:child_process";

/**
 * Verifiable process-tree termination shared by the engine adapters and the CLI login flows.
 *
 * This module is intentionally dependency-free (Node builtins only): `src/engines/base.mjs`
 * re-exports it, and `src/core/cli-login/*` consumes it, so no import direction can create a
 * cycle between the engine layer and the provider/login layer.
 */

const TREE_POLL_MS = 25;
// `taskkill /T` names every PID of the tree it snapshotted, in any UI language ("PID 为 123").
const TASKKILL_PID_RE = /PID[^\d\r\n]{0,8}(\d+)/gi;
// `taskkill /T` exits non-zero when the target PID already exited on its own
// ("ERROR: The process ... not found" / localized "找不到进程" / "没有找到进程").
const TASKKILL_PROCESS_GONE_RE = /not found|no running instance|找不到|没有找到/i;

/** PIDs named in `taskkill /T` output, minus the root and this process. */
export function parseTaskkillPids(text, excluded = []) {
  const skip = new Set(excluded.map(Number));
  const pids = new Set();
  for (const match of String(text || "").matchAll(TASKKILL_PID_RE)) {
    const pid = Number(match[1]);
    if (Number.isInteger(pid) && pid > 0 && !skip.has(pid)) pids.add(pid);
  }
  return [...pids];
}

/** True when `taskkill` failed because the target PID was already gone (EN / ZH output). */
export function isTaskkillProcessGone(text) {
  return TASKKILL_PROCESS_GONE_RE.test(String(text || ""));
}

function execWindowsTaskkill(pid, timeoutMs = 1500) {
  return new Promise((resolve) => {
    try {
      execFile(
        "taskkill.exe",
        ["/pid", String(pid), "/t", "/f"],
        { windowsHide: true, timeout: timeoutMs },
        (err, stdout, stderr) => resolve({ ok: !err, output: `${stdout || ""}\n${stderr || ""}` })
      );
    } catch {
      resolve({ ok: false, output: "" });
    }
  });
}

/** BFS over `[pid, ppid]` rows, collecting every recursive descendant of `rootPid`. */
function collectDescendants(rootPid, rows) {
  const children = new Map();
  for (const [pid, ppid] of rows) {
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const found = [];
  const queue = [rootPid];
  const seen = new Set(queue);
  while (queue.length) {
    for (const child of children.get(queue.shift()) || []) {
      if (seen.has(child)) continue;
      seen.add(child);
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

function execText(command, args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      execFile(command, args, { windowsHide: true, timeout: timeoutMs }, (err, stdout) => {
        resolve(err ? null : String(stdout || ""));
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * Windows process-table rows (`[pid, ppid]`), or `null` when unreadable.
 * `wmic` is deprecated but still present and fastest (~0.5 s); CIM via
 * PowerShell (`Get-CimInstance Win32_Process`, ~0.8 s) is the fallback.
 */
async function listWindowsRows(timeoutMs) {
  const wmic = await execText("wmic", ["process", "get", "ProcessId,ParentProcessId", "/format:csv"], timeoutMs);
  if (wmic) {
    const rows = [];
    for (const line of wmic.split(/\r?\n/)) {
      const parts = line.split(",").map((part) => part.trim());
      const ppid = Number(parts.at(-2));
      const pid = Number(parts.at(-1));
      if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && ppid >= 0 && parts.length >= 3) {
        rows.push([pid, ppid]);
      }
    }
    if (rows.length) return rows;
  }
  const cim = await execText("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-Command",
    'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId)" }',
  ], timeoutMs);
  if (cim) {
    const rows = [];
    for (const line of cim.split(/\r?\n/)) {
      const [pid, ppid] = line.trim().split(",").map(Number);
      if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && ppid >= 0) rows.push([pid, ppid]);
    }
    if (rows.length) return rows;
  }
  return null;
}

/** Descendant PIDs of `rootPid` from a fresh process table, or `null` when it cannot be read. */
async function listDescendants(rootPid, timeoutMs = 5000) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return null;
  try {
    let rows = null;
    if (process.platform === "win32") {
      rows = await listWindowsRows(timeoutMs);
    } else {
      const ps = await execText("ps", ["-A", "-o", "pid=,ppid="], Math.min(timeoutMs, 1000));
      if (ps) {
        rows = [];
        for (const line of ps.split("\n")) {
          const [pid, ppid] = line.trim().split(/\s+/).map(Number);
          if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && ppid >= 0) rows.push([pid, ppid]);
        }
      }
    }
    return rows ? collectDescendants(rootPid, rows) : null;
  } catch {
    return null;
  }
}

/**
 * Snapshot every descendant PID of `rootPid` right now. Callers that close a
 * child's stdin and let it exit gracefully must take this snapshot BEFORE
 * ending stdin: once the root is gone its descendants are orphans and no
 * later table scan can attribute them to it. Resolves to `null` when the
 * process table cannot be read — callers must NOT treat `null` as "zero
 * descendants" (pass `descendantsUnknown: true` or `knownDescendants: null` to
 * `safeKill` so an unverified orphan sweep never claims `verified: true`).
 */
export async function snapshotDescendantPids(rootPid, { timeoutMs = 5000 } = {}) {
  return listDescendants(rootPid, timeoutMs);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** Poll until every PID is gone or the deadline passes; returns the survivors (fast path: none). */
async function survivorsAfter(pids, ms, aliveFn = pidAlive) {
  let alive = pids.filter(aliveFn);
  const deadline = Date.now() + Math.max(0, ms);
  while (alive.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, TREE_POLL_MS));
    alive = alive.filter(aliveFn);
  }
  return alive;
}

/**
 * Force-kill known descendant PIDs and poll until each is gone; returns the
 * survivors. Windows uses `taskkill /F /T` per PID (its subtree included);
 * POSIX escalates SIGTERM -> SIGKILL. Never signals this process or the root.
 */
async function sweepDescendants(pids, { timeoutMs, descendantGraceMs }) {
  let survivors = pids.filter(pidAlive);
  if (!survivors.length) return survivors;
  if (process.platform === "win32") {
    for (const pid of survivors) await execWindowsTaskkill(pid, timeoutMs);
    survivors = await survivorsAfter(survivors, descendantGraceMs);
  } else {
    signalPids(survivors, "SIGTERM");
    survivors = await survivorsAfter(survivors, descendantGraceMs);
    if (survivors.length) {
      signalPids(survivors, "SIGKILL");
      survivors = await survivorsAfter(survivors, descendantGraceMs);
    }
  }
  return survivors;
}

/** Survivors of a previous unverified sweep, retried by the next `safeKill` on the same child. */
const rememberedSurvivors = new WeakMap();

function normalizePids(pids, rootPid) {
  return [...new Set((pids || []).map(Number))].filter(
    (pid) => Number.isInteger(pid) && pid > 0 && pid !== rootPid && pid !== process.pid
  );
}

function signalPids(pids, name) {
  for (const pid of pids) {
    try { process.kill(pid, name); } catch {}
  }
}

function hasExited(proc) {
  return proc.exitCode != null || proc.signalCode != null;
}

const stoppingChildren = new WeakMap();
const observedExits = new WeakSet();
const unverifiedWindowsTrees = new WeakSet();
const rememberedUnknownDescendants = new WeakSet();

/**
 * Report signal delivery separately from observed child exit. `verified` additionally
 * requires every descendant captured before the kill to be gone; survivors are listed.
 * `opts.knownDescendants` (from `snapshotDescendantPids`, taken before any graceful
 * stdin close) is merged with descendants found at kill time — including on the
 * already-exited fast path, where surviving known descendants are force-swept
 * instead of being reported verified.
 */
export function safeKill(proc, opts = {}) {
  if (!proc) return Promise.resolve({ signaled: false, exited: false, verified: false, pid: null, method: "no_child" });
  const pending = stoppingChildren.get(proc);
  if (pending) return pending;
  const stop = stopChild(proc, opts).finally(() => stoppingChildren.delete(proc));
  stoppingChildren.set(proc, stop);
  return stop;
}

async function stopChild(proc, {
  timeoutMs = 1500, treeGraceMs = 350, forceWindowsTree = true, descendantGraceMs = Math.max(treeGraceMs, 1000),
  knownDescendants, descendantsUnknown: callerDescendantsUnknown = false,
}) {
  const pid = proc.pid ?? null;
  const exited = () => observedExits.has(proc) || hasExited(proc);
  // Only real children have a process table entry worth inspecting.
  const inspectTree = proc instanceof ChildProcess && Number.isInteger(pid) && pid > 0;
  // Descendants a caller captured before the root could exit (plus any survivor
  // a previous unverified sweep left behind) are merged into every kill path.
  const known = normalizePids([...(rememberedSurvivors.get(proc) || []), ...(knownDescendants || [])], pid);
  // A fresh snapshot supplied while the root is still alive supersedes an earlier
  // failed-snapshot taint. A snapshot taken after the root already exited cannot
  // attribute orphaned descendants, so it never clears the taint.
  if (!exited() && Array.isArray(knownDescendants) && !callerDescendantsUnknown &&
      rememberedUnknownDescendants.has(proc)) {
    rememberedUnknownDescendants.delete(proc);
  }
  let signaled = false;
  let treeKilled;
  let taskkillGone = false;
  let method = "already_exited";
  let descendants = [];
  let survivors = [];
  let descendantsUnknown = Boolean(
    callerDescendantsUnknown || knownDescendants === null || rememberedUnknownDescendants.has(proc)
  );
  const mergeDescendants = (pids) => {
    descendants = [...new Set([...descendants, ...normalizePids(pids, pid)])];
  };
  const rememberSurvivors = () => {
    if (survivors.length) rememberedSurvivors.set(proc, new Set(survivors));
    else rememberedSurvivors.delete(proc);
    if (descendantsUnknown) rememberedUnknownDescendants.add(proc);
    else rememberedUnknownDescendants.delete(proc);
  };
  const result = () => {
    const childExited = exited();
    const treeVerified = treeKilled === undefined
      ? (unverifiedWindowsTrees.has(proc) ? false : undefined)
      : treeKilled && childExited;
    return {
      signaled, exited: childExited,
      verified: childExited && treeVerified !== false && survivors.length === 0 && !descendantsUnknown,
      pid, method,
      ...(treeVerified !== undefined && { treeVerified }),
      ...(descendants.length && { descendantPids: descendants }),
      ...(survivors.length && { survivingPids: survivors }),
      ...(descendantsUnknown && { descendantsUnknown: true }),
    };
  };
  if (exited()) {
    // The root is gone, but descendants it spawned may still be alive (e.g. it
    // exited on stdin EOF while a detached grandchild kept running). Never
    // claim `verified` while a known descendant survives: force-kill each one
    // and poll, and report the survivors honestly when they cannot be killed.
    mergeDescendants(known);
    if (descendants.length) {
      survivors = descendants.filter(pidAlive);
      if (survivors.length) {
        signaled = true;
        survivors = await sweepDescendants(survivors, { timeoutMs, descendantGraceMs });
      }
    }
    // A prior taskkill failure may have poisoned this child only because the root
    // exited on its own before taskkill ran. Once the root is genuinely gone and
    // every known descendant has been swept, the retry can reclaim the slot.
    if (unverifiedWindowsTrees.has(proc) && inspectTree && !pidAlive(pid) &&
        survivors.length === 0 && !descendantsUnknown) {
      unverifiedWindowsTrees.delete(proc);
    }
    rememberSurvivors();
    return result();
  }

  let wake;
  const onExit = () => {
    observedExits.add(proc);
    wake?.();
  };
  const waitForExit = (ms) => {
    if (exited()) return;
    return new Promise((resolve) => {
      const timer = setTimeout(() => wake(), ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  };
  const signal = (name) => {
    try {
      signaled = proc.kill(name) === true || signaled;
    } catch {}
  };

  proc.once("exit", onExit);
  proc.once("close", onExit);
  try {
    if (process.platform === "win32" && forceWindowsTree && pid) {
      // Killing a Windows wrapper directly can orphan its descendants before taskkill sees them.
      method = "taskkill_tree";
      const killed = await execWindowsTaskkill(pid, timeoutMs);
      treeKilled = killed.ok;
      signaled = treeKilled;
      if (inspectTree) mergeDescendants(parseTaskkillPids(killed.output, [pid, process.pid]));
      mergeDescendants(known);
      if (treeKilled) {
        unverifiedWindowsTrees.delete(proc);
        descendantsUnknown = false;
      } else if (isTaskkillProcessGone(killed.output)) {
        // Root may have exited on its own between the graceful wait and taskkill.
        // Defer the verdict until the descendant sweep below proves the tree is empty.
        taskkillGone = true;
      } else {
        unverifiedWindowsTrees.add(proc);
      }
    } else {
      if (inspectTree) {
        // Capture descendants before stdin EOF can let the root exit and orphan them.
        const listed = await listDescendants(pid);
        if (listed) mergeDescendants(listed);
        else descendantsUnknown = true;
      }
      mergeDescendants(known);
      method = "signal";
      try { proc.stdin?.end(); } catch {}
      if (!exited()) signal("SIGTERM");
      await waitForExit(timeoutMs);
    }
    if (!exited() && (method !== "taskkill_tree" || !signaled)) {
      method = "sigkill";
      signal("SIGKILL");
    }
    await waitForExit(treeGraceMs);
    if (descendants.length) {
      // A root exit says nothing about grandchildren: check the captured PIDs themselves.
      survivors = descendants.filter(pidAlive);
      if (survivors.length && process.platform !== "win32") {
        signalPids(survivors, "SIGTERM");
        survivors = await survivorsAfter(survivors, descendantGraceMs);
      }
      if (survivors.length) {
        signalPids(survivors, "SIGKILL");
        survivors = await survivorsAfter(survivors, descendantGraceMs);
      }
    }
    if (taskkillGone && !treeKilled) {
      const rootGone = exited() && !pidAlive(pid);
      if (rootGone && survivors.length === 0 && !descendantsUnknown) {
        treeKilled = true;
        unverifiedWindowsTrees.delete(proc);
      } else {
        unverifiedWindowsTrees.add(proc);
      }
    }
    rememberSurvivors();
    return result();
  } finally {
    proc.removeListener("exit", onExit);
    proc.removeListener("close", onExit);
  }
}

export async function safeKillAll(procs, opts = {}) {
  const children = [...new Set((procs || []).filter(Boolean))];
  const results = await Promise.all(children.map((p) => safeKill(p, opts)));
  const unverified = results.filter((r) => !r.verified && r.pid).map((r) => r.pid);
  for (const r of results) unverified.push(...(r.survivingPids || []));
  return {
    exited: results.every((r) => r.exited),
    verified: results.every((r) => r.verified),
    unverifiedPids: [...new Set(unverified)],
  };
}

/**
 * CLI-login termination contract: same verifiable descendant sweep as the engine adapters,
 * so a cancelled/re-timed-out login never leaves an orphaned OAuth helper behind.
 * Resolves to `{ signaled, exited, verified, pid, method, ... }` — `verified` is the proof.
 */
export function killProcessTree(proc, opts = {}) {
  return safeKill(proc, { timeoutMs: 1500, treeGraceMs: 500, forceWindowsTree: true, ...opts });
}
