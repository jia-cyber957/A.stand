/**
 * Diagnostic bundle archiver.
 *
 * Strategy: the in-process ZIP writer is the primary path (fast, deterministic,
 * no external process). The platform archiver stays as a fallback for the rare
 * case the writer itself cannot finish, and every failure is reported with a
 * redacted, length-limited summary of the underlying process output instead of
 * an empty message.
 */
import fs from "node:fs";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { redactText } from "./redact.mjs";
import { writeZipFromDirectory } from "./zip.mjs";

const EXTERNAL_TIMEOUT_MS = 60_000;
const RETRY_DELAYS_MS = [300, 900];
const FAILURE_SUMMARY_LIMIT = 500;
const OUTPUT_CAPTURE_LIMIT = 64_000;

/**
 * Run an external archiver and capture both streams. The timeout and the spawn
 * error are part of the result so callers can report *why* the archiver failed
 * instead of an opaque exit code.
 */
export function runArchiveCommand(command, args, { cwd, timeout = EXTERNAL_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      child = spawn(command, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      finish({ code: -1, stdout, stderr, error: err });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ code: -1, stdout, stderr, error: new Error(`timeout after ${timeout}ms`) });
    }, timeout);
    child.stdout?.on("data", (chunk) => {
      if (stdout.length < OUTPUT_CAPTURE_LIMIT) stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < OUTPUT_CAPTURE_LIMIT) stderr += chunk.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      finish({ code: -1, stdout, stderr, error: err });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish({ code, stdout, stderr });
    });
  });
}

/** Redacted, length-limited summary of a failed archiver run. */
export function summarizeArchiveFailure(result) {
  const parts = [];
  if (result?.error?.message) parts.push(String(result.error.message));
  const stderr = String(result?.stderr || "").trim();
  const stdout = String(result?.stdout || "").trim();
  if (stderr) parts.push(stderr);
  else if (stdout) parts.push(stdout);
  const text = parts.join(" | ").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return redactText(text).slice(0, FAILURE_SUMMARY_LIMIT);
}

function isRetryableFailure(result) {
  const code = result?.error?.code || "";
  if (["EPERM", "EACCES", "EBUSY", "ETXTBSY"].includes(code)) return true;
  const message = `${result?.error?.message || ""} ${result?.stderr || ""}`.toLowerCase();
  return /timeout after|in use|being used by another process|cannot access|拒绝访问|另一个进程正在使用/.test(message);
}

async function compressWindows(stageDir, zipPath, runExternal) {
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
  const args = [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `Compress-Archive -LiteralPath ${quote(stageDir)} -DestinationPath ${quote(zipPath)} -Force`,
  ];
  let result = await runExternal("powershell.exe", args, { timeout: EXTERNAL_TIMEOUT_MS });
  if (result?.error?.code === "ENOENT") result = await runExternal("pwsh", args, { timeout: EXTERNAL_TIMEOUT_MS });
  if (result?.error?.code === "ENOENT") return { ok: false, unavailable: true, result };
  return { ok: result?.code === 0, result, compressor: "powershell" };
}

async function compressPosix(stageDir, zipPath, runExternal) {
  const result = await runExternal("zip", ["-r", zipPath, "."], { cwd: stageDir, timeout: EXTERNAL_TIMEOUT_MS });
  if (result?.error?.code === "ENOENT") return { ok: false, unavailable: true, result };
  return { ok: result?.code === 0, result, compressor: "zip" };
}

/**
 * Archive `stageDir` into `zipPath`.
 *
 * Returns `{ ok: true, zipPath, bytes, compressor }` on success. When no
 * archiver at all is available the error carries `archiveUnavailable = true`
 * so POSIX callers can fall back to handing out the staged directory.
 */
export async function compressArchive({
  stageDir,
  zipPath,
  prefix = "",
  runExternal = runArchiveCommand,
  writeZip = writeZipFromDirectory,
} = {}) {
  let nativeError = null;
  try {
    const info = writeZip(stageDir, zipPath, { prefix });
    return { ok: true, zipPath, bytes: info.bytes, files: info.files, compressor: "node" };
  } catch (err) {
    nativeError = err;
  }
  const external = process.platform === "win32" ? compressWindows : compressPosix;
  let last = null;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    if (attempt > 0) await delay(RETRY_DELAYS_MS[attempt - 1]);
    last = await external(stageDir, zipPath, runExternal);
    if (last.ok) {
      return { ok: true, zipPath, bytes: fs.statSync(zipPath).size, files: null, compressor: last.compressor };
    }
    if (last.unavailable || !isRetryableFailure(last.result)) break;
  }
  if (last?.unavailable) {
    const error = new Error("No archive tool is available for the diagnostic bundle");
    error.archiveUnavailable = true;
    error.cause = nativeError;
    throw error;
  }
  const summary = summarizeArchiveFailure(last?.result) || summarizeArchiveFailure({ error: nativeError });
  const native = summarizeArchiveFailure({ error: nativeError });
  const details = [summary, native && native !== summary ? `built-in archiver: ${native}` : ""]
    .filter(Boolean)
    .join(" | ");
  throw new Error(`Compress-Archive failed: ${details.slice(0, FAILURE_SUMMARY_LIMIT)}`);
}
