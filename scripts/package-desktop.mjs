#!/usr/bin/env node
/**
 * npm run package:desktop -- [--with-node] [--zip] [--installer]
 * Builds the light portable folder, optionally adding a standalone folder,
 * platform archives, and native installers with the Node runtime included.
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundledQuotaDigests } from "../src/core/plugins/bundled.mjs";
import { readPluginPackage } from "../src/core/plugins/storage.mjs";
import { releasePlatform } from "../src/core/cli-install.mjs";
import { writeZipFromDirectory } from "../src/core/diagnostics/zip.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const TAURI_DIR = path.join(ROOT, "desktop", "src-tauri");
const OUT_DIR = path.join(ROOT, "dist-desktop");
const IS_WINDOWS = process.platform === "win32";
const BUILD_TIMEOUT_MS = 15 * 60_000;
const ZIP_TIMEOUT_MS = 120_000;
const TAURI_CLI = "@tauri-apps/cli@2.12.6";

const RUNTIME_FILES = ["daemon.mjs", "desktop.html", "stdio-bridge.mjs", "wait-job.mjs", "worker-host.mjs"];
const NATIVE_BUNDLES = {
  win32: [["nsis", "-setup.exe"]],
  linux: [["deb", ".deb"], ["appimage", ".AppImage"]],
  darwin: [["dmg", ".dmg"]],
};

function log(message) {
  console.log(`[package-desktop] ${message}`);
}

function fail(message) {
  console.error(`[package-desktop] ERROR ${message}`);
  process.exit(1);
}

async function run(command, args, options = {}) {
  const child = spawn(command, args, {
    stdio: "inherit",
    cwd: options.cwd || ROOT,
    env: options.env || process.env,
    shell: options.shell === true,
    windowsHide: true,
  });
  const timeout = options.timeout || BUILD_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (IS_WINDOWS && child.pid) {
        spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { timeout: 5_000, windowsHide: true });
      }
      child.kill("SIGKILL");
      reject(new Error(`${command} timed out after ${timeout} ms`));
    }, timeout);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${command} failed (exit ${code})`));
    });
  });
}

/**
 * npm is a `.cmd` shim on Windows and Node 20+ refuses to spawn shims without a
 * shell. Prefer the real `npm-cli.js` next to the running node binary so no shell
 * and no unescaped argument concatenation is involved; fall back to `npm.cmd`.
 */
function npmInvocation(args) {
  if (!IS_WINDOWS) return { command: "npm", args, shell: false };
  const cli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (fs.existsSync(cli)) {
    return { command: process.execPath, args: [cli, ...args], shell: false };
  }
  return { command: "npm.cmd", args, shell: true };
}

/** Candidate cargo executables: env override, PATH, then the rustup default location. */
function cargoCandidates() {
  const names = IS_WINDOWS ? ["cargo.exe", "cargo"] : ["cargo"];
  const candidates = [];
  const explicit = (process.env.CARGO || "").trim();
  if (explicit) candidates.push({ command: explicit, env: process.env });
  const cargoBin = path.join(os.homedir(), ".cargo", "bin");
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") || "PATH";
  const currentPath = process.env[pathKey] || "";
  const prefixedPath = `${cargoBin}${path.delimiter}${currentPath}`;
  const rustcBin = path.join(cargoBin, IS_WINDOWS ? "rustc.exe" : "rustc");
  const envWithCargo = {
    ...process.env,
    [pathKey]: prefixedPath,
    ...(fs.existsSync(rustcBin) && !process.env.RUSTC ? { RUSTC: rustcBin } : {}),
  };
  for (const name of names) candidates.push({ command: name, env: envWithCargo });
  for (const name of names) candidates.push({ command: path.join(cargoBin, name), env: envWithCargo });
  return candidates;
}

function resolveCargo() {
  const tried = [];
  for (const candidate of cargoCandidates()) {
    const probe = spawnSync(candidate.command, ["--version"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: candidate.env,
      encoding: "utf8",
      timeout: 5_000,
    });
    if (!probe.error && probe.status === 0) {
      const version = (probe.stdout || "").trim();
      log(`cargo: ${candidate.command} (${version || "version unknown"})`);
      return candidate;
    }
    tried.push(`${candidate.command}${probe.error ? ` (${probe.error.message})` : ` (exit ${probe.status})`}`);
  }
  fail(
    "cargo not found. Install Rust from https://rustup.rs and re-run.\n" +
      `Tried:\n  - ${tried.join("\n  - ")}`
  );
}

function assertFiles(files, label) {
  const missing = files.filter((file) => !fs.existsSync(file));
  if (missing.length) {
    fail(`${label} missing:\n  - ${missing.map((file) => path.relative(ROOT, file)).join("\n  - ")}`);
  }
}

