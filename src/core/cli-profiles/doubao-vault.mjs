import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCliPresetBinary } from "../paths.mjs";
import { atomicWriteJson } from "../store/fs-utils.mjs";
import { clearCliAccountCache } from "./account-cache.mjs";
import { PROFILE_ID_RE } from "./ids.mjs";
import { runCli } from "./run-cli.mjs";

const SERVICE_STOP_ATTEMPTS = 3;
const SERVICE_STOP_TIMEOUT_MS = 4000;
const LOCK_RELEASE_WAIT_MS = 400;
const LOCK_RETRY_ATTEMPTS = 4;
const LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);
// A non-profile id keeps legacy readers from interpreting an unresolved switch as "default".
const SWITCH_PENDING = "__astand_switch_pending__";

/**
 * Doubao keeps ONE shared login directory for every account, so switching accounts, adding an
 * account and dispatching a job all mutate the same tree. Everything that touches it must run
 * strictly one at a time or Windows hands out EPERM/EBUSY on the live directory.
 */
let vaultChain = Promise.resolve();

export function withDoubaoVaultLock(task) {
  const run = vaultChain.then(() => task(), () => task());
  vaultChain = run.then(() => {}, () => {});
  return run;
}

export function isDoubaoLockError(err) {
  const code = String(err?.code || "");
  return LOCK_CODES.has(code) || LOCK_CODES.has(String(err?.errno || ""));
}

/** Turn a raw Windows/Node filesystem lock error into a plain-Chinese instruction. */
export function describeDoubaoLockError(err, stage = "切换豆包账号") {
  const code = String(err?.code || err?.errno || "未知错误");
  const detail = String(err?.message || err || "").split(/\r?\n/)[0].slice(0, 200);
  return [
    `${stage}失败：豆包登录目录正被其他程序占用（${code}）。`,
    "A.stand 已尝试停止豆包后台服务并等待目录锁释放，但仍有外部进程持有该目录。",
    "请先关闭正在运行的豆包 CLI、豆包客户端窗口，或在任务管理器中结束所有 doubao.exe 进程，然后重试。",
    detail ? `（系统原始报错：${detail}）` : "",
  ].join("");
}

function doubaoLoginRootDir() {
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(local, "doubao_cli", "doubao-cli-pc-login");
  }
  return path.join(os.homedir(), ".doubao", "doubao-cli-pc-login");
}

function copyDirClean(src, dst) {
  if (!fs.existsSync(src)) return false;
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true, force: true });
  return true;
}

function copyRequiredDirectory(src, dst) {
  if (!copyDirClean(src, dst)) throw new Error("Expected Doubao login snapshot is missing");
}

const vaultRootFor = (dataDir) => path.join(path.resolve(dataDir), "cli-profiles", "doubao");

function readActiveMarker(activeMetaPath) {
  let raw;
  try {
    raw = fs.readFileSync(activeMetaPath);
  } catch (err) {
    // No marker is the established native/default profile, unlike an unreadable marker.
    return { profileId: err?.code === "ENOENT" ? "default" : null, raw: null };
  }
  try {
    const id = JSON.parse(raw.toString("utf8"))?.activeProfileId;
    if (typeof id === "string" && PROFILE_ID_RE.test(id)) return { profileId: id, raw };
  } catch {}
  return { profileId: null, raw };
}

export function readActiveDoubaoProfile(dataDir) {
  return dataDir ? readActiveMarker(path.join(vaultRootFor(dataDir), "active.json")).profileId : null;
}

const UID_RE = /^[A-Za-z0-9._-]{1,80}$/;

function readJsonQuiet(file) {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.size > 0 && stat.size <= 512 * 1024) return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  return null;
}

function hasLoginCredentials(root, uid) {
  const dir = path.join(root, uid);
  try {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
    const session = fs.lstatSync(path.join(dir, "session"), { throwIfNoEntry: false });
    if (session?.isFile() && session.size > 0) return true;
    const db = fs.lstatSync(path.join(dir, "db_storage.json"), { throwIfNoEntry: false });
    return Boolean(db?.isFile() && db.size > 0);
  } catch {
    return false;
  }
}

/**
 * Read the non-sensitive identity of a Doubao login tree (live directory or vault snapshot).
 * Only user ids and directory names are inspected; credential bodies are never returned.
 */
export function readDoubaoLoginIdentity(root) {
  if (!root) return { exists: false, loggedIn: false, userId: "", tree: [] };
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return { exists: false, loggedIn: false, userId: "", tree: [] };
  const marker = readJsonQuiet(path.join(root, "account"));
  const declared = String(marker?.user_id ?? marker?.userId ?? marker?.uid ?? "").trim();
  let names = [];
  try {
    names = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "local-tools" &&
        UID_RE.test(entry.name) && entry.name !== "." && entry.name !== "..")
      .map((entry) => entry.name)
      .sort();
  } catch {}
  const candidate = declared && names.includes(declared) ? declared : names.length === 1 ? names[0] : "";
  const loggedIn = Boolean(candidate && hasLoginCredentials(root, candidate));
  return { exists: true, loggedIn, userId: loggedIn ? candidate : "", tree: names };
}

