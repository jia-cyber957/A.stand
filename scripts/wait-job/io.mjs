import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function readStatus(dataDir, jobId) {
  return readJson(path.join(dataDir, "jobs", `${jobId}.status.json`));
}

// Re-read settings.json live so mid-flight UI changes (e.g. 5min -> 15min or 0=off) apply immediately,
// while respecting an explicit CLI --stall-sec unless settings.json is modified mid-flight.
export function readLiveLimits(dataDir, baseOpts, startedAt) {
  const settingsFile = path.join(dataDir, "settings.json");
  const s = readJson(settingsFile);
  let stallSec = baseOpts.stallSec;
  let longRunMin = baseOpts.longRunMin;
  if (s && typeof s === "object" && !Array.isArray(s)) {
    let modifiedAfterStart = false;
    try {
      modifiedAfterStart = fs.statSync(settingsFile).mtimeMs > startedAt;
    } catch {}
    const liveSilent = Number(s.silentCheckinMin);
    if ((!baseOpts.stallSecExplicit || modifiedAfterStart) && Number.isFinite(liveSilent) && liveSilent >= 1 && liveSilent <= 30) {
      stallSec = Math.max(60, Math.round(liveSilent * 60));
    }
    const liveLongRun = Number(s.longRunCheckinMin);
    if (Number.isFinite(liveLongRun) && liveLongRun >= 0 && liveLongRun <= 120) {
      longRunMin = Math.round(liveLongRun);
    }
  }
  return { stallSec, stallMs: stallSec * 1000, longRunMin, longRunMs: longRunMin > 0 ? longRunMin * 60_000 : 0 };
}

export function checkpointPath(dataDir, jobId) {
  return path.join(dataDir, "jobs", `${jobId}.checkpoint.json`);
}

export function readCheckpoint(dataDir, jobId) {
  const raw = readJson(checkpointPath(dataDir, jobId));
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
}

// Atomic write so a concurrent doorbell never observes a half-written checkpoint.
export function writeCheckpoint(dataDir, jobId, next) {
  const target = checkpointPath(dataDir, jobId);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
    fs.renameSync(tmp, target);
    return true;
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    return false;
  }
}

export function makeRearmToken() {
  try {
    return `rearm_${crypto.randomBytes(8).toString("hex")}`;
  } catch {
    return `rearm_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  }
}

// Atomic claim so two doorbells watching the same job never emit duplicate long-run check-ins.
export function claimLongRunCheckin(dataDir, jobId, anchorAt) {
  const target = path.join(dataDir, "jobs", `${jobId}.${anchorAt}.longrun.claim`);
  try {
    fs.writeFileSync(target, String(process.pid), { flag: "wx" });
    return true;
  } catch (err) {
    return err?.code !== "EEXIST";
  }
}