export function parsePackageOptions(args) {
  for (const arg of args) {
    if (!["--with-node", "--zip", "--installer", "--with-quota-plugins"].includes(arg)) throw new Error(`Unknown option: ${arg}`);
  }
  return { ...(args.includes("--with-quota-plugins") && { withQuotaPlugins: true }),
    withNode: args.includes("--with-node"), zip: args.includes("--zip"), installer: args.includes("--installer") };
}

export function installerConfig(runtimeFiles, nodeFiles, version) {
  const resources = {};
  for (const [destination, source] of Object.entries({ ...runtimeFiles, ...nodeFiles })) {
    resources[path.relative(TAURI_DIR, source).split(path.sep).join("/")] =
      `${destination in nodeFiles ? "runtime" : "resources"}/${destination}`;
  }
  return { version, bundle: { resources } };
}

async function getNodeFiles(staging) {
  const version = process.version;
  if (!/^v24\.\d+\.\d+$/.test(version)) throw new Error("Use an official Node.js 24 LTS release to package the desktop runtime");
  const nodeName = IS_WINDOWS ? "node.exe" : "node";
  const folder = `node-${version}-${IS_WINDOWS ? "win" : process.platform}-${process.arch}`;
  const archiveName = `${folder}.${IS_WINDOWS ? "zip" : "tar.gz"}`;
  const dist = `https://nodejs.org/dist/${version}`;
  const options = { redirect: "error", signal: AbortSignal.timeout(120_000) };
  const manifest = await fetch(`${dist}/SHASUMS256.txt`, options);
  if (!manifest.ok) throw new Error(`Node.js checksum manifest returned HTTP ${manifest.status}`);
  const expected = (await manifest.text()).split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .find(([, name]) => name === archiveName)?.[0];
  if (!/^[a-f0-9]{64}$/.test(expected || "")) throw new Error(`Official SHA-256 for ${archiveName} is missing`);
  const response = await fetch(`${dist}/${archiveName}`, options);
  if (!response.ok || !response.body) throw new Error(`Node.js archive returned HTTP ${response.status}`);
  const archive = path.join(staging, archiveName);
  await pipeline(response.body, fs.createWriteStream(archive, { flags: "wx" }));
  if (await sha256File(archive) !== expected) throw new Error(`SHA-256 mismatch for ${archiveName}`);
  const binary = IS_WINDOWS ? nodeName : `bin/${nodeName}`;
  await run("tar", ["-xf", archive, "-C", staging, `${folder}/${binary}`, `${folder}/LICENSE`], { timeout: ZIP_TIMEOUT_MS });
  const executable = path.join(staging, folder, binary);
  if (!IS_WINDOWS) fs.chmodSync(executable, 0o755);
  return { [nodeName]: executable, "node-LICENSE.txt": path.join(staging, folder, "LICENSE") };
}

async function sha256File(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function listBundleFiles(dir, prefix) {
  const result = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const source = path.join(dir, entry.name);
    const target = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) Object.assign(result, listBundleFiles(source, target));
    else if (entry.isFile()) result[target] = source;
  }
  return result;
}

// Windows core Qoder / Qoder CN quota probes load @lydell/node-pty from the daemon's own
// node_modules via createRequire(import.meta.url), independent of any private quota plugin.
export function optionalPtyBundleFiles() {
  const files = {};
  if (!IS_WINDOWS) return files;
  for (const pkg of ["node-pty", "node-pty-win32-" + process.arch]) {
    const key = "node_modules/@lydell/" + pkg;
    const directory = path.join(ROOT, key);
    if (!fs.existsSync(directory)) {
      console.warn(`[package-desktop] optional PTY package not found (${key}); Windows Qoder quota probes will degrade to unsupported until it is installed`);
      continue;
    }
    Object.assign(files, listBundleFiles(directory, key));
  }
  return files;
}

// Shared by the installer and portable ZIP. Private plugins/<id> are digest-checked release
// catalog extras and stay strictly opt-in for public installers.
export async function quotaPluginBundleFiles() {
  const files = {};
  for (const [id, expected] of Object.entries(bundledQuotaDigests)) {
    const directory = path.join(ROOT, "plugins", id);
    const bundle = await readPluginPackage(directory);
    if (bundle.digest !== expected || bundle.manifest.id !== id) throw new Error("Unreviewed quota plugin: " + id);
    Object.assign(files, listBundleFiles(directory, "plugins/" + id));
  }
  return files;
}

// Full private bundle (PTY + reviewed plugins) for portable builds and legacy callers.
export async function quotaBundleFiles() {
  return { ...optionalPtyBundleFiles(), ...await quotaPluginBundleFiles() };
}

export async function zipFolder(folder, archive) {
  writeZipFromDirectory(folder, archive, { prefix: path.basename(folder) });
}

