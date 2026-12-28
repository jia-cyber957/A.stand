import { compareVersions } from "./update-check.mjs";
import { parseInstallProgress } from "./spec.mjs";

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_KILL_TIMEOUT_MS = 8_000;

function tailLines(text, count = 2) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-count)
    .join(" ");
}

function waitUntil(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), Math.max(1, ms));
    promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Never trust `verified: false`; a missing/non-verifiable kill result is not safe to retry. */
export async function killUpgradeProcess(proc, { killTree, killTimeoutMs = DEFAULT_KILL_TIMEOUT_MS } = {}) {
  if (!proc) return { verified: true, exited: true };
  let result;
  try {
    result = await killTree(proc, { timeoutMs: killTimeoutMs });
  } catch {
    result = null;
  }
  if (!result) return { verified: false, exited: false };
  return {
    verified: result.verified !== false && result.exited !== false,
    exited: result.exited !== false,
  };
}

async function readActualVersion(item, probeVersion) {
  try {
    return String(await probeVersion(item) || "").trim().slice(0, 80);
  } catch {
    return "";
  }
}

/**
 * Spawn one npm attempt and resolve only after close/timeout/cancel. On timeout or cancel the
 * process tree is killed and its exit verified before the result is returned.
 */
async function runProcess(item, args, budgetMs, deps) {
  const { spawnUpgrade, killTree, timeoutMs, killTimeoutMs } = deps;
  let proc;
  try {
    proc = spawnUpgrade(args, item);
  } catch (err) {
    return { type: "error", error: err?.message || String(err) };
  }
  if (!proc || typeof proc.once !== "function") {
    return { type: "error", error: "Failed to spawn upgrade process" };
  }
  item.proc = proc;
  const session = item.session;
  if (session) {
    session.proc = proc;
    session.closed = false;
    session.exitCode = null;
  }
  let outputTail = "";
  const onChunk = (chunk) => {
    const text = chunk.toString("utf8");
    outputTail = (outputTail + text).slice(-4_000);
    if (!session) return;
    session.rawTail = outputTail;
    const progress = parseInstallProgress(text, session.percent);
    if (progress.percent > session.percent) session.percent = progress.percent;
    if (progress.stage) {
      session.stage = progress.stage;
      session.message = `${progress.stage}…`;
    }
  };
  try {
    proc.stdout?.on?.("data", onChunk);
    proc.stderr?.on?.("data", onChunk);
  } catch {}

  let markClosed;
  const closed = new Promise((resolve) => { markClosed = resolve; });
  const outcome = await new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      item.cancelResolve = null;
      resolve(value);
    };
    proc.once("close", (code, signal) => {
      if (session) {
        session.closed = true;
        session.exitCode = code;
      }
      markClosed(true);
      finish({ type: "close", code, signal });
    });
    proc.once("error", (err) => {
      markClosed(true);
      finish({ type: "error", error: err?.message || String(err) });
    });
    const budget = Number(budgetMs);
    const waitMs = Math.max(1, Math.min(Number.isFinite(budget) && budget > 0 ? budget : timeoutMs, timeoutMs));
    timer = setTimeout(() => finish({ type: "timeout" }), waitMs);
    item.cancelResolve = () => finish({ type: "cancel" });
  });

  if (outcome.type !== "close" && outcome.type !== "error") {
    if (outcome.type === "cancel") {
      item.cancelRequested = true;
      if (session) session.cancelled = true;
    }
    const killed = await killUpgradeProcess(proc, { killTree, killTimeoutMs });
    const closedSeen = await waitUntil(closed, killTimeoutMs);
    const verified = Boolean(killed.verified && (closedSeen || killed.exited));
    return {
      ...outcome,
      killVerified: verified,
      tail: tailLines(outputTail),
    };
  }
  return { ...outcome, tail: tailLines(outputTail) };
}

/**
 * Run a pinned `pkg@version` attempt (falling back to `pkg@latest` on a failed locked attempt),
 * then re-probe the real installed version after exit code 0. Returns the item result while
 * mutating `item.actualVersion` / `item.killVerified` for the queue snapshot.
 */
export async function runCliUpgradeAttempts(item, deps = {}) {
  const {
    buildSpec,
    npmMajor = 0,
    spawnUpgrade,
    probeVersion,
    killTree,
    now = () => Date.now(),
    timeoutMs = DEFAULT_TIMEOUT_MS,
    killTimeoutMs = DEFAULT_KILL_TIMEOUT_MS,
  } = deps;
  const locked = buildSpec({
    target: item, version: item.targetVersion, targetVersion: item.targetVersion,
    packageName: item.packageName, allowScripts: item.allowScripts, npmMajor,
  });
  const attempts = [];
  if (locked?.ok) {
    attempts.push(locked);
    if (locked.lockedVersion) {
      const latest = buildSpec({
        target: item, version: "", targetVersion: "", packageName: item.packageName,
        allowScripts: item.allowScripts, npmMajor,
      });
      if (latest?.ok) attempts.push(latest);
    }
  } else {
    const latest = buildSpec({
      target: item, version: "", targetVersion: "", packageName: item.packageName,
      allowScripts: item.allowScripts, npmMajor,
    });
    if (latest?.ok) attempts.push(latest);
    else return { status: "failed", error: latest?.error || locked?.error || "Cannot build upgrade command" };
  }

  const deadline = now() + Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  let lastError = "";
  for (let index = 0; index < attempts.length; index++) {
    if (item.cancelRequested || item.session?.cancelled) {
      return { status: "cancelled", error: "" };
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      return { status: "failed", error: `升级超时（${Math.round(timeoutMs / 1_000)}s）` };
    }
    const attempt = attempts[index];
    const outcome = await runProcess(item, attempt.args, remaining, { spawnUpgrade, killTree, timeoutMs, killTimeoutMs });

    if (outcome.type === "cancel" || item.cancelRequested || item.session?.cancelled) {
      item.killVerified = outcome.killVerified ?? true;
      if (item.killVerified === false) {
        return { status: "failed", error: "已请求取消，但无法确认升级进程树已退出；请稍后重试" };
      }
      return { status: "cancelled", error: "" };
    }
    if (outcome.type === "timeout") {
      item.killVerified = outcome.killVerified;
      if (!outcome.killVerified) {
        return { status: "failed", error: "升级超时，且无法确认升级进程树已退出；请稍后重试" };
      }
      return { status: "failed", error: `升级超时（${Math.round(timeoutMs / 1_000)}s），进程树已终止` };
    }
    if (outcome.type === "error") {
      lastError = outcome.error || "升级进程启动失败";
      continue;
    }
    if (outcome.code === 0) {
      const actual = await readActualVersion(item, probeVersion);
      item.actualVersion = actual;
      if (item.cancelRequested || item.session?.cancelled) {
        return { status: "cancelled", error: "" };
      }
      if (!actual) {
        return { status: "failed", error: "升级命令退出码为 0，但未能复测本机实际版本" };
      }
      if (item.targetVersion && compareVersions(actual, item.targetVersion) < 0) {
        return {
          status: "failed",
          error: `升级命令退出码为 0，但版本未升级到位：期望 ${item.targetVersion}，实际 ${actual}`,
        };
      }
      return { status: "completed", error: "" };
    }
    lastError = outcome.tail || `升级进程退出（code=${outcome.code ?? "unknown"}）`;
    if (index === attempts.length - 1) {
      return { status: "failed", error: lastError };
    }
  }
  return { status: "failed", error: lastError || "升级失败" };
}