function sameLoginIdentity(left, right) {
  if (left.loggedIn !== right.loggedIn) return false;
  if (!left.loggedIn) return true;
  if (left.userId && right.userId) return left.userId === right.userId;
  return JSON.stringify(left.tree) === JSON.stringify(right.tree);
}

function knownDoubaoProfileIds(dataDir, explicit) {
  if (Array.isArray(explicit)) return [...new Set(explicit.map((id) => String(id || "").trim()).filter(Boolean))];
  if (!dataDir) return null;
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(path.resolve(dataDir), "settings.json"), "utf8"));
    const list = settings?.cliAccountProfiles?.doubao;
    if (!Array.isArray(list)) return null;
    return [...new Set(list.map((profile) => String(profile?.id || "").trim()).filter(Boolean))];
  } catch {
    return null;
  }
}

/**
 * Fail-closed pre-swap validation: never overwrite a live login that belongs to an account
 * A.stand's settings no longer track with an older snapshot of a different account.
 */
export function validateDoubaoVaultSwitch({ dataDir, currentProfileId, targetProfileId = "default", knownProfileIds = null } = {}) {
  const current = String(currentProfileId || "").trim();
  if (!current || current === SWITCH_PENDING) return { ok: false, blocked: true, code: "DOUBAO_ACCOUNT_UNAVAILABLE", error: "豆包当前账号状态不明。请先检查账号标记并恢复上一次切换，再重试。" };
  const known = knownDoubaoProfileIds(dataDir, knownProfileIds);
  if (!known) return { ok: true, known: null };
  if (current === "default" || known.includes(current)) return { ok: true, known };
  const live = readDoubaoLoginIdentity(doubaoLoginRootDir());
  if (!live.loggedIn) return { ok: true, known };
  const target = String(targetProfileId || "default").trim() || "default";
  const targetVault = path.join(vaultRootFor(dataDir), target, "doubao-cli-pc-login");
  const snapshot = readDoubaoLoginIdentity(targetVault);
  if (snapshot.loggedIn && sameLoginIdentity(live, snapshot)) return { ok: true, known };
  return {
    ok: false,
    blocked: true,
    code: "DOUBAO_VAULT_MISMATCH",
    activeProfileId: current,
    targetProfileId: target,
    error: `豆包账号状态与账号列表不一致（DOUBAO_VAULT_MISMATCH）：当前本机登录的是未在 A.stand 账号列表中登记的账号（${current}），而目标账号（${target}）的本地快照与当前登录不一致。为避免用旧快照覆盖当前登录，A.stand 已拒绝切换。请到「模型供应商 → 豆包」中核对账号列表（删除失效账号或重新登录）后再试。`,
  };
}

/**
 * Startup/delete/switch reconciliation: if active.json points at a profile that no longer exists
 * in settings, rewrite it to the tracked profile whose snapshot matches the live login, or fall
 * back to the tracked default slot. Never touches the live login directory itself, and never
 * clears a fail-closed SWITCH_PENDING marker.
 */
