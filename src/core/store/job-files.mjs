import fs from "node:fs";
import path from "node:path";
import { atomicWriteText, publishAtomicFile, safeReadJson } from "./fs-utils.mjs";
import { cacheJobSnapshot, STATUS_SUFFIX } from "./job-snapshots.mjs";

const jobFile = (store, id, suffix) => path.join(store.dataDir, "jobs", id + suffix);
export const jobLogPath = (store, id) => jobFile(store, id, ".log");
export const checkpointPath = (store, id) => jobFile(store, id, ".checkpoint.json");
export const jobOutputPath = (store, id) => path.join(store.dataDir, "outputs", id + ".txt");
export const hasJobOutput = (store, id) => fs.existsSync(jobOutputPath(store, id));

// Job JSON historically has no trailing newline. Config JSON retains its own formatting.
export function writeJobJson(target, value, options) {
  return atomicWriteText(target, JSON.stringify(value, null, 2), options);
}

export function safeReadCheckpoint(filePath) {
  const raw = safeReadJson(filePath, null);
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
}

export function readJobSnapshot(store, jobId) {
  return safeReadCheckpoint(jobFile(store, jobId, STATUS_SUFFIX));
}

export function writeJobSnapshot(store, snapshot) {
  const target = jobFile(store, snapshot.jobId, STATUS_SUFFIX);
  const stat = writeJobJson(target, snapshot, { identify: true });
  cacheJobSnapshot(store, snapshot.jobId, target, snapshot, stat);
}

// Publish the resume marker last. A failed handoff leaves the source job retriable and
// removes the new job from both disk and the live history index.
export function createJobFiles(store, snapshot, logHeader, checkpoint) {
  const { jobId } = snapshot;
  const log = jobLogPath(store, jobId);
  const status = jobFile(store, jobId, STATUS_SUFFIX);
  if (fs.existsSync(log) || fs.existsSync(status)) throw new Error("Job ID already in use: " + jobId);
  try {
    atomicWriteText(log, logHeader);
    writeJobSnapshot(store, snapshot);
    if (checkpoint) writeJobSnapshot(store, { ...checkpoint, resumedBy: jobId });
  } catch (error) {
    for (const file of [log, status]) {
      try { fs.unlinkSync(file); } catch {}
    }
    cacheJobSnapshot(store, jobId);
    throw error;
  }
}

export function readJobEvents(store, id) {
  const record = safeReadJson(jobFile(store, id, ".events.json"), null);
  return Array.isArray(record?.activities) ? record : null;
}

export function writeJobEvents(store, id, prompt, activities) {
  writeJobJson(jobFile(store, id, ".events.json"), { prompt, activities });
}

export function writeJobOutput(store, id, text) {
  const target = jobOutputPath(store, id);
  atomicWriteText(target, text);
  return target;
}

export function readJobText(filePath) {
  try { return fs.readFileSync(filePath, "utf8"); } catch { return ""; }
}

export function appendJobLog(filePath, text) {
  fs.appendFileSync(filePath, text, "utf8");
}

export function exportHandoffLog(store, job) {
  const dir = path.join(store.dataDir, "handoff-logs");
  const target = path.join(dir, job.jobId + ".log");
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("The handoff-logs path must be a directory.");
  // Never follow a pre-existing file link in the writable transcript directory.
  publishAtomicFile(target, tmp => fs.copyFileSync(job.logPath, tmp, fs.constants.COPYFILE_EXCL));
  return target;
}

function* statusFiles(store, cutoff = 0) {
  const dir = path.join(store.dataDir, "jobs");
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.endsWith(STATUS_SUFFIX)) continue;
    const id = name.slice(0, -STATUS_SUFFIX.length);
    if (!/^[a-zA-Z0-9_-]{3,48}$/.test(id)) continue;
    const file = path.join(dir, name);
    let mtime;
    if (cutoff) {
      try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
      if (mtime < cutoff) continue;
    }
    yield { id, file, mtime };
  }
}

export function* retainedSnapshots(store, cutoff) {
  for (const { id, file } of statusFiles(store, cutoff)) {
    const snapshot = safeReadCheckpoint(file);
    if (snapshot?.jobId === id) yield snapshot;
  }
}

export function recentJobIds(store, cutoff, limit) {
  return [...statusFiles(store, cutoff)].sort((a, b) => b.mtime - a.mtime).slice(0, limit).map(row => row.id);
}

// Older sessions may have their worktree recorded only in a job snapshot.
export function findSessionWorktree(store, sessionId, cwd = "") {
  const id = String(sessionId || "").trim();
  if (!id) return null;
  const wanted = cwd ? path.resolve(cwd) : "";
  let checked = 0;
  let best = null;
  for (const { file } of statusFiles(store)) {
    if (++checked > 500) break;
    const snap = safeReadCheckpoint(file);
    if (!snap?.worktree?.branch || snap.sessionId !== id) continue;
    if (wanted && ![snap.cwd, snap.worktree.effectiveCwd, snap.worktree.worktreeRoot]
      .some(value => typeof value === "string" && value && path.resolve(value) === wanted)) continue;
    const updatedAt = Number(snap.updatedAt || snap.startedAt || 0);
    if (!best || updatedAt >= best.updatedAt) best = { worktree: snap.worktree, updatedAt };
  }
  return best?.worktree || null;
}

// Startup is best-effort per file. A read-only or damaged history must not prevent daemon startup.
export function recoverInterruptedJob(store, snap, { manual, error, readLegacyLog }) {
  const finishedAt = Number(snap.updatedAt) || Date.now();
  const snapshot = {
    ...snap, status: "interrupted", finishedAt, updatedAt: Date.now(), error, hostInterrupted: !manual,
    ...(manual && { stopReason: "manual_stop" }),
    elapsedSec: Number(((finishedAt - (Number(snap.startedAt) || finishedAt)) / 1000).toFixed(1)),
  };
  const timeline = readJobEvents(store, snap.jobId) || readLegacyLog(snap.jobId);
  const prompt = typeof timeline?.prompt === "string" ? timeline.prompt : "";
  const activities = timeline?.activities || [];
  for (const activity of activities) {
    if (activity?.status === "running") activity.status = "interrupted";
  }
  try { writeJobEvents(store, snap.jobId, prompt, activities); } catch {}
  try { writeJobSnapshot(store, snapshot); } catch {}
  return { snapshot, prompt, activities };
}
