/**
 * Release version consistency gate (SemVer `MAJOR.MINOR.PATCH`, release tag `vMAJOR.MINOR.PATCH`).
 *
 * Checks that package.json, PLUGIN_VERSION, tauri.conf.json, Cargo.toml and the root `a-stand`
 * entry in Cargo.lock all carry the exact same plain SemVer, and optionally verifies a release tag
 * (`--tag vX.Y.Z`, or ASTAND_RELEASE_TAG from the release workflow) matches `v${version}`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function readJsonVersion(relPath) {
  try {
    const parsed = JSON.parse(read(relPath));
    return typeof parsed?.version === "string" ? parsed.version.trim() : "";
  } catch (error) {
    throw new Error(`cannot read ${relPath}: ${error?.message || error}`);
  }
}

function readConstantsVersion() {
  const source = read("src/core/constants.mjs");
  const match = source.match(/export\s+const\s+PLUGIN_VERSION\s*=\s*["']([^"']+)["']/);
  if (!match) throw new Error("cannot find PLUGIN_VERSION in src/core/constants.mjs");
  return match[1].trim();
}

function readCargoTomlVersion() {
  const lines = read("desktop/src-tauri/Cargo.toml").split(/\r?\n/);
  let inPackage = false;
  for (const line of lines) {
    const section = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (section) {
      inPackage = section[1].trim() === "package";
      continue;
    }
    if (!inPackage) continue;
    const match = line.match(/^\s*version\s*=\s*"([^"]+)"/);
    if (match) return match[1].trim();
  }
  throw new Error("cannot find [package] version in desktop/src-tauri/Cargo.toml");
}

function readCargoLockVersion() {
  const source = read("desktop/src-tauri/Cargo.lock");
  const blocks = source.split(/^\s*\[\[package\]\]\s*$/m);
  for (const block of blocks) {
    const name = block.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
    if (name !== "a-stand") continue;
    const version = block.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
    if (version) return version.trim();
  }
  throw new Error('cannot find package `a-stand` version in desktop/src-tauri/Cargo.lock');
}

function parseTag(argv) {
  let tag = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tag") {
      tag = String(argv[++i] || "").trim();
    } else if (arg.startsWith("--tag=")) {
      tag = arg.slice("--tag=".length).trim();
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write("Usage: node scripts/check-release-version.mjs [--tag vMAJOR.MINOR.PATCH]\n");
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!tag && process.env.ASTAND_RELEASE_TAG) tag = process.env.ASTAND_RELEASE_TAG.trim();
  return tag;
}

const errors = [];
const sources = [];
function checkSource(label, version) {
  if (!SEMVER_RE.test(version)) {
    errors.push(`${label} version "${version}" is not plain SemVer (MAJOR.MINOR.PATCH)`);
    return;
  }
  sources.push({ label, version });
}

try {
  checkSource("package.json", readJsonVersion("package.json"));
  checkSource("src/core/constants.mjs PLUGIN_VERSION", readConstantsVersion());
  checkSource("desktop/src-tauri/tauri.conf.json", readJsonVersion("desktop/src-tauri/tauri.conf.json"));
  checkSource("desktop/src-tauri/Cargo.toml", readCargoTomlVersion());
  checkSource("desktop/src-tauri/Cargo.lock a-stand", readCargoLockVersion());

  const versions = [...new Set(sources.map((entry) => entry.version))];
  if (versions.length > 1) {
    const detail = sources.map((entry) => `${entry.label}=${entry.version}`).join(", ");
    errors.push(`version mismatch across release sources: ${detail}`);
  }
  const version = versions[0] || "";
  const tag = parseTag(process.argv.slice(2));
  if (tag) {
    if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
      errors.push(`release tag "${tag}" must use the vMAJOR.MINOR.PATCH format`);
    } else if (version && tag !== `v${version}`) {
      errors.push(`release tag "${tag}" does not match version ${version} (expected v${version})`);
    }
  }
  if (errors.length) {
    for (const error of errors) process.stderr.write(`release version check failed: ${error}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`release version OK: ${version}${tag ? ` (tag ${tag})` : ""}\n`);
  }
} catch (error) {
  process.stderr.write(`release version check failed: ${error?.message || error}\n`);
  process.exitCode = 1;
}
