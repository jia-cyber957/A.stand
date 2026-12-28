import { listCliInstallSources } from "./sources.mjs";
import { detectEngines } from "../paths.mjs";

const UPDATE_CACHE_TTL_MS = 10 * 60_000;
const UPDATE_FETCH_TIMEOUT_MS = 5_000;
const RELEASE_NOTES_LIMIT = 12_000;
const GITHUB_RELEASES_URL = "https://api.github.com/repos/jia-cyber957/A.stand/releases/latest";

// Every manifest entry with a real install/upgrade source (npm package or install script), not a
// hard-coded shortlist. Registry probing only runs for the npm-backed subset.
const CLI_INSTALL_SOURCES = Object.freeze(listCliInstallSources());
const NPM_UPDATE_SOURCES = Object.freeze(CLI_INSTALL_SOURCES.filter(
  ({ source, packageName }) => source === "npm" && Boolean(packageName)
));

let updateCache = { ts: 0, key: "", value: null };
let cliUpdateCache = { ts: 0, key: "", value: null };

export { CLI_INSTALL_SOURCES, NPM_UPDATE_SOURCES };

async function fetchJson(url) {
  if (typeof fetch !== "function") throw new Error("fetch unavailable");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPDATE_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "application/json", "User-Agent": "A.stand-update-check" },
    });
    if (!response?.ok) return null;
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

