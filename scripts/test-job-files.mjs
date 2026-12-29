import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import {
  createJobFiles, exportHandoffLog, jobLogPath, readJobEvents, readJobSnapshot,
  retainedSnapshots, writeJobEvents, writeJobOutput, writeJobSnapshot,
} from "../src/core/store/job-files.mjs";
import { readSnapshotPage } from "../src/core/store/job-snapshots.mjs";
import { atomicWriteJson } from "../src/core/store/fs-utils.mjs";
import { createTempDir, removeTempDir } from "../tests/fixtures/temp-dirs.mjs";

function fixture(t) {
  const dataDir = createTempDir("astand-job-files-");
  t.after(() => removeTempDir(dataDir));
  return { dataDir, settings: {} };
}

function failRename(t, target) {
  const rename = fs.renameSync;
  return t.mock.method(fs, "renameSync", (tmp, to) => {
    if (to === target) throw new Error("simulated publication failure");
    return rename(tmp, to);
  });
}

test("job bytes and cached file identity survive atomic publication", { timeout: 5000 }, async t => {
  const store = fixture(t);
  const { dataDir } = store;
  const jobs = path.join(dataDir, "jobs");
  const jobId = "job_original";
  const snapshot = { jobId, status: "running", sandbox: "workspace-write", custom: "保留" };
  const activities = [{ type: "output", summary: "text" }];
  createJobFiles(store, snapshot, "header\n");
  writeJobEvents(store, jobId, "prompt", activities);
  const out = writeJobOutput(store, jobId, "out\nline");
  assert.equal(fs.readFileSync(out, "utf8"), "out\nline");
  assert.equal(fs.readFileSync(path.join(jobs, jobId + ".status.json"), "utf8"), JSON.stringify(snapshot, null, 2));
  assert.equal(fs.readFileSync(path.join(jobs, jobId + ".events.json"), "utf8"), JSON.stringify({ prompt: "prompt", activities }, null, 2));
  const config = path.join(dataDir, "config.json");
  atomicWriteJson(config, { lang: "zh" }, 0o600);
  assert.equal(fs.readFileSync(config, "utf8"), '{\n  "lang": "zh"\n}\n');
  if (process.platform !== "win32") assert.equal(fs.statSync(config).mode & 0o777, 0o600);

  const open = t.mock.method(fs.promises, "open");
  const rows = await readSnapshotPage(store, 10, new Set(), Date.now());
  assert.deepEqual(rows.map(row => row.snapshot), [snapshot]);
  assert.equal(open.mock.callCount(), 0, "the index should recognize the file after rename without rereading it");
});

test("failure to mark the old checkpoint rolls back new files and cached state, then permits retry", { timeout: 5000 }, async t => {
  const store = fixture(t);
  const jobs = path.join(store.dataDir, "jobs");
  const old = { jobId: "job_old", status: "interrupted", sessionId: "session" };
  const next = { jobId: "job_next", status: "running" };
  writeJobSnapshot(store, old);
  const page = async () => (await readSnapshotPage(store, 10, new Set(), Date.now())).map(row => row.snapshot);
  assert.deepEqual(await page(), [old]);
  const failure = failRename(t, path.join(jobs, "job_old.status.json"));
  assert.throws(() => createJobFiles(store, next, "header", old), /publication failure/);
  assert.deepEqual(fs.readdirSync(jobs), ["job_old.status.json"]);
  assert.deepEqual(readJobSnapshot(store, old.jobId), old);
  assert.deepEqual(await page(), [old]);
  failure.mock.restore();
  createJobFiles(store, next, "header", old);
  const resumed = { ...old, resumedBy: next.jobId };
  assert.deepEqual(readJobSnapshot(store, old.jobId), resumed);
  assert.deepEqual(new Set(await page()), new Set([resumed, next]));
});

