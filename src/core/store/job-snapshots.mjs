import fs from "node:fs";
import path from "node:path";

export const STATUS_SUFFIX = ".status.json";
const RECONCILE_INTERVAL_MS = 15_000;
const IO_BATCH_SIZE = 32;
// Long-running daemons must not keep every historical snapshot body in RAM. Only the newest
// 500 bodies stay cached; older entries keep their lightweight index metadata and are re-read
// from disk on demand (asynchronously, in the normal IO batch).
export const MAX_CACHED_SNAPSHOTS = 500;
const diskIndexes = new WeakMap();

function diskIndex(owner) {
  if (!diskIndexes.has(owner)) {
    diskIndexes.set(owner, { entries: new Map(), sorted: null, scan: null, nextCheck: 0, snapshotOrder: new Map(), inFlight: new Set() });
  }
  return diskIndexes.get(owner);
}

/** Mark a full snapshot body as most-recently used. */
function rememberSnapshot(index, item) {
  index.snapshotOrder.delete(item.jobId);
  index.snapshotOrder.set(item.jobId, item);
}

/**
 * Evict the oldest cached snapshot BODIES once the bound is exceeded. The entry itself (path,
 * identity, mtime) survives, so the next read rehydrates only the rows that are actually shown.
 *
 * A body that is currently being projected (in-flight read) is never evicted: dropping it mid-read
 * would silently lose that row instead of rehydrating it.
 */
function trimSnapshotCache(index) {
  const order = index.snapshotOrder;
  if (order.size <= MAX_CACHED_SNAPSHOTS) return;
  const evictable = [...order.entries()].filter(([jobId]) => !index.inFlight.has(jobId));
  let excess = order.size - MAX_CACHED_SNAPSHOTS;
  for (const [jobId, item] of evictable) {
    if (excess <= 0) break;
    order.delete(jobId);
    if (index.entries.get(jobId) === item) delete item.snapshot;
    excess -= 1;
  }
}

function fileIdentity(stat) {
  return `${stat.mtimeMs}:${stat.size}:${stat.ino}:${stat.birthtimeMs}`;
}

async function mapInBatches(items, visit) {
  for (let i = 0; i < items.length; i += IO_BATCH_SIZE) {
    await Promise.all(items.slice(i, i + IO_BATCH_SIZE).map(visit));
  }
}

async function reconcileIndex(index, jobsDir, localChanges) {
  let files;
  try {
    files = await fs.promises.readdir(jobsDir);
  } catch (error) {
    if (error.code !== "ENOENT") return;
    files = [];
  }
  const next = new Map();
  await mapInBatches(files.filter((file) => file.endsWith(STATUS_SUFFIX) && file !== STATUS_SUFFIX), async (file) => {
    const jobId = file.slice(0, -STATUS_SUFFIX.length);
    const fullPath = path.join(jobsDir, file);
    const previous = index.entries.get(jobId);
    let stat;
    try { stat = await fs.promises.stat(fullPath); } catch (error) {
      if (error.code !== "ENOENT" && previous) next.set(jobId, previous);
      return;
    }
    if (!stat.isFile()) return;
    const identity = fileIdentity(stat);
    next.set(jobId, previous?.identity === identity ? previous : { jobId, fullPath, identity, mtimeMs: stat.mtimeMs });
  });
  // Preserve daemon writes and rollbacks that landed during the asynchronous scan.
  for (const jobId of localChanges) {
    const current = index.entries.get(jobId);
    if (current) next.set(jobId, current);
    else next.delete(jobId);
  }
  if (next.size !== index.entries.size || [...next].some(([id, item]) => index.entries.get(id) !== item)) {
    index.entries = next;
    for (const id of [...index.snapshotOrder.keys()]) if (!next.has(id)) index.snapshotOrder.delete(id);
    index.sorted = null;
  }
}

function loadSnapshot(item, index) {
  if (item.snapshot !== undefined) {
    if (index) rememberSnapshot(index, item);
    return item.snapshot;
  }
  item.loading ??= (async () => {
    let handle;
    try {
      handle = await fs.promises.open(item.fullPath, "r");
      if (fileIdentity(await handle.stat()) !== item.identity) return;
      const raw = await handle.readFile("utf8");
      if (fileIdentity(await handle.stat()) !== item.identity) return;
      try {
        const snapshot = JSON.parse(raw);
        item.snapshot = snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) ? snapshot : null;
        if (index && item.snapshot) rememberSnapshot(index, item);
      } catch {
        item.snapshot = null;
      }
    } catch (error) {
      if (error.code === "ENOENT") item.snapshot = null;
    } finally {
      await handle?.close().catch(() => {});
      delete item.loading;
    }
  })();
  return item.loading;
}

export function cacheJobSnapshot(store, jobId, fullPath, snapshot, stat) {
  const index = diskIndex(store);
  if (stat) {
    const item = { jobId, fullPath, snapshot, identity: fileIdentity(stat), mtimeMs: stat.mtimeMs };
    index.entries.set(jobId, item);
    if (snapshot) rememberSnapshot(index, item);
    else index.snapshotOrder.delete(jobId);
    trimSnapshotCache(index);
  } else {
    index.entries.delete(jobId);
    index.snapshotOrder.delete(jobId);
  }
  index.scan?.localChanges.add(jobId);
  index.sorted = null;
}

export async function readSnapshotPage(store, limit, seenIds, now, cutoff = 0) {
  const jobsDir = path.join(store.dataDir, "jobs");
  const index = diskIndex(store);
  if (!index.scan && index.nextCheck <= now) {
    const localChanges = new Set();
    index.nextCheck = now + RECONCILE_INTERVAL_MS;
    index.scan = { localChanges, done: reconcileIndex(index, jobsDir, localChanges).finally(() => { index.scan = null; }) };
  }
  if (index.scan) await index.scan.done;
  index.sorted ??= [...index.entries.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const candidates = [];
  for (const item of index.sorted) {
    if (cutoff && item.mtimeMs < cutoff) break;
    if (seenIds.has(item.jobId)) continue;
    candidates.push(item);
    if (candidates.length >= Math.max(limit * 2, 40)) break;
  }
  const missing = candidates.filter((item) => item.snapshot === undefined);
  // Rows that are being projected must survive a concurrent eviction (see trimSnapshotCache).
  for (const item of candidates) index.inFlight.add(item.jobId);
  try {
    if (missing.length) await mapInBatches(missing, (item) => loadSnapshot(item, index));
    // Retain references for this page while the cache trims its own copies.
    return candidates.filter(item => item.snapshot && index.entries.get(item.jobId) === item)
      .map(({ jobId, snapshot, mtimeMs }) => ({ jobId, snapshot, mtimeMs }));
  } finally {
    for (const item of candidates) index.inFlight.delete(item.jobId);
    // Trim only after the current page has been materialized, so a wide read never evicts a
    // snapshot it is still projecting. Evicted bodies are re-read lazily on the next request.
    trimSnapshotCache(index);
  }
}
