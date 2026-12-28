import { getCliManifest } from "../cli-catalog/manifest.mjs";
import { detectEngines } from "../paths.mjs";
import { clearVersionCache } from "../paths/version.mjs";
import { checkCliUpdates } from "./update-check.mjs";
import { cliInstallSource, isValidNpmPackageName, listCliInstallSources } from "./sources.mjs";

export const CLI_UPGRADE_MAX_BATCH = 64;
const VERSION_LOCK_RE = /^[0-9A-Za-z.+_~-]{1,64}$/;

/**
 * Build the fixed npm argv for one upgrade. Known registry versions are pinned
 * (`pkg@1.2.3`); a missing/unsafe version falls back to the `latest` dist-tag. User/UI input never
 * reaches argv verbatim.
 */
export function buildCliUpgradeSpec({ packageName, targetVersion = "", npmMajor = 0, allowScripts = [] } = {}) {
  if (!isValidNpmPackageName(packageName)) {
    return { ok: false, error: "Invalid npm package name" };
  }
  const lockedVersion = typeof targetVersion === "string" && VERSION_LOCK_RE.test(targetVersion) ? targetVersion : "";
  const packageSpec = lockedVersion ? `${packageName}@${lockedVersion}` : `${packageName}@latest`;
  const args = ["install", "-g", packageSpec, "--no-audit", "--no-fund", "--loglevel=http"];
  if (npmMajor >= 11 && Array.isArray(allowScripts) && allowScripts.length) {
    args.push(`--allow-scripts=${allowScripts.join(",")}`);
  }
  return { ok: true, command: "npm", args, packageName, packageSpec, lockedVersion };
}

export function buildCliUpgradeTarget({ engineId, manifest, detected, latestVersion = "" } = {}) {
  const install = manifest?.install || {};
  const source = cliInstallSource(install);
  return {
    engineId: String(engineId || manifest?.id || ""),
    name: manifest?.labelEn || manifest?.labelZh || String(engineId || ""),
    label: manifest?.labelEn || manifest?.labelZh || String(engineId || ""),
    labelZh: manifest?.labelZh || manifest?.labelEn || String(engineId || ""),
    packageName: source === "npm" ? install.npmPkg || "" : "",
    allowScripts: [...(install.allowScripts || [])],
    source,
    currentVersion: String(detected?.version || ""),
    targetVersion: String(latestVersion || ""),
    installCmd: install.installCmd || "",
    downloadUrl: install.downloadUrl || "",
    inAppUpgradable: source === "npm" && Boolean(install.inAppInstallable),
  };
}

/** Probe the real on-disk CLI version (version cache cleared first, so post-upgrade truth is fresh). */
export function probeCliInstalledVersion({ engineId, dataDir = "", customEngines = [] } = {}) {
  if (!engineId) return "";
  try {
    clearVersionCache();
    const detected = detectEngines(true, dataDir, customEngines, { engineId });
    return String(detected?.[engineId]?.version || "");
  } catch {
    return "";
  }
}

function knownUpgradeableIds(updateItems) {
  return updateItems
    .filter((item) => item?.hasUpdate && item?.inAppUpgradable && item?.source === "npm")
    .map((item) => String(item.engineId || item.id || ""))
    .filter(Boolean);
}

/**
 * Resolve request engine ids into immutable upgrade targets. `all` derives the set from the live
 * update result; explicit ids stay explicit so a single upgrade still works when a registry probe
 * failed and no `latestVersion` exists (the command then uses `@latest`).
 */
export async function resolveCliUpgradeTargets({
  engineIds = [],
  all = false,
  detectedEngines = null,
  updateItems = null,
  customEngines = [],
  dataDir = "",
  forceCheck = false,
  detect = detectEngines,
  check = checkCliUpdates,
} = {}) {
  let ids;
  if (all) {
    ids = null;
  } else {
    if (!Array.isArray(engineIds)) return { ok: false, error: "engineIds must be an array", items: [] };
    ids = [...new Set(engineIds.map((value) => String(value || "").trim()).filter(Boolean))];
    if (!ids.length) return { ok: false, error: "engineId is required", items: [] };
    if (ids.length > CLI_UPGRADE_MAX_BATCH) {
      return { ok: false, error: `At most ${CLI_UPGRADE_MAX_BATCH} CLIs can be upgraded at once`, items: [] };
    }
  }

  let detected = detectedEngines;
  if (!detected) {
    try {
      detected = detect(true, dataDir, customEngines);
    } catch {
      detected = {};
    }
  }
  let updates = updateItems;
  if (!Array.isArray(updates)) {
    // `all` must compare against the live registry. An explicit single/batch upgrade can start
    // immediately from manifest metadata (the command then uses @latest); callers that already
    // have a fresh check result pass it via updateItems to pin the exact target version.
    if (all) {
      try {
        const checked = await check({ detectedEngines: detected || {}, force: forceCheck });
        updates = checked?.clis || checked?.engines || [];
      } catch {
        updates = [];
      }
    } else {
      updates = [];
    }
  }
  const updateById = new Map((updates || []).map((item) => [String(item.engineId || item.id || ""), item]));

  if (all) {
    ids = [...new Set(knownUpgradeableIds(updates || []))];
    if (!ids.length) return { ok: true, items: [] };
  }

  const items = [];
  const rejected = [];
  for (const id of ids) {
    const manifest = getCliManifest(id);
    if (!manifest) {
      rejected.push(id);
      continue;
    }
    const source = cliInstallSource(manifest.install);
    if (source !== "npm" || !manifest.install?.inAppInstallable || !manifest.install?.npmPkg) {
      rejected.push(id);
      continue;
    }
    const update = updateById.get(id);
    items.push(buildCliUpgradeTarget({
      engineId: id,
      manifest,
      detected: detected?.[id],
      latestVersion: update?.latestVersion || "",
    }));
  }
  if (rejected.length) {
    return { ok: false, error: `These CLIs do not support in-app upgrade: ${rejected.join(", ")}`, items };
  }
  return { ok: true, items };
}

/** Manifest order, for stable UI/test snapshots. */
export function listUpgradeableCliSources() {
  return listCliInstallSources().filter((entry) => entry.inAppUpgradable);
}
