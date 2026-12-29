import { outputPreview } from "./acp-base/output.mjs";
import { resolveCliBinary } from "../core/downstream/execution.mjs";
import { ROLE_SPECS } from "../core/constants.mjs";
import { resolveCliPresetBinary } from "../core/paths.mjs";
import { normalizeUsage } from "../core/telemetry.mjs";
import { runCliProcess, safeKillAll } from "./base.mjs";
import { markRateLimitError } from "../core/error-classify.mjs";

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const HEALTH_TIMEOUT_MS = 8_000;

function oneLine(text, max = 140) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function buildPrompt(prompt, role) {
  const spec = ROLE_SPECS[role] || ROLE_SPECS.oracle;
  return `[Role Instructions]\n${spec.developerInstructions}\n\n[Task]\n${prompt}`;
}

/** Replace `{prompt}` inside an argv slot; append when no placeholder exists. Never joins a shell string. */
export function buildHeadlessArgv(template, prompt) {
  const args = Array.isArray(template) ? [...template] : [];
  let replaced = false;
  const out = args.map((arg) => {
    if (typeof arg !== "string" || !arg.includes("{prompt}")) return arg;
    replaced = true;
    return arg.replaceAll("{prompt}", prompt);
  });
  if (!replaced) out.push(prompt);
  return out;
}

export class UniversalHeadlessEngine {
  supportsResume = false;

  constructor(descriptor, resolveBinaryFn = resolveCliPresetBinary) {
    this.id = descriptor.id;
    this.descriptor = descriptor;
    this.resolveBinaryFn = resolveBinaryFn;
    // Concurrent turns each own a child process: a single `this.proc` field used to be
    // clobbered by the second spawn, orphaning the first child on interrupt/shutdown.
    this.activeProcs = new Map();
    this.latestModels = [];
  }

  /** Compatibility view for callers that still read a single `proc` field. */
  get proc() {
    let last = null;
    for (const p of this.activeProcs.values()) last = p;
    return last;
  }

  async runTurn({ cwd, role, sandbox, prompt, model, onActivity, timeoutMs, absoluteTimeoutMs, signal, requireResume }) {
    if (sandbox === "read-only") throw new Error("[SANDBOX_UNAVAILABLE] This headless CLI does not implement the requested read-only sandbox.");
    if (requireResume) throw Object.assign(new Error("Headless CLIs cannot resume sessions"), { sessionResumeFailed: true });
    const startedAt = Date.now();
    const bin = resolveCliBinary(this);
    const fullPrompt = buildPrompt(String(prompt || ""), role);
    const args = buildHeadlessArgv(this.descriptor.args, fullPrompt);
    let stdout = "";
    let stderr = "";
    let lastEmit = 0;
    const emit = (status = "running", final = false) => {
      const now = Date.now();
      if (!final && now - lastEmit < 800) return;
      lastEmit = now;
      onActivity?.({
        id: `headless_${startedAt}`,
        type: "output",
        kind: "output",
        title: oneLine(stdout || "receiving output"),
        status,
        summary: oneLine(stdout || "(no output yet)"),
        ...outputPreview(stdout),
      });
    };
    let outcome;
    try {
      outcome = await runCliProcess(this, {
        bin, args, cwd, signal, timeoutMs: timeoutMs || absoluteTimeoutMs || DEFAULT_TIMEOUT_MS, absoluteTimeoutMs,
      }, proc => {
        proc.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; emit(); });
        proc.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; emit(); });
        emit();
      });
    } catch (error) {
      throw markRateLimitError(error, stderr);
    }
    if (outcome.code !== 0) {
      const err = new Error(
        `[${this.id}] headless CLI exited with code ${outcome.code}${outcome.signal ? ` (${outcome.signal})` : ""}: ${oneLine(stderr, 400)}`
      );
      throw markRateLimitError(err, stderr);
    }
    const text = stdout.trim() || stderr.trim() || "(no response text)";
    emit("done", true);
    return {
      sessionId: "",
      turnId: "",
      reused: false,
      resumedFromDisk: false,
      resolvedModel: model?.modelName || "",
      appliedEffort: "medium",
      text,
      stopReason: "end_turn",
      truncated: false,
      usage: normalizeUsage("universal-headless", null),
      usageProvenance: { source: "none", scope: "headless", skipReason: "headless-cli-reports-no-usage" },
      actions: [],
      elapsedMs: Date.now() - startedAt,
    };
  }

  async listModels() {
    // Pool A #53: headless engines have no model discovery. Never fabricate a
    // `cli:<id>:default` slot and never spawn a process to guess one — an empty
    // catalog surfaces as 尚未选择模型 in the UI.
    this.latestModels = [];
    return this.latestModels;
  }

  async healthCheck() {
    const startedAt = Date.now();
    try {
      let out = "";
      const result = await runCliProcess(this, {
        bin: resolveCliBinary(this), args: ["--version"], timeoutMs: HEALTH_TIMEOUT_MS,
      }, proc => {
        proc.stdout.setEncoding("utf8").on("data", chunk => { if (out.length < 256) out += chunk; });
        proc.stderr.resume();
      });
      const version = out.trim().split(/\r?\n/)[0]?.slice(0, 80) || "";
      return {
        ok: result.code === 0 && Boolean(version),
        latencyMs: Date.now() - startedAt,
        version,
        error: result.code === 0 ? undefined : `exited with code ${result.code}`,
      };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - startedAt, version: "", error: err?.message || String(err) };
    }
  }

  async interruptTurn() {
    const children = [...this.activeProcs.values()];
    const result = await safeKillAll(children);
    // Keep every process whose exit could not be verified so a later shutdown can retry it.
    if (result.verified) for (const proc of children) this.activeProcs.delete(proc);
    return result;
  }

  async shutdown() {
    return this.interruptTurn();
  }
}
