import { findExtensibleCliDef } from "../cli-registry.mjs";
import {
  NPM_PRESETS,
  buildCliInstallSpec,
  parseInstallProgress,
  probeNpmMajor,
  spawnNpm,
} from "./spec.mjs";
import {
  cancelCliInstall,
  emit,
  getCliInstallSession,
  publicInstall,
  setCliInstallSession,
} from "./sessions.mjs";
import { acquireEngineUpgradeLock, engineLockKind, releaseEngineUpgradeLock } from "./upgrade-lock.mjs";

const LOCK_OWNER = "cli-install";

export async function startCliInstall({
  engineId,
  customEngines = [],
  mode = "install",
  onUpdate = null,
  spawnInstall = spawnNpm,
  probeNpmVersion = probeNpmMajor,
} = {}) {
  const id = String(engineId || "");
  if (!id) return { ok: false, error: "engineId is required" };
  if (!findExtensibleCliDef(id, customEngines) && !NPM_PRESETS[id]) {
    return { ok: false, error: `Unknown CLI engine "${id}"` };
  }
  const previous = getCliInstallSession(id);
  if (previous?.cancelled) {
    const result = await cancelCliInstall(id);
    if (!result.ok) return result;
  }
  // #27 (rework): installing and upgrading swap the SAME on-disk binary, so they share one
  // per-engine lock. Without it an install could start between the upgrade's busy check and its
  // binary swap and then overwrite the upgrade session.
  const heldBy = engineLockKind(id);
  if (heldBy) {
    return {
      ok: false,
      error: heldBy === "install"
        ? `An install is already running for "${id}"`
        : `The "${id}" CLI is being upgraded right now. Wait for the upgrade to finish and retry.`,
    };
  }
  if (getCliInstallSession(id)?.status === "running") {
    return { ok: false, error: `An install is already running for "${id}"` };
  }
  if (!acquireEngineUpgradeLock(id, LOCK_OWNER, "install")) {
    return { ok: false, error: `The "${id}" CLI is busy (install or upgrade). Retry in a moment.` };
  }
  const releaseLock = () => { releaseEngineUpgradeLock(id, LOCK_OWNER); };
  try {
    return await runInstall({
      id,
      mode,
      onUpdate,
      spawnInstall,
      probeNpmVersion,
      releaseLock,
    });
  } catch (err) {
    releaseLock();
    throw err;
  }
}

async function runInstall({ id, mode, onUpdate, spawnInstall, probeNpmVersion, releaseLock }) {
  const npmMajor = probeNpmVersion();
  const spec = buildCliInstallSpec({ engineId: id, mode, npmMajor });
  if (!spec.ok) {
    releaseLock();
    return spec;
  }

  const session = {
    engineId: id,
    mode,
    source: "cli-install",
    status: "running",
    percent: 10,
    stage: "校验环境",
    message: mode === "update" ? "正在检查并升级 CLI…" : "正在准备安装 CLI…",
    startedAt: Date.now(),
    finishedAt: 0,
    exitCode: null,
    error: "",
    cancelled: false,
    onUpdate,
    proc: null,
    rawTail: "",
    releaseLock,
  };
  setCliInstallSession(id, session);

  let proc;
  try {
    proc = spawnInstall(spec.args);
  } catch (err) {
    session.status = "failed";
    session.error = err?.message || String(err);
    session.finishedAt = Date.now();
    releaseLock();
    emit(session);
    return { ok: false, error: session.error, install: publicInstall(session) };
  }
  session.proc = proc;

  const handleChunk = (chunk) => {
    if (session.cancelled) return;
    const text = chunk.toString("utf8");
    session.rawTail = (session.rawTail + text).slice(-4_000);
    const progress = parseInstallProgress(text, session.percent);
    let changed = false;
    if (progress.percent > session.percent) {
      session.percent = progress.percent;
      changed = true;
    }
    if (progress.stage && progress.stage !== session.stage) {
      session.stage = progress.stage;
      session.message = `${progress.stage}…`;
      changed = true;
    }
    if (changed) emit(session);
  };
  proc.stdout?.on("data", handleChunk);
  proc.stderr?.on("data", handleChunk);

  proc.on("error", (err) => {
    if (session.cancelled) return;
    session.status = "failed";
    session.error = err?.message || String(err);
    session.stage = "安装失败";
    session.message = session.error;
    session.finishedAt = Date.now();
    releaseLock();
    emit(session);
  });

  proc.on("close", (code) => {
    session.closed = true;
    // The binary swap is over: the engine may be used (and upgraded) again.
    releaseLock();
    if (session.cancelled) return;
    session.exitCode = code;
    session.finishedAt = Date.now();
    if (code === 0) {
      session.status = "succeeded";
      session.percent = 100;
      session.stage = "安装完成";
      session.message = mode === "update" ? "CLI 升级完成" : "CLI 安装完成";
    } else {
      session.status = "failed";
      session.stage = "安装失败";
      const tail = session.rawTail
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(-2)
        .join(" ");
      session.error = tail || `安装进程退出（code=${code ?? "unknown"}）`;
      session.message = session.error;
    }
    emit(session);
  });

  emit(session);
  return { ok: true, install: publicInstall(session) };
}
