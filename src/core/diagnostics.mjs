import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compressArchive } from "./diagnostics/compress.mjs";
import { collectDiagnosticSecrets, normalizeSecrets, scrub, stripSecrets } from "./diagnostics/redact.mjs";

export { redactText, scrub, collectDiagnosticSecrets } from "./diagnostics/redact.mjs";
export { compressArchive, runArchiveCommand, summarizeArchiveFailure } from "./diagnostics/compress.mjs";
export { writeZipFromDirectory, collectArchiveEntries, crc32 } from "./diagnostics/zip.mjs";

const MAX_SINGLE_FILE_BYTES = 8 * 1024 * 1024;
const LOG_HEAD_BYTES = 2 * 1024 * 1024;
const LOG_TAIL_BYTES = MAX_SINGLE_FILE_BYTES - LOG_HEAD_BYTES;

function safeReadText(filePath, { capLog = false } = {}) {
  let fd;
  try {
    if (!fs.statSync(filePath).isFile()) return null;
    if (!capLog) return fs.readFileSync(filePath, "utf8");
    fd = fs.openSync(filePath, "r");
    const { size } = fs.fstatSync(fd);
    const read = (length, offset) => {
      const buffer = Buffer.allocUnsafe(length);
      let bytes = 0;
      while (bytes < length) {
        const n = fs.readSync(fd, buffer, bytes, length - bytes, offset + bytes);
        if (!n) break;
        bytes += n;
      }
      return buffer.toString("utf8", 0, bytes);
    };
    if (size <= MAX_SINGLE_FILE_BYTES) return read(size, 0);
    return read(LOG_HEAD_BYTES, 0)
      + "\n[TRUNCATED: " + (size - MAX_SINGLE_FILE_BYTES) + " bytes omitted from oversized log]\n"
      + read(LOG_TAIL_BYTES, size - LOG_TAIL_BYTES);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function sanitizeJson(text, secrets, { transform, inline = false } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return transform ? '{"items":[],"parseError":"Could not sanitize extensions.json"}\n' : scrub(text, secrets);
  }
  try {
    const clean = stripSecrets(transform ? transform(parsed) : parsed, secrets);
    const serialized = JSON.stringify(clean);
    if (serialized === text.trim()) return text;
    return inline ? serialized : JSON.stringify(clean, null, 2) + "\n";
  } catch {
    return '{"sanitizationError":"Could not sanitize structured data"}' + (inline ? "" : "\n");
  }
}

const EXTENSION_METADATA = [
  "id", "kind", "name", "description", "enabled", "roles", "mountMode", "sourcePath", "builtin", "transport",
  "url", "command", "args", "envKeys", "createdAt", "updatedAt",
];

function extensionMetadata(data) {
  const items = (Array.isArray(data) ? data : data?.items) ?? [];
  return {
    ...(data?.version !== undefined && { version: data.version }),
    items: items.map((item) => ({
      ...Object.fromEntries(EXTENSION_METADATA.filter((key) => Object.hasOwn(item, key)).map((key) => [key, item[key]])),
      contentLength: item.content?.length || 0,
    })),
  };
}
function stamp(date) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}
function isFailedJob(snapshot) {
  return ["failed", "interrupted", "error"].includes(snapshot?.status) || Boolean(snapshot?.error);
}