export function reconcileDoubaoVaultState({ dataDir, knownProfileIds = null } = {}) {
  if (!dataDir) return { ok: false, changed: false, error: "dataDir is required" };
  const vaultRoot = vaultRootFor(dataDir);
  const activeMetaPath = path.join(vaultRoot, "active.json");
  const { profileId, raw } = readActiveMarker(activeMetaPath);
  if (profileId === null) {
    // Unreadable marker or an in-flight SWITCH_PENDING fence stays untouched (fail-closed).
    return { ok: false, changed: false, unchanged: true, activeProfileId: null };
  }
  if (!raw && profileId === "default") return { ok: true, changed: false, activeProfileId: "default" };
  const known = knownDoubaoProfileIds(dataDir, knownProfileIds);
  if (!known) return { ok: true, changed: false, activeProfileId: profileId };
  if (profileId === "default" || known.includes(profileId)) {
    return { ok: true, changed: false, activeProfileId: profileId };
  }
  const vaultFor = (pid) => path.join(vaultRoot, pid, "doubao-cli-pc-login");
  const live = readDoubaoLoginIdentity(doubaoLoginRootDir());
  let nextId = "";
  let reason = "orphan-reset";
  if (live.loggedIn) {
    const matches = known.filter((pid) => {
      const snapshot = readDoubaoLoginIdentity(vaultFor(pid));
      return snapshot.loggedIn && sameLoginIdentity(live, snapshot);
    });
    if (matches.length) {
      nextId = matches.includes("default") ? "default" : matches[0];
      reason = "identity-match";
    }
  }
  if (!nextId) nextId = known.includes("default") ? "default" : known[0] || "";
  if (!nextId) {
    try { fs.rmSync(activeMetaPath, { force: true }); } catch {}
    clearCliAccountCache("doubao");
    return { ok: true, changed: true, previousProfileId: profileId, activeProfileId: "default", reason: "orphan-removed" };
  }
  atomicWriteJson(activeMetaPath, {
    activeProfileId: nextId,
    updatedAt: new Date().toISOString(),
    reconciledFrom: profileId,
  });
  clearCliAccountCache("doubao");
  return { ok: true, changed: true, previousProfileId: profileId, activeProfileId: nextId, reason };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function stopDoubaoService(bin) {
  if (!bin) return { ok: false, attempted: 0, skipped: true, detail: "未找到 doubao 可执行文件" };
  let last = null;
  for (let attempt = 1; attempt <= SERVICE_STOP_ATTEMPTS; attempt++) {
    last = await runCli(bin, ["--service-stop"], SERVICE_STOP_TIMEOUT_MS);
    if (last.ok) return { ok: true, attempted: attempt, detail: "" };
    await wait(LOCK_RELEASE_WAIT_MS);
  }
  const detail = String(last?.stderr || last?.stdout || "").trim().split(/\r?\n/).slice(-1)[0] || "";
  return { ok: false, attempted: SERVICE_STOP_ATTEMPTS, detail: detail.slice(0, 200) };
}

/** Retry a filesystem operation while Windows releases the directory lock. */
async function withLockRetry(operation) {
  let lastErr;
  for (let attempt = 1; attempt <= LOCK_RETRY_ATTEMPTS; attempt++) {
    try {
      return await operation();
    } catch (err) {
      lastErr = err;
      if (!isDoubaoLockError(err) || attempt === LOCK_RETRY_ATTEMPTS) break;
      await wait(LOCK_RELEASE_WAIT_MS * attempt);
    }
  }
  throw lastErr;
}

async function swapVault({ dataDir, cleanTarget, doubaoBin, guards, knownProfileIds }) {
  const vaultRoot = vaultRootFor(dataDir);
  const activeMetaPath = path.join(vaultRoot, "active.json");
  const liveDir = doubaoLoginRootDir();
  fs.mkdirSync(vaultRoot, { recursive: true });

  // ① Never force a switch while one of our own Doubao jobs is still running.
  const running = typeof guards?.hasRunningJobs === "function" ? guards.hasRunningJobs() : null;
  if (Array.isArray(running) ? running.length > 0 : running) {
    const ids = Array.isArray(running) ? running.slice(0, 3).join("、") : "";
    return {
      ok: false,
      blocked: true,
      error: `当前有豆包任务正在运行${ids ? `（${ids}）` : ""}，为避免账号切换打断任务，A.stand 已拒绝切换/新增豆包账号。请等待这些任务结束后重试。`,
    };
  }

  const { profileId: currentId, raw: previousMarker } = readActiveMarker(activeMetaPath);
  if (!currentId) {
    return { ok: false, blocked: true, error: "豆包当前账号状态不明。请先检查账号标记并恢复上一次切换，再重试。" };
  }

  const safety = validateDoubaoVaultSwitch({
    dataDir,
    currentProfileId: currentId,
    targetProfileId: cleanTarget,
    knownProfileIds,
  });
  if (!safety.ok) return safety;

  const vaultFor = (pid) => path.join(vaultRoot, pid, "doubao-cli-pc-login");
  if (currentId === cleanTarget) {
    const defaultVault = vaultFor("default");
    if (currentId === "default" && !fs.existsSync(defaultVault)) {
      try { copyDirClean(liveDir, defaultVault); } catch {}
    }
    return { ok: true, swapped: false, activeProfileId: currentId };
  }

  // ② Release every idle `doubao.exe acp serve` child A.stand itself holds, and confirm the exit.
  if (typeof guards?.closeIdleAcpChildren === "function") {
    try {
      const closed = await guards.closeIdleAcpChildren();
      if (closed && closed.ok === false) {
        return {
          ok: false,
          blocked: true,
          error: `A.stand 仍持有正在执行任务的豆包子进程（${closed.busy ?? "未知"} 个），无法安全切换账号。请等待任务结束后重试。`,
        };
      }
    } catch (err) {
      return { ok: false, error: `关闭 A.stand 持有的豆包闲置子进程失败：${err?.message || err}` };
    }
  }

  // ③ Stop Doubao's shared daemon and wait for the directory lock. A failed stop is surfaced,
  // never silently swallowed.
  const bin = doubaoBin || resolveCliPresetBinary({
    command: "doubao",
    windowsPaths: ["%LOCALAPPDATA%\\doubao_cli\\app\\current\\doubao.exe"],
  });
  const serviceStop = await stopDoubaoService(bin);
  if (serviceStop.ok) await wait(LOCK_RELEASE_WAIT_MS);

  let rollbackDir;
  let preserveCheckpoint = false;
  let stage = "保存当前豆包账号快照";
  try {
    rollbackDir = fs.mkdtempSync(path.join(vaultRoot, ".rollback-"));
    const priorLogin = path.join(rollbackDir, "prior-login");
    const tempMarker = path.join(rollbackDir, "next-active.json");
    const hadLive = Boolean(fs.lstatSync(liveDir, { throwIfNoEntry: false }));
    if (hadLive) {
      await withLockRetry(() => copyRequiredDirectory(liveDir, priorLogin));
      // Refresh the current account's saved state without changing the rollback source.
      await withLockRetry(() => copyRequiredDirectory(priorLogin, vaultFor(currentId)));
    }
    if (previousMarker) fs.writeFileSync(path.join(rollbackDir, "prior-active.json"), previousMarker);

    const publishMarker = (contents) => withLockRetry(() => {
      fs.writeFileSync(tempMarker, contents);
      fs.renameSync(tempMarker, activeMetaPath);
    });
    const installLogin = (source) => withLockRetry(() => {
      if (source) copyRequiredDirectory(source, liveDir);
      else fs.rmSync(liveDir, { recursive: true, force: true });
    });

    stage = "切换豆包账号";
    const targetVault = vaultFor(cleanTarget);
    const hasExistingSession = Boolean(fs.lstatSync(targetVault, { throwIfNoEntry: false }));
    // Publish an explicit fail-closed state before touching the live tree. The prior login and
    // exact marker stay immutable across retries. Leave the fence and checkpoint on rollback
    // failure (or process interruption), never present a partially restored tree as active.
    await publishMarker(JSON.stringify({
      activeProfileId: SWITCH_PENDING, recoveryDir: path.basename(rollbackDir), hadLive,
    }, null, 2));
    clearCliAccountCache("doubao");

    try {
      await installLogin(hasExistingSession ? targetVault : null);
      await publishMarker(JSON.stringify({ activeProfileId: cleanTarget, updatedAt: new Date().toISOString() }, null, 2));
    } catch (switchError) {
      try {
        await installLogin(hadLive ? priorLogin : null);
        if (previousMarker) await publishMarker(previousMarker);
        else await withLockRetry(() => fs.rmSync(activeMetaPath, { force: true }));
      } catch (restoreError) {
        preserveCheckpoint = true;
        return {
          ok: false, blocked: true, rollbackFailed: true, serviceStop,
          error: `豆包账号切换失败（${switchError?.message || switchError}），回滚也失败（${restoreError?.message || restoreError}）。已保留切换前快照，恢复前不会继续使用该登录目录。`,
        };
      }
      throw switchError;
    }
    return { ok: true, swapped: true, activeProfileId: cleanTarget, hasExistingSession, serviceStop };
  } catch (err) {
    const error = isDoubaoLockError(err) ? describeDoubaoLockError(err, stage) : `${stage}失败：${err?.message || err}`;
    return { ok: false, error, serviceStop };
  } finally {
    // Cleanup is not part of the commit. A leftover scratch directory must not trigger a retry
    // or restore an old login after the new marker has been published.
    if (rollbackDir && !preserveCheckpoint) {
      try { fs.rmSync(rollbackDir, { recursive: true, force: true }); } catch {}
    }
    clearCliAccountCache("doubao");
  }
}

/**
 * Gracefully switch Doubao's single-service login directory using safe per-profile vault snapshots.
 * Never destroys the original "default" snapshot; stops the shared service cleanly before swapping.
 *
 * `guards.hasRunningJobs()` may return a boolean or an array of running job ids;
 * `guards.closeIdleAcpChildren()` must resolve `{ ok: true }` once every idle A.stand-owned
 * `doubao.exe acp serve` child has been confirmed exited.
 */
export function swapDoubaoAccountVault({ dataDir, targetProfileId = "default", doubaoBin = null, guards = null, knownProfileIds = null } = {}) {
  const cleanTarget = String(targetProfileId || "default").trim();
  if (!dataDir) return Promise.resolve({ ok: false, error: "dataDir is required" });
  if (cleanTarget !== "default" && !PROFILE_ID_RE.test(cleanTarget)) {
    return Promise.resolve({ ok: false, error: "Invalid CLI profile id" });
  }
  return withDoubaoVaultLock(() => swapVault({ dataDir, cleanTarget, doubaoBin, guards, knownProfileIds }));
}