export function compareVersions(a, b) {
  const parse = (value) => {
    const match = String(value || "").match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
    return match ? [Number(match[1] || 0), Number(match[2] || 0), Number(match[3] || 0)] : [0, 0, 0];
  };
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

export function safeUpdateUrl(value) {
  if (typeof value !== "string" || value.length > 2048 || !/^https:\/\/[^/\s]/i.test(value)
      || /[\s\x00-\x1f\x7f\\"'<>]/u.test(value)) return "";
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}

function emptyUpdateResult(currentVersion) {
  const engines = [];
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    app: {
      currentVersion: String(currentVersion || ""), latestVersion: "", updateAvailable: false, hasUpdate: false,
      releaseNotes: "", releaseUrl: "", assets: { portableZipUrl: "", standaloneZipUrl: "", installerExeUrl: "" },
    },
    engines,
    clis: engines,
  };
}

/** One structured row per installed CLI, including its immutable install metadata. */
function cliUpdateRow(manifestSource, detectedVersion) {
  return {
    engineId: manifestSource.engineId,
    id: manifestSource.engineId,
    name: manifestSource.name,
    label: manifestSource.label,
    labelZh: manifestSource.labelZh,
    packageName: manifestSource.packageName,
    currentVersion: String(detectedVersion || ""),
    latestVersion: "",
    hasUpdate: false,
    updateAvailable: false,
    inAppUpgradable: Boolean(manifestSource.inAppUpgradable),
    source: manifestSource.source,
    installCmd: manifestSource.installCmd,
    downloadUrl: manifestSource.downloadUrl,
  };
}

function isInstalledWithVersion(detected) {
  return Boolean(detected?.installed && detected?.version);
}

/**
 * Read installed-version rows from the Wave-0 manifest and query the npm registry for every
 * npm-backed CLI in parallel (not a hard-coded shortlist). Script/manual installers cannot be
 * version-compared, so their official commands stay available through `listCliInstallSources()`.
 */
export async function collectCliUpdates(detectedEngines = {}, fetchImpl = fetchJson) {
  const rows = new Array(CLI_INSTALL_SOURCES.length);
  const pending = [];
  CLI_INSTALL_SOURCES.forEach((manifestSource, index) => {
    // Only npm-backed CLIs have a machine-readable latest version. Script/manual installers stay
    // available through `listCliInstallSources()` for their official install command.
    if (manifestSource.source !== "npm" || !manifestSource.packageName) return;
    const detected = detectedEngines?.[manifestSource.engineId];
    if (!isInstalledWithVersion(detected)) return;
    const row = cliUpdateRow(manifestSource, detected.version);
    rows[index] = row;
    const registryUrl = `https://registry.npmjs.org/${manifestSource.packageName.replace("/", "%2F")}/latest`;
    pending.push(
      fetchImpl(registryUrl)
        .then((pkg) => {
          const latest = String(pkg?.version || "").trim();
          if (!latest) return;
          row.latestVersion = latest;
          row.hasUpdate = row.updateAvailable = compareVersions(latest, row.currentVersion) > 0;
        })
        .catch(() => {})
    );
  });
  await Promise.allSettled(pending);
  return rows.filter(Boolean);
}

function detectionCacheKey(detectedEngines) {
  return JSON.stringify(Object.entries(detectedEngines || {})
    .map(([id, detected]) => [id, Boolean(detected?.installed), String(detected?.version || "")])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * CLI-only update check used by the background upgrade queue. Same 10-minute cache semantics as
 * `checkUpdates`, but it never needs the desktop release feed.
 */
export async function checkCliUpdates({ detectedEngines = {}, force = false } = {}) {
  const key = detectionCacheKey(detectedEngines);
  const now = Date.now();
  if (!force && cliUpdateCache.value && cliUpdateCache.key === key && now - cliUpdateCache.ts < UPDATE_CACHE_TTL_MS) {
    return { ...cliUpdateCache.value, cached: true };
  }
  const checkedAt = new Date().toISOString();
  let clis = [];
  try {
    clis = await collectCliUpdates(detectedEngines);
  } catch {
    clis = [];
  }
  const value = { ok: true, checkedAt, engines: clis, clis };
  cliUpdateCache = { ts: Date.now(), key, value };
  return { ...value, cached: false };
}

export function getCachedCliUpdates(detectedEngines = {}) {
  const key = detectionCacheKey(detectedEngines);
  if (cliUpdateCache.value && cliUpdateCache.key === key && Date.now() - cliUpdateCache.ts < UPDATE_CACHE_TTL_MS) {
    return cliUpdateCache.value.clis;
  }
  return null;
}

export function releasePlatform(platform = process.platform, arch = process.arch) {
  const osName = { win32: "win", linux: "linux", darwin: "macos" }[platform];
  return osName && ["x64", "arm64"].includes(arch) ? `${osName}-${arch}` : "";
}

export function selectReleaseAssets(assets, platform = process.platform, arch = process.arch) {
  const selected = { portableZipUrl: "", standaloneZipUrl: "", installerExeUrl: "" };
  const target = releasePlatform(platform, arch);
  if (!target || !Array.isArray(assets)) return selected;
  const archive = platform === "win32" ? "zip" : "tar.gz";
  const find = (names) => {
    for (const name of names) {
      for (const asset of assets) {
        if (asset?.name?.toLowerCase?.() !== name) continue;
        const url = safeUpdateUrl(asset.browser_download_url);
        if (url && new URL(url).pathname.toLowerCase().endsWith(`/${name}`)) return url;
      }
    }
    return "";
  };
  const legacy = target === "win-x64";
  selected.standaloneZipUrl = find([`a.stand-${target}-standalone.${archive}`, ...(legacy ? ["a.stand-standalone.zip"] : [])]);
  selected.portableZipUrl = find([`a.stand-${target}-portable.${archive}`, ...(legacy ? ["a.stand-portable.zip"] : [])]);
  const native = { win32: ["setup.exe"], linux: ["appimage", "deb"], darwin: ["dmg"] }[platform];
  const installers = native.map((extension) => `a.stand-${target}${extension === "setup.exe" ? "-" : "."}${extension}`);
  const installer = find(legacy ? [...installers, "a.stand-setup.exe"] : installers);
  if (platform === "win32") selected.installerExeUrl = installer;
  else if (installer) selected.nativePackageUrl = installer;
  return selected;
}

function applyRelease(app, release, platform, arch) {
  const latest = (release?.tag_name || release?.name);
  if (typeof latest !== "string" || !latest.trim()) return;
  app.latestVersion = latest.trim().slice(0, 128);
  app.hasUpdate = app.updateAvailable = compareVersions(app.latestVersion, app.currentVersion) > 0;
  app.releaseUrl = safeUpdateUrl(release.html_url);
  if (typeof release.body === "string") {
    // The console displays plain text, with HTML escaping at render time.
    app.releaseNotes = release.body.slice(0, RELEASE_NOTES_LIMIT)
      .replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, "").trim();
  }
  app.assets = selectReleaseAssets(release.assets, platform, arch);
}

async function runUpdateCheck({ currentVersion, detectedEngines, platform, arch }) {
  const result = emptyUpdateResult(currentVersion);
  const pending = [];
  pending.push(
    fetchJson(GITHUB_RELEASES_URL)
      .then((release) => applyRelease(result.app, release, platform, arch))
      .catch(() => {})
  );
  const clis = await collectCliUpdates(detectedEngines);
  result.engines.push(...clis);
  // Share the freshly-checked latest versions with the background upgrade queue so a single
  // upgrade started right after "Check for updates" can pin the exact target version.
  cliUpdateCache = {
    ts: Date.now(),
    key: detectionCacheKey(detectedEngines),
    value: { ok: true, checkedAt: result.checkedAt, engines: clis, clis },
  };
  await Promise.allSettled(pending);
  return result;
}

/**
 * Lightweight update check: 5 s per request, 10 min in-memory cache, never throws or blocks UI
 * startup. Failed sources are silently omitted.
 */
export async function checkUpdates(options) {
  const { currentVersion = "", force = false, platform = process.platform, arch = process.arch } = options || {};
  let { detectedEngines = {} } = options || {};
  if (force) {
    // The ordinary detector is cache-only now. Only the user's explicit update check may
    // fill missing installed versions; read-only/startup checks never start a CLI.
    const custom = Object.values(detectedEngines).filter((info) => info?.custom);
    detectedEngines = { ...detectedEngines };
    for (const [id, info] of Object.entries(detectedEngines)) {
      if (!info?.installed || info.version || !info.binaryPath) continue;
      const detected = detectEngines(true, options?.dataDir || "", custom, { engineId: id });
      if (detected[id]?.version) detectedEngines[id] = { ...info, version: detected[id].version };
    }
  }
  const key = JSON.stringify([currentVersion, detectedEngines, platform, arch]);
  const now = Date.now();
  if (!force && updateCache.value && (!options || updateCache.key === key) && now - updateCache.ts < UPDATE_CACHE_TTL_MS) {
    return { ...updateCache.value, cached: true };
  }
  try {
    const value = await runUpdateCheck({ currentVersion, detectedEngines, platform, arch });
    updateCache = { ts: Date.now(), key, value };
    return { ...value, cached: false };
  } catch {
    return { ...emptyUpdateResult(currentVersion), cached: false };
  }
}

export function clearUpdateCache() {
  updateCache = { ts: 0, key: "", value: null };
  cliUpdateCache = { ts: 0, key: "", value: null };
}