function selectJobs(dataDir, maxJobs) {
  const jobsDir = path.join(dataDir, "jobs");
  let names;
  try {
    names = fs.readdirSync(jobsDir);
  } catch {
    return [];
  }
  const byJob = new Map();
  for (const name of names) {
    const match = /^(.+?)(?:\.status\.json|\.checkpoint\.json|\.log)$/.exec(name);
    if (!match) continue;
    let mtime = 0;
    try {
      mtime = fs.statSync(path.join(jobsDir, name)).mtimeMs;
    } catch {}
    const job = byJob.get(match[1]) ?? { id: match[1], mtime: 0 };
    job.mtime = Math.max(mtime, job.mtime);
    if (name.endsWith(".status.json")) {
      try {
        const snap = JSON.parse(fs.readFileSync(path.join(jobsDir, name), "utf8"));
        job.snapshot = {
          status: snap.status, error: snap.error, role: snap.role || "?",
          model: snap.modelDisplayName || snap.modelId || snap.engine || "?",
          at: Number(snap.finishedAt || snap.updatedAt || snap.startedAt) || 0,
        };
      } catch {}
    }
    byJob.set(job.id, job);
  }
  const recent = [...byJob.values()].sort((a, b) => b.mtime - a.mtime);
  const failed = recent.filter((job) => isFailedJob(job.snapshot)).slice(0, Math.ceil(maxJobs / 2));
  return [...new Set([...failed, ...recent])].slice(0, maxJobs);
}
const DAEMON_EVENTS_FILE = "daemon-events.jsonl";
const DAEMON_EVENTS_MAX_BYTES = 1_500_000;
const DAEMON_EVENTS_KEEP_LINES = 1500;

export function appendDaemonEvent(dataDir, event = {}) {
  if (!dataDir || !event || typeof event !== "object") return;
  try {
    const root = path.resolve(dataDir);
    fs.mkdirSync(root, { recursive: true });
    const filePath = path.join(root, DAEMON_EVENTS_FILE);
    const clean = stripSecrets(event, []);
    const row = { ts: new Date().toISOString(), ...clean };
    const line = JSON.stringify(row) + "\n";
    fs.appendFileSync(filePath, line, "utf8");
    try {
      if (fs.statSync(filePath).size > DAEMON_EVENTS_MAX_BYTES) {
        const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean);
        const trimmed = lines.slice(-DAEMON_EVENTS_KEEP_LINES).join("\n") + "\n";
        fs.writeFileSync(filePath, trimmed, "utf8");
      }
    } catch {}
  } catch {}
}

async function copyJsonl(source, target, secrets, onRow) {
  const input = fs.createReadStream(source, { encoding: "utf8" });
  let output;
  const sanitizeLine = (line) => {
    const clean = sanitizeJson(line, secrets, { inline: true });
    if (onRow && clean.trim()) {
      let row;
      try { row = JSON.parse(clean); } catch {}
      if (row && typeof row === "object") onRow(row);
    }
    return clean;
  };
  let pending = "";
  try {
    for await (const chunk of input) {
      output ??= fs.openSync(target, "w");
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      if (lines.length) {
        const clean = lines.map((line) => line.endsWith("\r")
          ? sanitizeLine(line.slice(0, -1)) + "\r" : sanitizeLine(line));
        fs.writeFileSync(output, clean.join("\n") + "\n", "utf8");
      }
    }
    output ??= fs.openSync(target, "w");
    if (pending) fs.writeFileSync(output, sanitizeLine(pending), "utf8");
  } catch (err) {
    if (err.code !== "ENOENT" || output !== undefined) throw err;
  } finally {
    if (output !== undefined) fs.closeSync(output);
  }
}

