import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { getCliManifest } from "../cli-catalog/manifest.mjs";
import { resolveGenericBinary } from "../paths/binary.mjs";

/** Protocol support is a ceiling. A specific ACP session/load can still be refused at runtime. */
export function executionCapabilities(def) {
  const cli = typeof def === "string" ? getCliManifest(def) : def;
  const protocol = cli?.protocol;
  const supportsResume = ["app-server", "stream-json", "acp"].includes(protocol) && cli.capabilities?.sessions !== false;
  // Only the built-in Codex adapter reapplies the sandbox on thread/resume. Never trust
  // arbitrary flags in a custom CLI descriptor to authorize a permission downgrade.
  return {
    protocol,
    supportsResume,
    supportsResumeSandboxTightening: supportsResume && protocol === "app-server" && cli.id === "codex" && cli.builtin === true,
  };
}

export function resolveCliBinary(engine) {
  const bin = engine.resolveBinaryFn?.(engine.descriptor);
  if (!bin?.command) {
    throw new Error(`${engine.descriptor.labelEn || engine.id} CLI is not installed. Install via: ${engine.descriptor.installCmd || "(see docs)"}`);
  }
  return bin;
}

/**
 * Windows `.cmd`/`.bat` launchers normally need cmd.exe. A standard npm shim is unwrapped to a
 * direct `node <entry.js>` spawn instead (no cmd.exe layer, no quoting of `&`/spaces/CJK paths);
 * any non-standard wrapper keeps the cmd.exe path unchanged.
 */
export function launchForShell(command, args, useShell) {
  if (!useShell || process.platform !== "win32") return { command, args, windowsVerbatimArguments: false };
  const direct = unwrapNpmCmdShim(command);
  if (direct) {
    return { command: direct.command, args: [...direct.prefixArgs, ...args], windowsVerbatimArguments: false, shim: direct.shim };
  }
  const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
  const inner = [quote(command), ...args.map(quote)].join(" ");
  return {
    command: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", `"${inner}"`],
    windowsVerbatimArguments: true,
  };
}

/** Callers own the environment, lifetime and budget. All protocols share the same argv handling. */
export function spawnCli(bin, args, { env, cwd, stdin = "pipe" }) {
  const launch = launchForShell(bin.command, [...(bin.prefixArgs || []), ...args], bin.useShell);
  return spawn(launch.command, launch.args, {
    env, cwd, stdio: [stdin, "pipe", "pipe"], windowsHide: true,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  });
}

// --- npm `.cmd` shim unwrapping -------------------------------------------------------------
// npm's cmd-shim writes a fixed template that ends in `"%_prog%" <flags> "%dp0%\<entry.js>" %*`.
// When a shim is exactly that template, launching `node <entry.js>` directly is equivalent and
// keeps cmd.exe (and its quoting/`&` hazards) out of the process tree. Anything else — custom
// env logic, non-node targets, unknown lines — is left untouched and still runs through cmd.

const SHIM_MAX_BYTES = 16 * 1024;
const SHIM_NODE_GUARD = 'if exist "%dp0%\\node.exe" (';
const SHIM_NODE_FALLBACK = 'set "_prog=node"';
const SHIM_BOILERPLATE = new Set([
  "@echo off", "goto start", ":find_dp0", "set dp0=%~dp0", "exit /b", ":start", "setlocal",
  "call :find_dp0", SHIM_NODE_GUARD, 'set "_prog=%dp0%\\node.exe"', ") else (", SHIM_NODE_FALLBACK,
  "set pathext=%pathext:;.js;=;%", ")", "endlocal", "exit /b %errorlevel%",
]);
const SHIM_INVOKE_RE =
  /^(?:endlocal\s*&\s*goto\s+#_undefined_#\s+2>nul\s*\|\|\s*title\s+%comspec%\s*&\s*)?"%_prog%"\s+(?:([^"%^&|<>\r\n]*?)\s+)?"%dp0%\\([^"%^&|<>*?\r\n]+)"\s+%\*$/i;
const SAFE_SHIM_FLAG = /^-[\w.=:@/+,-]*$/;
const JS_ENTRY = /\.[cm]?js$/i;
const shimCache = new Map(); // cmdPath -> { mtimeMs, size, parsed }

/** Parse a standard cmd-shim body into `{ nodeArgs, target }`, or `null` when not recognised. */
export function parseNpmCmdShim(text) {
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let invoke = null;
  let guard = false;
  let fallback = false;
  for (const line of lines) {
    const match = SHIM_INVOKE_RE.exec(line);
    if (match) {
      if (invoke) return null;
      invoke = match;
      continue;
    }
    const normalized = line.toLowerCase().replace(/\s+/g, " ");
    if (!SHIM_BOILERPLATE.has(normalized)) return null;
    if (normalized === SHIM_NODE_GUARD) guard = true;
    if (normalized === SHIM_NODE_FALLBACK) fallback = true;
  }
  if (!invoke || !guard || !fallback) return null;
  const nodeArgs = (invoke[1] || "").trim() ? invoke[1].trim().split(/\s+/) : [];
  if (!nodeArgs.every((arg) => SAFE_SHIM_FLAG.test(arg))) return null;
  const target = invoke[2].trim();
  if (!JS_ENTRY.test(target) || path.isAbsolute(target)) return null;
  return { nodeArgs, target };
}

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function defaultNode() {
  const found = resolveGenericBinary("node");
  return found && !found.useShell ? found.command : process.execPath;
}

/**
 * Resolve an npm `.cmd` shim to `{ command: node.exe, prefixArgs: [...flags, entry.js], shim }`
 * using the shim's own node selection (sibling node.exe, else node on PATH). Returns `null` for
 * anything that is not an exact standard shim, so the caller keeps launching the `.cmd`.
 */
export function unwrapNpmCmdShim(cmdPath, { resolveNode = defaultNode } = {}) {
  if (typeof cmdPath !== "string" || !/\.cmd$/i.test(cmdPath) || !path.isAbsolute(cmdPath)) return null;
  let stat;
  try {
    stat = fs.statSync(cmdPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > SHIM_MAX_BYTES) return null;
  let cached = shimCache.get(cmdPath);
  if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
    let parsed = null;
    try {
      parsed = parseNpmCmdShim(fs.readFileSync(cmdPath, "utf8"));
    } catch {}
    cached = { mtimeMs: stat.mtimeMs, size: stat.size, parsed };
    shimCache.set(cmdPath, cached);
  }
  if (!cached.parsed) return null;
  const dir = path.dirname(cmdPath);
  const entry = path.resolve(dir, ...cached.parsed.target.split(/[\\/]+/));
  if (!isFile(entry)) return null;
  const sibling = path.join(dir, "node.exe");
  const node = isFile(sibling) ? sibling : resolveNode();
  if (!node) return null;
  return { command: node, prefixArgs: [...cached.parsed.nodeArgs, entry], shim: cmdPath };
}
