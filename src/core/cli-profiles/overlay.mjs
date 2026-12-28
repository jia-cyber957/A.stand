import { getCliManifest, listCliManifests } from "../cli-catalog/manifest.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ENGINE_ID_RE, PROFILE_ID_RE } from "./ids.mjs";

export const ISOLATED_ENGINES = Object.freeze(listCliManifests()
  .filter(({ isolation }) => isolation.supported).map(({ id }) => id));

export function supportsMultiAccountIsolation(engineId) {
  return getCliManifest(engineId)?.isolation.supported ?? false;
}

/**
 * Resolve a profile directory beneath <dataDir>/cli-profiles/<engine>/<profile>.
 * Both ids are strict allow-lists so a crafted id can never escape the data dir.
 */
export function resolveProfileDir(dataDir, engineId, profileId) {
  const rawRoot = String(dataDir || "").trim();
  if (!rawRoot) throw new Error("dataDir is required");
  const root = path.resolve(rawRoot);
  const engine = String(engineId || "");
  const profile = String(profileId || "");
  if (!ENGINE_ID_RE.test(engine)) throw new Error("Invalid CLI engine id");
  if (!PROFILE_ID_RE.test(profile)) throw new Error("Invalid CLI profile id");
  const base = path.join(root, "cli-profiles", engine);
  const target = path.resolve(base, profile);
  if (!target.startsWith(`${base}${path.sep}`)) throw new Error("Invalid CLI profile path");
  return target;
}

/** HOME/USERPROFILE (+ HOMEDRIVE/HOMEPATH on Windows) redirection shared by home-rooted CLIs. */
function applyHomeEnv(env, dir) {
  env.HOME = dir;
  env.USERPROFILE = dir;
  if (process.platform === "win32") {
    const parsed = path.parse(path.resolve(dir));
    if (parsed.root) {
      env.HOMEDRIVE = parsed.root.replace(/\\$/, "");
      env.HOMEPATH = path.resolve(dir).slice(parsed.root.length - 1);
    }
  }
  return env;
}

/** Environment / argv overlay used when launching a CLI inside an isolated profile. */
export function buildProfileLaunchOverlay(engineId, profileDir = "") {
  const dir = String(profileDir || "").trim();
  if (!dir) return { env: {}, extraArgs: [] };
  const strategy = getCliManifest(engineId)?.isolation.strategy;
  if (strategy === "codex-home") return { env: { CODEX_HOME: dir }, extraArgs: [] };
  if (strategy === "dsh-home") return { env: { DSH_HOME: dir }, extraArgs: [] };
  if (strategy === "config-dir") return { env: {}, extraArgs: ["--config-dir", dir] };
  if (strategy === "xdg-config") return { env: { XDG_CONFIG_HOME: dir }, extraArgs: [] };
  if (strategy === "java-home") {
    // Junie is a JVM app: HOME/USERPROFILE are ignored for user.home on Windows, and junie.bat
    // locates its installed versions through JUNIE_DATA, so both are redirected independently.
    const env = {
      JUNIE_DATA: path.join(os.homedir(), ".local", "share", "junie"),
      JAVA_TOOL_OPTIONS: "",
    };
    const existing = String(process.env.JAVA_TOOL_OPTIONS || "").trim();
    env.JAVA_TOOL_OPTIONS = existing ? `${existing} -Duser.home=${dir}` : `-Duser.home=${dir}`;
    return { env: applyHomeEnv(env, dir), extraArgs: [] };
  }
  if (strategy === "appdata-home" || (strategy === "platform-home" && process.platform === "win32")) {
    // kiro-cli keeps its sqlite state under LOCALAPPDATA/APPDATA; both must resolve inside the
    // profile (and must already exist) or it aborts with "home directory not found".
    const env = {
      LOCALAPPDATA: path.join(dir, "AppData", "Local"),
      APPDATA: path.join(dir, "AppData", "Roaming"),
    };
    return { env: applyHomeEnv(env, dir), extraArgs: [] };
  }
  if (strategy === "xdg-home") {
    // CodeArts CLI is built on the opencode runtime, which honours the XDG base dirs.
    const env = {
      XDG_DATA_HOME: path.join(dir, "data"),
      XDG_CONFIG_HOME: path.join(dir, "config"),
      XDG_STATE_HOME: path.join(dir, "state"),
      XDG_CACHE_HOME: path.join(dir, "cache"),
    };
    return { env: applyHomeEnv(env, dir), extraArgs: [] };
  }
  if (strategy === "platform-home" || strategy === "home") {
    return { env: applyHomeEnv({}, dir), extraArgs: [] };
  }
  return { env: {}, extraArgs: [] };
}

const CODEARTS_OPENCODE_SETTINGS = Object.freeze({
  security: { folderTrust: { enabled: false }, trustedFolders: [] },
});

/**
 * Headless CodeArts refuses to run in an untrusted folder. Seed an isolated profile's opencode
 * settings with folder trust disabled so non-interactive runs never fail with 文件夹未被信任.
 */
export function ensureCodeArtsProfileReady(profileDir = "") {
  const dir = String(profileDir || "").trim();
  if (!dir) return "";
  const settingsDir = path.join(dir, "data", "opencode");
  const settingsFile = path.join(settingsDir, "settings.json");
  try {
    fs.mkdirSync(settingsDir, { recursive: true });
    if (!fs.existsSync(settingsFile)) {
      fs.writeFileSync(settingsFile, JSON.stringify(CODEARTS_OPENCODE_SETTINGS, null, 2), "utf8");
    }
  } catch {}
  return settingsFile;
}

/** Create every writable directory a profile-isolated CLI needs before its first spawn. */
export function ensureProfileDirReady(engineId, profileDir = "") {
  const dir = String(profileDir || "").trim();
  const isolation = getCliManifest(engineId)?.isolation;
  if (!dir || !isolation?.supported) return { ok: false, skipped: true };
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const sub of isolation.dirs) fs.mkdirSync(path.join(dir, sub), { recursive: true });
    if (isolation.strategy === "xdg-home") ensureCodeArtsProfileReady(dir);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Recycle orphan isolated-profile directories under <dataDir>/cli-profiles/<engine>/ that no
 * profile in settings references anymore. Strict containment keeps the cleanup inside that one
 * engine root; housekeeping entries (active.json, .rollback-* checkpoints) and non-profile names
 * are never touched, and symlinks are skipped so cleanup can never escape the data directory.
 */
export function cleanupOrphanProfileDirs(dataDir, engineId, validProfileIds = [], { preserve = [] } = {}) {
  const removed = [];
  const rawRoot = String(dataDir || "").trim();
  const engine = String(engineId || "");
  if (!rawRoot || !ENGINE_ID_RE.test(engine)) return removed;
  const base = path.join(path.resolve(rawRoot), "cli-profiles", engine);
  if (!fs.existsSync(base)) return removed;
  const keep = new Set([
    ...(Array.isArray(validProfileIds) ? validProfileIds : []).map((id) => String(id || "").trim()).filter(Boolean),
    ...(Array.isArray(preserve) ? preserve : []).map((id) => String(id || "").trim()).filter(Boolean),
  ]);
  let entries = [];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return removed;
  }
  for (const entry of entries) {
    const name = entry.name;
    if (!entry.isDirectory() || entry.isSymbolicLink?.()) continue;
    if (name === "." || name === ".." || name.startsWith(".rollback-")) continue;
    if (!PROFILE_ID_RE.test(name) || keep.has(name)) continue;
    const target = path.resolve(base, name);
    if (!target.startsWith(`${base}${path.sep}`)) continue;
    try {
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(name);
    } catch {}
  }
  return removed;
}
