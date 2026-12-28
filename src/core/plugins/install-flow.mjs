import { manifestRequiresSpecial, permissionDelta, permissionFingerprint, publicManifest } from "./manifest.mjs";
import { activatePluginPackage, isLocalPluginPath, stagePluginPackage } from "./storage.mjs";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * Preview / install pipeline of the plugin registry.
 *
 * Kept out of `registry.mjs` so the registry stays a small state machine: every function here
 * takes the registry as its first argument and only uses its documented fields (`entries`,
 * `previews`, `paths`, `serial`, `persist`, `require`, `readPackage`, `invalidateQuota`,
 * `credentials`, `scheduleSourceScan`, `options`).
 */

export const MAX_PLUGINS = 32;
export const MAX_PREVIEWS = 4;
export const PREVIEW_TTL = 5 * 60_000;

export async function inspectSource(registry, source) {
  const bundle = await registry.readPackage(source);
  let bound = null;
  try {
    if ((await fs.lstat(source)).isDirectory()) {
      const real = await fs.realpath(source);
      if (!isLocalPluginPath(real)) throw new Error("Choose a local plugin folder");
      bound = real;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return { bundle, sourcePath: bound };
}

export function preview(registry, input) {
  return registry.serial(async () => {
    let source;
    let sourcePath = null;
    let targetId = null;
    let isUpdate = false;
    let current = null;
    if (typeof input === "string" && input) {
      const inspected = await inspectSource(registry, path.resolve(input));
      source = path.resolve(input);
      sourcePath = inspected.sourcePath;
      if (registry.entries.has(inspected.bundle.manifest.id)) throw new Error("Plugin is already installed");
    } else if (input && typeof input === "object" && typeof input.pluginId === "string") {
      current = registry.require(input.pluginId);
      if (!current.sourcePath) {
        throw new Error("Plugin source is not bound to a directory. Import a package again to update it.");
      }
      source = current.sourcePath;
      sourcePath = current.sourcePath;
      targetId = current.manifest.id;
      isUpdate = true;
    } else {
      throw new Error("Choose an absolute plugin folder or ZIP path");
    }
    const inspected = isUpdate ? await inspectSource(registry, source) : { bundle: await registry.readPackage(source) };
    const bundle = inspected.bundle;
    if (targetId && bundle.manifest.id !== targetId) {
      throw new Error("Plugin source changed its plugin ID, review the source again");
    }
    const delta = current ? permissionDelta(current.manifest, bundle.manifest) : { addedDomains: [], addedPermissions: [] };
    const requiresSpecialConfirmation = current
      ? delta.addedDomains.length > 0 || delta.addedPermissions.length > 0
      : manifestRequiresSpecial(bundle.manifest);
    const now = Date.now();
    for (const [key, pending] of registry.previews) if (pending.expires <= now) registry.previews.delete(key);
    if (registry.previews.size >= MAX_PREVIEWS) registry.previews.delete(registry.previews.keys().next().value);
    const previewToken = randomUUID();
    registry.previews.set(previewToken, {
      bundle, expires: now + PREVIEW_TTL, source, sourcePath, targetId, isUpdate, requiresSpecialConfirmation,
      permissions: permissionFingerprint(bundle.manifest),
    });
    return {
      previewToken, plugin: publicManifest(bundle.manifest), requiresSpecialConfirmation,
      ...(isUpdate && { isUpdate: true, addedDomains: delta.addedDomains, addedPermissions: delta.addedPermissions }),
    };
  });
}

export async function pruneCredentials(registry, id, manifest) {
  const configured = await registry.credentials.configured();
  const declared = new Set(manifest.credentials.map((slot) => slot.id));
  for (const key of configured) {
    if (!key.startsWith(`${id}/`)) continue;
    const slot = key.slice(id.length + 1);
    if (!declared.has(slot)) await registry.credentials.delete(id, slot).catch(() => {});
  }
}

export function install(registry, previewToken, confirmed, confirmedSpecial) {
  return registry.serial(async () => {
    if (confirmed !== true) throw new Error("Confirm the plugin permissions before installing");
    const preview = registry.previews.get(previewToken);
    if (!preview || preview.expires <= Date.now()) {
      registry.previews.delete(previewToken);
      throw new Error("Plugin preview expired, review the package again");
    }
    if (preview.requiresSpecialConfirmation && confirmedSpecial !== true) {
      throw new Error("Confirm the plugin special permissions before installing");
    }
    let bundle;
    try {
      bundle = await registry.readPackage(preview.source);
    } catch {
      registry.previews.delete(previewToken);
      throw new Error("Plugin preview expired, review the package again");
    }
    // The confirmation is bound to the exact reviewed candidate: a source that changed after
    // preview (or a stale/forged preview token) can never be installed.
    if (bundle.digest !== preview.bundle.digest ||
        permissionFingerprint(bundle.manifest) !== preview.permissions) {
      registry.previews.delete(previewToken);
      throw new Error("Plugin source changed since review, review the package again");
    }
    const { manifest, digest } = bundle;
    let current = null;
    if (preview.isUpdate) {
      current = registry.require(preview.targetId);
      if (current.manifest.id !== manifest.id) {
        throw new Error("Plugin source changed its plugin ID, review the source again");
      }
    } else if (registry.entries.has(manifest.id)) {
      throw new Error("Plugin is already installed");
    }
    if (!current && registry.entries.size >= MAX_PLUGINS) throw new Error("Plugin limit reached");
    const entry = current
      ? { ...current, manifest, digest, ...(preview.sourcePath && { sourcePath: preview.sourcePath }),
        ...(current.specialApproved === true || (confirmedSpecial === true && manifestRequiresSpecial(manifest))
          ? { specialApproved: true } : {}) }
      : { manifest, digest, enabled: false, ...(preview.sourcePath && { sourcePath: preview.sourcePath }),
        ...(confirmedSpecial === true && manifestRequiresSpecial(manifest) ? { specialApproved: true } : {}) };
    if (current) delete entry.pendingUpdate;
    const next = new Map(registry.entries).set(manifest.id, entry);
    const stage = await stagePluginPackage(registry.paths, bundle);
    let activation;
    try {
      activation = await activatePluginPackage(registry.paths, manifest.id, stage);
      await registry.persist(next);
    } catch (error) {
      if (activation) await activation.rollback();
      else await fs.rm(stage, { recursive: true, force: true });
      throw error;
    }
    await activation.commit();
    if (current) {
      await pruneCredentials(registry, manifest.id, manifest);
      await registry.invalidateQuota(manifest.id);
    }
    registry.previews.delete(previewToken);
    registry.scheduleSourceScan();
    return publicManifest(manifest);
  });
}

export async function applyCandidate(registry, entry, bundle) {
  const nextEntry = { ...entry, manifest: bundle.manifest, digest: bundle.digest };
  delete nextEntry.pendingUpdate;
  const next = new Map(registry.entries).set(entry.manifest.id, nextEntry);
  const stage = await stagePluginPackage(registry.paths, bundle);
  let activation;
  try {
    activation = await activatePluginPackage(registry.paths, bundle.manifest.id, stage);
    await registry.persist(next);
  } catch (error) {
    if (activation) await activation.rollback();
    else await fs.rm(stage, { recursive: true, force: true });
    throw error;
  }
  await activation.commit();
  await pruneCredentials(registry, bundle.manifest.id, bundle.manifest);
  await registry.invalidateQuota(bundle.manifest.id);
  return nextEntry;
}