function copyBundle(folder, files) {
  for (const [destination, source] of Object.entries(files)) {
    const target = path.join(folder, destination);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    if (!IS_WINDOWS) fs.chmodSync(target, fs.statSync(source).mode & 0o777);
  }
}

async function assemblePortable(name, archiveName, files, zip) {
  const folder = path.join(OUT_DIR, name);
  if (process.env.ASTAND_PORTABLE_NAME) fs.mkdirSync(folder);
  else fs.rmSync(folder, { recursive: true, force: true });
  copyBundle(folder, files);
  if (IS_WINDOWS) {
    // Windows may block execution when the output inherited Low integrity.
    spawnSync("icacls.exe", [folder, "/setintegritylevel", "Medium", "/T", "/Q"], {
      stdio: "ignore", windowsHide: true, timeout: 10_000,
    });
  }
  log(`output: ${folder}`);
  if (zip) {
    const archive = path.join(OUT_DIR, archiveName);
    if (IS_WINDOWS) {
      await zipFolder(folder, archive);
    } else {
      const staging = `${archive}.tmp`;
      try {
        await run("tar", ["-czf", staging, "-C", OUT_DIR, name], { timeout: ZIP_TIMEOUT_MS });
        fs.renameSync(staging, archive);
      } finally {
        fs.rmSync(staging, { force: true });
      }
    }
    log(`output: ${archive}`);
  }
}

async function buildNative({ runtimeFiles, nodeFiles, version, releaseDir, cargoEnv, staging, target }) {
  const config = installerConfig(runtimeFiles, nodeFiles, version);
  const bundles = NATIVE_BUNDLES[process.platform];
  if (process.env.TAURI_SIGNING_PRIVATE_KEY?.trim()) {
    const pubkey = process.env.TAURI_SIGNING_PUBLIC_KEY?.trim();
    if (!pubkey) throw new Error("TAURI_SIGNING_PUBLIC_KEY is required with TAURI_SIGNING_PRIVATE_KEY");
    config.bundle.createUpdaterArtifacts = true;
    config.plugins = { updater: { pubkey } };
  }
  const configFile = path.join(staging, "tauri-installer.json");
  fs.writeFileSync(configFile, JSON.stringify(config));
  const tauri = npmInvocation(["exec", "--yes", `--package=${TAURI_CLI}`, "--", "tauri",
    "build", "--bundles", bundles.map(([type]) => type).join(","), "--config", path.relative(TAURI_DIR, configFile), "--", "--locked"]);
  await run(tauri.command, tauri.args, { cwd: TAURI_DIR, env: cargoEnv, shell: tauri.shell });
  const archNames = process.arch === "arm64" ? ["arm64", "aarch64"] : ["x64", "x86_64", "amd64"];
  for (const [bundle, suffix] of bundles) {
    const dir = path.join(releaseDir, "bundle", bundle);
    const matches = fs.readdirSync(dir).filter((name) => name.endsWith(suffix) && name.includes(`_${version}_`) &&
      archNames.some((arch) => name.includes(`_${arch}${suffix}`)));
    if (matches.length !== 1) throw new Error(`Expected one ${bundle} bundle for ${version} / ${target}, found ${matches.length}`);
    const file = path.join(dir, matches[0]);
    const destination = path.join(OUT_DIR, `A.stand-${target}${suffix}`);
    fs.copyFileSync(file, destination);
    if (!IS_WINDOWS && suffix === ".AppImage") fs.chmodSync(destination, 0o755);
    if (config.bundle.createUpdaterArtifacts && fs.existsSync(`${file}.sig`)) fs.copyFileSync(`${file}.sig`, `${destination}.sig`);
    log(`output: ${destination}`);
  }
}

