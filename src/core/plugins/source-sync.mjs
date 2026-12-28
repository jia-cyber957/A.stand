import { permissionDelta, permissionFingerprint } from "./manifest.mjs";
import { publicPending, sanitizePending } from "./pending-update.mjs";
import { applyCandidate } from "./install-flow.mjs";

/**
 * Bounded source-directory scan of installed plugins.
 *
 * One scan per start-up plus a low-frequency sweep: SSE renders and API listings read the
 * in-memory registry only, so they never touch a user source directory.
 */
export const SOURCE_SCAN_INTERVAL = 10 * 60_000;
export const SOURCE_START_DELAY = 2_000;

export async function scanEntry(registry, entry) {
  const id = entry.manifest.id;
  if (!entry.sourcePath) return { id, sourceBound: false, status: "unbound" };
  let bundle;
  try {
    bundle = await registry.readPackage(entry.sourcePath);
  } catch {
    return { id, sourceBound: true, status: "error" };
  }
  if (bundle.manifest.id !== id) return { id, sourceBound: true, status: "error" };
  if (bundle.digest === entry.digest) {
    if (entry.pendingUpdate) {
      const next = new Map(registry.entries).set(id, { ...entry, pendingUpdate: undefined });
      await registry.persist(next);
      registry.options.onQuotaChange?.(id);
    }
    return { id, sourceBound: true, status: "current", version: entry.manifest.version };
  }
  const delta = permissionDelta(entry.manifest, bundle.manifest);
  if (!delta.addedDomains.length && !delta.addedPermissions.length) {
    try {
      await applyCandidate(registry, entry, bundle);
    } catch {
      return { id, sourceBound: true, status: "error" };
    }
    registry.options.onQuotaChange?.(id);
    return { id, sourceBound: true, status: "updated", version: bundle.manifest.version };
  }
  const pending = sanitizePending({
    version: bundle.manifest.version, addedDomains: delta.addedDomains,
    addedPermissions: delta.addedPermissions, digest: bundle.digest,
    permissions: permissionFingerprint(bundle.manifest),
  });
  if (!pending) return { id, sourceBound: true, status: "error" };
  const previous = entry.pendingUpdate;
  if (!previous || previous.digest !== pending.digest || previous.permissions !== pending.permissions ||
      previous.version !== pending.version) {
    await registry.persist(new Map(registry.entries).set(id, { ...entry, pendingUpdate: pending }));
    registry.options.onQuotaChange?.(id);
  }
  return { id, sourceBound: true, status: "pending", pendingUpdate: publicPending(pending) };
}

export function sync(registry, id) {
  return registry.serial(async () => {
    const entries = id ? [registry.require(id)] : [...registry.entries.values()].filter((entry) => entry.sourcePath);
    const results = [];
    for (const entry of entries) {
      try {
        results.push(await scanEntry(registry, entry));
      } catch {
        results.push({ id: entry.manifest.id, sourceBound: Boolean(entry.sourcePath), status: "error" });
      }
    }
    registry.lastSourceScanAt = Date.now();
    return results;
  });
}

export function scanBoundSources(registry, { automatic = false } = {}) {
  if (automatic && registry.lastSourceScanAt && Date.now() - registry.lastSourceScanAt < SOURCE_SCAN_INTERVAL) {
    return Promise.resolve([]);
  }
  return registry.serial(async () => {
    if (registry.closed) return [];
    registry.lastSourceScanAt = Date.now();
    const results = [];
    for (const entry of registry.entries.values()) {
      if (!entry.sourcePath) continue;
      try {
        results.push(await scanEntry(registry, entry));
      } catch {
        results.push({ id: entry.manifest.id, sourceBound: true, status: "error" });
      }
    }
    return results;
  });
}

export function scheduleSourceScan(registry) {
  if (registry.closed || registry.sourceScanTimer) return;
  if (![...registry.entries.values()].some((entry) => entry.sourcePath)) return;
  registry.sourceScanTimer = setTimeout(() => {
    registry.sourceScanTimer = null;
    void scanBoundSources(registry, { automatic: true }).catch(() => {}).finally(() => {
      if (registry.closed) return;
      registry.sourceScanTimer = setTimeout(() => {
        registry.sourceScanTimer = null;
        void scanBoundSources(registry, { automatic: true }).catch(() => {}).finally(() => scheduleSourceScan(registry));
      }, SOURCE_SCAN_INTERVAL);
      registry.sourceScanTimer.unref?.();
    });
  }, SOURCE_START_DELAY);
  registry.sourceScanTimer.unref?.();
}