function summarize(dataDir, jobs, version, daemonInfo, doctorReport, counts, secrets, includedJobs) {
  const readCount = (file, key) => {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, file), "utf8"));
      return Array.isArray(parsed) ? parsed.length : Array.isArray(parsed?.[key]) ? parsed[key].length : 0;
    } catch { return 0; }
  };
  const failed = jobs.filter((job) => isFailedJob(job.snapshot))
    .sort((a, b) => b.snapshot.at - a.snapshot.at)
    .slice(0, 5)
    .map(({ id, snapshot }) => `- ${scrub(`${id} · ${snapshot.role} · ${snapshot.model} · ${snapshot.error || snapshot.status}`, secrets).slice(0, 400)}`);
  const { turns, reported, events, handshakes, authFailures, tailEvents } = counts;

  const host = daemonInfo?.host || "127.0.0.1";
  const port = daemonInfo?.port ?? "?";
  return [
    "# A.stand Diagnostic Bundle",
    "",
    `- Version: ${version || "unknown"}`,
    `- Generated: ${new Date().toISOString()}`,
    `- OS: ${process.platform} ${process.arch}`,
    `- Node: ${process.version}`,
    `- Daemon: http://${host}:${port}`,
    "",
    "## Counts",
    `- Clients: ${readCount("clients.json", "clients")}`,
    `- Extensions: ${readCount("extensions.json", "items")}`,
    `- Telemetry turns: ${turns}`,
    `- Cache turns reported: ${reported}`,
    `- Cache turns unreported: ${turns - reported}`,
    `- Daemon events logged: ${events} (handshakes=${handshakes}, auth/origin rejections=${authFailures})`,
    `- Job artifacts included: ${includedJobs}`,
    "",
    ...(doctorReport && Array.isArray(doctorReport.checks) ? [
      "## Environment Doctor",
      `- Overall: ${doctorReport.status} (${doctorReport.generatedAt || "unknown time"})`,
      ...doctorReport.checks.map(({ id, label, status, summary, remediation }) =>
        `- [${status}] ${label || id}: ${summary}${remediation ? ` ${remediation}` : ""}`),
      "",
    ] : []),
    "## Recent Daemon & Upstream Communication Events",
    ...(tailEvents.length ? tailEvents.toReversed() : ["- (none)"]),
    "",
    "## Last failed / errored jobs",
    ...(failed.length ? failed : ["- (none)"]),
    "",
  ].join("\n");
}
async function stageDiagnostics(root, stageDir, { daemonInfo, doctorReport, version, maxJobs, secrets }) {
  const counts = { turns: 0, reported: 0, events: 0, authFailures: 0, handshakes: 0, tailEvents: [] };
  const copy = (file, onRow) => copyJsonl(path.join(root, file), path.join(stageDir, file), secrets, onRow);
  await copy(DAEMON_EVENTS_FILE, ({ ts, type, ...details }) => {
    counts.events++;
    if (["mcp_auth_failed", "host_rejected", "origin_rejected"].includes(type)) counts.authFailures++;
    if (type === "client_handshake") counts.handshakes++;
    counts.tailEvents.push(`- ${ts || "?"} · ${type || "event"} · ${JSON.stringify(details).slice(0, 260)}`);
    if (counts.tailEvents.length > 10) counts.tailEvents.shift();
  });
  await copy("telemetry.jsonl", (row) => {
    counts.turns++;
    if (row.cacheReported === true) counts.reported++;
  });
  await copy("job-perf.jsonl");

  const jobs = selectJobs(root, Math.max(0, Math.min(200, Math.trunc(Number(maxJobs) || 15))));
  let includedJobs = 0;
  for (const file of ["settings.json", "clients.json", "extensions.json", "sessions.json", "receipts.json", "ui-trace.json"]) {
    const text = safeReadText(path.join(root, file));
    if (text == null) continue;
    const transform = file === "extensions.json" ? extensionMetadata : undefined;
    fs.writeFileSync(path.join(stageDir, file), sanitizeJson(text, secrets, { transform }), "utf8");
  }

  const jobsDir = path.join(root, "jobs");
  for (const { id: jobId } of jobs) {
    let jobIncluded = false;
    for (const suffix of [".status.json", ".log", ".checkpoint.json"]) {
      const file = `${jobId}${suffix}`;
      const isLog = suffix === ".log";
      const text = safeReadText(path.join(jobsDir, file), { capLog: isLog });
      if (text == null) continue;
      fs.mkdirSync(path.join(stageDir, "jobs"), { recursive: true });
      const clean = isLog ? scrub(text, secrets) : sanitizeJson(text, secrets);
      fs.writeFileSync(path.join(stageDir, "jobs", file), clean, "utf8");
      jobIncluded = true;
    }
    if (jobIncluded) includedJobs++;
  }
  fs.writeFileSync(
    path.join(stageDir, "00-DIAGNOSTIC-SUMMARY.md"),
    scrub(summarize(stageDir, jobs, version, daemonInfo, doctorReport, counts, secrets, includedJobs), secrets),
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "SECRETS_EXCLUDED.txt"),
    [
      "SECRETS EXCLUDED / 已排除敏感信息",
      "",
      "This bundle deliberately EXCLUDES secrets.json and every raw API key, client token,",
      "Bearer credential, sk-* key and ast_* token. All copied text was scrubbed through",
      "A.stand redactText plus the live daemon secret list.",
      "Conversation outputs (outputs/*.txt) and skill/template bodies in extensions.json are excluded.",
      "",
      "本诊断包故意排除了 secrets.json 及所有原始 API Key、客户端令牌、Bearer 凭据、",
      "sk-* 与 ast_* 密钥；所有文本均经过脱敏处理，可安全用于问题排查与共享。",
      "",
    ].join("\n"),
    "utf8"
  );
  return includedJobs;
}

