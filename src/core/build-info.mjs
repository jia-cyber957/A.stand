import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PLUGIN_VERSION } from "./constants.mjs";

/**
 * Build identity for the running A.stand process.
 *
 * Two machines can carry the same `package.json` version while running different commits, so the
 * console shows `version (shortHash · buildDate)`. The values are baked in at bundle time through
 * esbuild `define`; a plain dev checkout (no bundle, no `.git`, or no `git` binary) degrades to
 * whatever is still knowable instead of failing the build or the daemon.
 */

const GIT_TIMEOUT_MS = 3000;

/** `2.0.0 (3910ef7 · 2026-12-19)` — every missing part is dropped, never rendered as empty. */
export function formatBuildDisplay({ version = "", gitHash = "", buildDate = "" } = {}) {
  const base = String(version || "").trim();
  const parts = [String(gitHash || "").trim(), String(buildDate || "").trim()].filter(Boolean);
  if (!parts.length) return base;
  const detail = `(${parts.join(" · ")})`;
  // An empty version must never leave a leading space behind.
  return base ? `${base} ${detail}` : detail;
}

/**
 * esbuild `define` constants. Bundled builds replace the identifiers, so `typeof` folds to a
 * literal; an unbundled module sees `"undefined"` and falls through to runtime resolution.
 */
function bakedDefines() {
  const out = {};
  try {
    if (typeof __ASTAND_BUILD_VERSION__ !== "undefined") out.version = String(__ASTAND_BUILD_VERSION__);
  } catch {}
  try {
    if (typeof __ASTAND_BUILD_GIT_HASH__ !== "undefined") out.gitHash = String(__ASTAND_BUILD_GIT_HASH__);
  } catch {}
  try {
    if (typeof __ASTAND_BUILD_DATE__ !== "undefined") out.buildDate = String(__ASTAND_BUILD_DATE__);
  } catch {}
  return out;
}

/** `git rev-parse --short HEAD`; a missing repo or a missing binary is simply an unknown hash. */
function defaultRunGit(rootDir) {
  return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: rootDir,
    timeout: GIT_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
  });
}

function readPackageVersion(rootDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
    return typeof raw?.version === "string" ? raw.version.trim() : "";
  } catch {
    return "";
  }
}

/**
 * Resolve `{ version, gitHash, buildDate, display }`.
 *
 * An explicitly passed field always wins (an explicit `""` forces the value to be empty); a field
 * left `undefined` uses the baked `define` when the module was bundled, and only then falls back
 * to reading `package.json` / running `git`.
 */
export function resolveBuildInfo({
  version,
  gitHash,
  buildDate,
  rootDir = process.cwd(),
  runGit = defaultRunGit,
} = {}) {
  const baked = bakedDefines();
  const root = path.resolve(rootDir || process.cwd());

  let resolvedVersion;
  if (version !== undefined) resolvedVersion = String(version ?? "").trim();
  else if (baked.version !== undefined) resolvedVersion = baked.version.trim();
  else resolvedVersion = readPackageVersion(root) || PLUGIN_VERSION;

  let resolvedHash;
  if (gitHash !== undefined) resolvedHash = String(gitHash ?? "").trim();
  else if (baked.gitHash !== undefined) resolvedHash = baked.gitHash.trim();
  else {
    try {
      resolvedHash = String(runGit(root) || "").trim();
    } catch {
      resolvedHash = "";
    }
  }

  let resolvedDate;
  if (buildDate !== undefined) resolvedDate = String(buildDate ?? "").trim();
  else if (baked.buildDate !== undefined) resolvedDate = baked.buildDate.trim();
  else resolvedDate = new Date().toISOString().slice(0, 10);

  return {
    version: resolvedVersion,
    gitHash: resolvedHash,
    buildDate: resolvedDate,
    display: formatBuildDisplay({ version: resolvedVersion, gitHash: resolvedHash, buildDate: resolvedDate }),
  };
}

/** The four esbuild `define` entries both bundles (daemon + browser IIFE) must agree on. */
export function buildEsbuildDefines(info) {
  const build = info || resolveBuildInfo();
  const display = typeof build.display === "string" && build.display
    ? build.display
    : formatBuildDisplay(build);
  const json = (value) => JSON.stringify(String(value ?? ""));
  return {
    __ASTAND_BUILD_VERSION__: json(build.version),
    __ASTAND_BUILD_GIT_HASH__: json(build.gitHash),
    __ASTAND_BUILD_DATE__: json(build.buildDate),
    __ASTAND_BUILD_DISPLAY__: json(display),
  };
}

/** The same four values as env vars, so a child build script needs no second git invocation. */
export function buildEnvVars(info) {
  const build = info || resolveBuildInfo();
  return {
    ASTAND_BUILD_VERSION: String(build.version ?? ""),
    ASTAND_BUILD_GIT_HASH: String(build.gitHash ?? ""),
    ASTAND_BUILD_DATE: String(build.buildDate ?? ""),
    ASTAND_BUILD_DISPLAY: String(build.display ?? ""),
  };
}
