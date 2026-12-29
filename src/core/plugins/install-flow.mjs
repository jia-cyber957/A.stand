import { manifestRequiresSpecial, permissionDelta, permissionFingerprint, publicManifest } from "./manifest.mjs";
import { activatePluginPackage, isLocalPluginPath, stagePluginPackage } from "./storage.mjs";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";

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

export function preview(registry, input) {
  return registry.serial(async () => {
    const current = typeof input?.pluginId === "string" ? registry.require(input.pluginId) : null;
    // A preinstalled signing plugin may predate explicit approval. Only approve its installed bytes.
    const installedOnly = current && !current.sourcePath;
    if (installedOnly && (current.specialApproved || !manifestRequiresSpecial(current.manifest))) {
      throw new Error("Plugin source is not bound to a directory");
    }
    const source = installedOnly ? registry.paths.installed(current.manifest.id) : current ? current.sourcePath : input;
    if (!isLocalPluginPath(source)) throw new Error("Choose an absolute plugin folder or ZIP path");
    const bundle = await registry.readPackage(source);
    const { id } = bundle.manifest;
    if (installedOnly && current.digest !== bundle.digest) throw new Error("Plugin installation changed");
    if (current && current.manifest.id !== id) throw new Error("Plugin source changed its plugin ID");
    if (!current && registry.entries.has(id)) throw new Error("Plugin is already installed");
    const sourcePath = (await fs.lstat(source)).isDirectory() ? await fs.realpath(source) : null;
    if (sourcePath && !isLocalPluginPath(sourcePath)) throw new Error("Choose a local plugin folder");
    const delta = current && permissionDelta(current.manifest, bundle.manifest);
    const requiresSpecialConfirmation = (!current?.specialApproved && manifestRequiresSpecial(bundle.manifest)) ||
      Boolean(delta && (delta.addedDomains.length || delta.addedPermissions.length));
    const now = Date.now();
    for (const [key, pending] of registry.previews) if (pending.expires <= now) registry.previews.delete(key);
    if (registry.previews.size >= MAX_PREVIEWS) registry.previews.delete(registry.previews.keys().next().value);
    const previewToken = randomUUID();
    registry.previews.set(previewToken, {
      digest: bundle.digest, expires: now + PREVIEW_TTL, source, sourcePath, current, requiresSpecialConfirmation,
      permissions: permissionFingerprint(bundle.manifest),
    });
    return {
      previewToken, plugin: publicManifest(bundle.manifest), requiresSpecialConfirmation,
      ...(installedOnly && { installedOnly: true }),
      ...(current && { isUpdate: true, addedDomains: delta.addedDomains, addedPermissions: delta.addedPermissions }),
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
    if (bundle.digest !== preview.digest ||
        permissionFingerprint(bundle.manifest) !== preview.permissions) {
      registry.previews.delete(previewToken);
      throw new Error("Plugin source changed since review, review the package again");
    }
    const { manifest } = bundle;
    let current = null;
    if (preview.current) {
      current = registry.require(manifest.id);
      if (current.digest !== preview.current.digest || current.sourcePath !== preview.current.sourcePath) {
        registry.previews.delete(previewToken);
        throw new Error("Plugin installation changed, sync again");
      }
    } else if (registry.entries.has(manifest.id)) {
      throw new Error("Plugin is already installed");
    }
    if (!current && registry.entries.size >= MAX_PLUGINS) throw new Error("Plugin limit reached");
    const entry = current || { enabled: false, ...(preview.sourcePath && { sourcePath: preview.sourcePath }) };
    const specialApproved = confirmedSpecial === true && manifestRequiresSpecial(manifest);
    if (current && !current.sourcePath) {
      await registry.persist(new Map(registry.entries).set(manifest.id, { ...current, specialApproved }));
      await registry.invalidateQuota(manifest.id);
    } else {
      await applyCandidate(registry, specialApproved ? { ...entry, specialApproved } : entry, bundle);
    }
    registry.previews.delete(previewToken);
    registry.scheduleSourceScan();
    return publicManifest(manifest);
  });
}

export async function applyCandidate(registry, entry, bundle) {
  const installed = registry.entries.has(bundle.manifest.id);
  const nextEntry = { ...entry, manifest: bundle.manifest, digest: bundle.digest };
  delete nextEntry.pendingUpdate;
  const next = new Map(registry.entries).set(bundle.manifest.id, nextEntry);
  const stage = await stagePluginPackage(registry.paths, bundle);
  let activation;
  try {
    if (installed) await registry.cancel(bundle.manifest.id);
    activation = await activatePluginPackage(registry.paths, bundle.manifest.id, stage);
    await registry.persist(next);
  } catch (error) {
    if (activation) await activation.rollback();
    else await fs.rm(stage, { recursive: true, force: true });
    throw error;
  }
  await activation.commit();
  if (installed) {
    await pruneCredentials(registry, bundle.manifest.id, bundle.manifest);
    await registry.invalidateQuota(bundle.manifest.id);
  }
  return nextEntry;
}