async function main() {
  const { withNode, zip, installer, withQuotaPlugins } = parsePackageOptions(process.argv.slice(2));
  const target = releasePlatform();
  if (!target) throw new Error(`Unsupported desktop target ${process.platform}/${process.arch}`);

  const cargo = resolveCargo();
  const targetDir = path.resolve(ROOT, process.env.CARGO_TARGET_DIR?.trim() || path.join(TAURI_DIR, "target"));
  const cargoEnv = { ...cargo.env, CARGO_TARGET_DIR: targetDir, CARGO: cargo.command };
  const exeName = IS_WINDOWS ? "a-stand.exe" : "a-stand";
  const releaseDir = path.join(targetDir, "release");
  const builtExe = path.join(releaseDir, exeName);
  const pluginFiles = listBundleFiles(path.join(ROOT, "plugin"), "plugin");
  const runtimeFiles = {
    ...Object.fromEntries(RUNTIME_FILES.map((name) => [name, path.join(DIST, name)])),
    ...pluginFiles,
  };
  const privatePlugins = await quotaPluginBundleFiles();
  // Core Windows Qoder quota probes need @lydell/node-pty even without private plugins;
  // private plugins/<id> remain opt-in for public installers so the trust policy never changes.
  const ptyFiles = optionalPtyBundleFiles();
  const installerFiles = withQuotaPlugins
    ? { ...runtimeFiles, ...ptyFiles, ...privatePlugins }
    : { ...runtimeFiles, ...ptyFiles };

  log("building Node bundles (npm run build)");
  const npm = npmInvocation(["run", "build"]);
  await run(npm.command, npm.args, { shell: npm.shell, timeout: 120_000 });
  assertFiles(Object.values(runtimeFiles), "runtime files");
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (path.relative(fs.realpathSync(ROOT), fs.realpathSync(OUT_DIR)) !== "dist-desktop") {
    throw new Error("dist-desktop must resolve inside the worktree");
  }
  const staging = fs.mkdtempSync(path.join(OUT_DIR, ".desktop-"));
  try {
    const nodeFiles = withNode || installer ? await getNodeFiles(staging) : {};
    if (installer) {
      const tag = process.env.ASTAND_RELEASE_TAG;
      if (tag && !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\w.-]+)?$/.test(tag)) {
        throw new Error("ASTAND_RELEASE_TAG must be a v-prefixed release version");
      }
      const config = JSON.parse(fs.readFileSync(path.join(TAURI_DIR, "tauri.conf.json"), "utf8"));
      await buildNative({ runtimeFiles: installerFiles, nodeFiles, version: tag?.slice(1) || config.version, releaseDir, cargoEnv, staging, target });
    } else {
      log(`building Tauri release binary (cargo build --release, target=${targetDir})`);
      await run(cargo.command, ["build", "--release", "--locked"], { cwd: TAURI_DIR, env: cargoEnv });
    }
    assertFiles([builtExe], "Tauri binary");

    const name = process.env.ASTAND_PORTABLE_NAME || "A.stand";
    if (!/^[a-z0-9][a-z0-9._-]{0,90}$/i.test(name)) throw new Error("Invalid portable folder name");
    const portableFiles = { [exeName]: builtExe, ...runtimeFiles, ...ptyFiles, ...privatePlugins };
    const archive = IS_WINDOWS ? "zip" : "tar.gz";
    await assemblePortable(name, `${name}-${target}-portable.${archive}`, portableFiles, zip);
    if (withNode) {
      await assemblePortable(name + "-standalone", `${name}-${target}-standalone.${archive}`, { ...portableFiles, ...nodeFiles }, zip);
    }
    // Preserve the fallback rules/skills layout used by unpackaged tools.
    if (!process.env.ASTAND_PORTABLE_NAME) copyBundle(OUT_DIR, pluginFiles);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export async function writeReleaseManifest(dir, { tag, repository, signingKey, publicKey }) {
  if (!/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(tag || "") || !/^[\w.-]+\/[\w.-]+$/.test(repository || "")) {
    throw new Error("Invalid release tag or repository");
  }
  const key = crypto.createPrivateKey({
    key: Buffer.from(signingKey || "", "base64"), format: "der", type: "pkcs8",
  });
  if (key.asymmetricKeyType !== "ed25519" ||
      crypto.createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64") !== publicKey?.trim()) {
    throw new Error("Release manifest signing key must match the embedded Ed25519 public key");
  }
  const names = fs.readdirSync(dir).filter((name) => name.startsWith("A.stand-")).sort();
  if (!names.length) throw new Error("No desktop release assets found");
  const platforms = {};
  const checksums = [];
  for (const name of names) {
    const file = path.join(dir, name);
    const sha256 = await sha256File(file);
    const url = `https://github.com/${repository}/releases/download/${tag}/${name}`;
    const entry = { url, sha256, size: fs.statSync(file).size };
    checksums.push(`${sha256}  ${name}`);
    const match = /^A\.stand-((?:win|linux|macos)-(?:x64|arm64))(-setup\.exe|\.AppImage|\.dmg)$/.exec(name);
    if (match) platforms[match[1]] = entry;
  }
  const manifest = Buffer.from(JSON.stringify({ version: tag, platforms }, null, 2) + "\n");
  fs.writeFileSync(path.join(dir, "latest.json"), manifest);
  fs.writeFileSync(path.join(dir, "latest.json.sig"), crypto.sign(null, manifest, key));
  fs.writeFileSync(path.join(dir, "SHASUMS256.txt"), checksums.join("\n") + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const manifestDir = process.argv[2] === "--release-manifest" && process.argv[3];
  const task = manifestDir ? writeReleaseManifest(manifestDir, {
    tag: process.env.ASTAND_RELEASE_TAG,
    repository: process.env.GITHUB_REPOSITORY,
    signingKey: process.env.ASTAND_UPDATE_SIGNING_PRIVATE_KEY,
    publicKey: process.env.ASTAND_UPDATE_PUBLIC_KEY,
  }) : main();
  task.catch((error) => fail(error.message));
}