test("failed output, event and handoff replacements preserve old files and clean temporary files", { timeout: 5000 }, t => {
  const store = fixture(t);
  const jobId = "job_atomic";
  const logPath = jobLogPath(store, jobId);
  createJobFiles(store, { jobId }, "original");
  const out = writeJobOutput(store, jobId, "original");
  writeJobEvents(store, jobId, "original", []);
  const copy = exportHandoffLog(store, { jobId, logPath });
  fs.appendFileSync(logPath, " more");
  for (const [target, save] of [
    [out, () => writeJobOutput(store, jobId, "replacement")],
    [path.join(store.dataDir, "jobs", jobId + ".events.json"), () => writeJobEvents(store, jobId, "replacement", [])],
    [copy, () => exportHandoffLog(store, { jobId, logPath })],
  ]) {
    const before = fs.readFileSync(target);
    const failure = failRename(t, target);
    assert.throws(save, /publication failure/);
    failure.mock.restore();
    assert.deepEqual(fs.readFileSync(target), before);
    assert.deepEqual(fs.readdirSync(path.dirname(target)).filter(name => name.endsWith(".tmp")), []);
  }
});

test("partial temporary writes are removed without replacing the last good snapshot", { timeout: 5000 }, t => {
  const store = fixture(t);
  const snapshot = { jobId: "job_partial", status: "running" };
  writeJobSnapshot(store, snapshot);
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (file, text, options) => {
    write(file, text.slice(0, 5), options);
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  });
  assert.throws(() => writeJobSnapshot(store, { ...snapshot, status: "completed" }), /disk full/);
  assert.deepEqual(readJobSnapshot(store, snapshot.jobId), snapshot);
  assert.deepEqual(fs.readdirSync(path.join(store.dataDir, "jobs")), ["job_partial.status.json"]);
});

test("startup rewrites orphan snapshots and events only, preserving legacy fields and manual stops", { timeout: 10000 }, async t => {
  const { dataDir } = fixture(t);
  const store = new RelayStore(dataDir);
  const jobs = path.join(dataDir, "jobs");
  const updatedAt = Date.now() - 5000;
  const base = { status: "running", pid: 0x7ffffffe, startedAt: updatedAt - 1234, updatedAt,
    sessionId: "fixture", modelId: "model", engine: "codex", cwd: dataDir, outputVersion: 3, legacy: "unchanged" };
  const orphan = { ...base, jobId: "job_orphan" };
  writeJobSnapshot(store, orphan);
  writeJobEvents(store, orphan.jobId, "prompt", [{ status: "running" }, { status: "done" }]);
  writeJobSnapshot(store, { ...base, jobId: "job_manual", stopReason: "manual_stop" });
  const live = { ...base, jobId: "job_live", pid: process.pid };
  writeJobSnapshot(store, live);
  fs.writeFileSync(path.join(jobs, "job_broken.status.json"), "{");
  fs.writeFileSync(path.join(jobs, "job_other.status.json"), JSON.stringify(orphan));
  assert.equal([...retainedSnapshots(store, 0)].length, 3);
  const relay = new RelayOrchestrator(store, null);
  t.after(async () => relay.shutdown());
  const restored = readJobSnapshot(store, orphan.jobId);
  assert.equal(restored.status, "interrupted");
  assert.equal(restored.hostInterrupted, true);
  assert.equal(restored.finishedAt, updatedAt);
  assert.equal(restored.elapsedSec, 1.2);
  assert.equal(restored.outputVersion, 3);
  assert.equal(restored.legacy, "unchanged");
  assert.deepEqual(readJobEvents(store, orphan.jobId), { prompt: "prompt", activities: [{ status: "interrupted" }, { status: "done" }] });
  const manual = readJobSnapshot(store, "job_manual");
  assert.equal(manual.hostInterrupted, false);
  assert.equal(manual.stopReason, "manual_stop");
  assert.deepEqual(readJobSnapshot(store, live.jobId), live);
  assert.equal(relay.jobs.has(live.jobId), false);
  const recovery = await relay.sessionAction({ action: "recover", jobIds: [orphan.jobId, manual.jobId] });
  assert.deepEqual(recovery.recovered.map(row => row.resumable), [true, false]);
});