function uniqueZipPath(outDir, baseName) {
  let candidate = path.join(outDir, `${baseName}.zip`);
  for (let i = 2; fs.existsSync(candidate); i++) {
    candidate = path.join(outDir, `${baseName}-${i}.zip`);
  }
  return candidate;
}

export async function exportSanitizedDiagnostics({
  dataDir,
  daemonInfo = {},
  doctorReport,
  version = "",
  maxJobs = 15,
  extraSecrets = [],
} = {}) {
  if (!dataDir) throw Object.assign(new Error("dataDir is required"), { status: 400 });
  const root = path.resolve(dataDir);
  const secrets = normalizeSecrets(Array.isArray(extraSecrets) ? extraSecrets : []);
  const baseName = `Astand_diag_${stamp(new Date())}`;
  const outDir = path.join(root, "diagnostics");
  fs.mkdirSync(outDir, { recursive: true });
  const zipPath = uniqueZipPath(outDir, baseName);
  const zipBase = path.basename(zipPath, ".zip");
  const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), "astand-diag-"));
  const stageDir = path.join(tmpParent, zipBase);
  fs.mkdirSync(stageDir, { recursive: true });
  let keepStage = false;
  try {
    const includedJobs = await stageDiagnostics(root, stageDir, { daemonInfo, doctorReport, version, maxJobs, secrets });
    try {
      await compressArchive({ stageDir, zipPath, prefix: zipBase });
    } catch (err) {
      // POSIX hosts without any archiver keep the previous behaviour: hand out the staged
      // directory instead of failing the export.
      if (err?.archiveUnavailable && process.platform !== "win32") {
        keepStage = true;
        return { ok: true, zipPath: null, fileName: zipBase, sizeBytes: null, includedJobs, dirPath: stageDir };
      }
      throw err;
    }
    const sizeBytes = fs.statSync(zipPath).size;
    return { ok: true, zipPath, fileName: path.basename(zipPath), sizeBytes, includedJobs, dirPath: stageDir };
  } finally {
    if (!keepStage) fs.rmSync(tmpParent, { recursive: true, force: true });
  }
}
export function openInExplorer(targetPath, { dataDir, selectFile = false } = {}) {
  const root = path.resolve(String(dataDir || ""));
  const target = path.resolve(String(targetPath || ""));
  if (!root || (target !== root && !target.startsWith(root + path.sep))) {
    throw Object.assign(new Error("Target path is outside the data directory"), { status: 400 });
  }
  const isFile = (() => { try { return fs.statSync(target).isFile(); } catch { return false; } })();
  let command;
  let args;
  if (process.platform === "win32") {
    command = "explorer.exe";
    args = selectFile && isFile ? [`/select,${target}`] : [target];
  } else if (process.platform === "darwin") {
    command = "open";
    args = selectFile ? ["-R", target] : [target];
  } else {
    command = "xdg-open";
    args = [target];
  }

  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {});
  child.unref();
  return { ok: true, path: target };
}
