import { spawn } from "node:child_process";
import readline from "node:readline";
import { ROLE_SPECS } from "../core/constants.mjs";
import { normalizeEffort } from "../core/effort.mjs";
import { resolveGenericBinary } from "../core/paths.mjs";
import { normalizeUsage } from "../core/telemetry.mjs";
import { launchForShell } from "./universal-acp/env.mjs";
import { outputPreview } from "./acp-base/output.mjs";
import { proseTitle, safeKillAll, utf8EnvChecked } from "./base.mjs";
import { processBudget } from "./acp-base/pool.mjs";

/**
 * Map A.stand's unified tier onto Claude Code's native `--effort` vocabulary. The CLI
 * (verified against 2.1.337 `--help`) accepts `low / medium / high / xhigh / max`, so `max`
 * passes through as `max`; legacy `off` reads as `low` and unknown values fall back to
 * `medium` via the shared contract. Returns `null` when no tier was requested, so callers
 * omit the flag and keep the CLI's own default.
 */
export function claudeNativeEffort(effort) {
  if (effort === undefined || effort === null || (typeof effort === "string" && !effort.trim())) return null;
  return normalizeEffort(effort);
}

/** Build the exact CLI startup argv for one turn (factored out so tests can assert it). */
export function buildClaudeCodeArgs({ role, model, effort, sandbox, existingSessionId, spec } = {}) {
  const args = ["-p", "--output-format", "stream-json", "--verbose"];
  if (existingSessionId) {
    args.push("--resume", existingSessionId);
  } else if (spec?.developerInstructions) {
    args.push("--append-system-prompt", spec.developerInstructions);
  }
  if (model?.modelName) {
    args.push("--model", model.modelName);
  }
  const nativeEffort = claudeNativeEffort(effort);
  if (nativeEffort) {
    args.push("--effort", nativeEffort);
  }
  if (sandbox === "read-only") {
    // Exact, auditable inspection commands only: no arbitrary Bash, no shell metacharacters and
    // no `:*` prefix (which would also approve write variants such as `git branch -D`).
    args.push("--allowedTools", [
      "Read", "Glob", "Grep", "LS",
      "Bash(git diff)", "Bash(git status)", "Bash(git status --short)", "Bash(git log)",
      "Bash(git log --oneline)", "Bash(git branch --show-current)", "Bash(git rev-parse HEAD)",
      "Bash(ls)", "Bash(ls -la)", "Bash(pwd)",
    ].join(","));
  } else if (sandbox === "danger-full-access") {
    args.push("--permission-mode", "bypassPermissions");
  } else {
    args.push("--permission-mode", "acceptEdits");
  }
  return args;
}

/**
 * Official Claude Code CLI adapter (`claude -p --output-format stream-json --resume`).
 * Zero mutation to ~/.claude — all scoping & permissions are passed via ephemeral flags.
 */
export class ClaudeCodeEngine {
  constructor({ mountedBuddy = false } = {}) {
    // CodeBuddy's ACP does not advertise imported models. Its documented -p endpoint
    // speaks stream-json and accepts the same model/permission arguments as Claude.
    this.id = mountedBuddy ? "codebuddy" : "claude-code";
    this.activeProcs = new Map(); // sessionId -> proc
  }

  async runTurn({ cwd, role, model, effort, sandbox, prompt, existingSessionId, onActivity, onSessionReady, launchOverlay }) {
    const buddy = this.id === "codebuddy";
    if (buddy && (!launchOverlay?.env?.CODEBUDDY_BASE_URL || sandbox === "read-only"))
      throw new Error("[MOUNT_UNAVAILABLE] CodeBuddy requires a valid mount and writable sandbox.");
    const bin = resolveGenericBinary(buddy ? "codebuddy" : "claude");
    if (!bin) {
      if (buddy) throw new Error("CodeBuddy CLI not found");
      throw new Error(
        "Claude Code CLI (`claude`) not found. Install via: npm install -g @anthropic-ai/claude-code"
      );
    }

    const t0 = Date.now();
    const spec = ROLE_SPECS[role] || ROLE_SPECS.oracle;
    // Only set static role prompt on session creation so --resume prefix stays cache-stable
    const args = buildClaudeCodeArgs({ role, model, effort, sandbox, existingSessionId, spec });
    const nativeEffort = claudeNativeEffort(effort);

    const child = launchForShell(bin.command, args, bin.useShell);
    if (!this.probeOnly) await processBudget.assertRedZoneCapacity();
    const proc = spawn(child.command, child.args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: child.windowsVerbatimArguments,
      env: { ...await utf8EnvChecked(), ...launchOverlay?.env },
    });
    const releaseEphemeral = processBudget.trackEphemeral(this.id, proc);

    let procKey = existingSessionId || Symbol("pending Claude Code session");
    this.activeProcs.set(procKey, proc);

    let sessionId = existingSessionId || "";
    let finalText = "";
    let failedResult = false;
    let rawUsage = null;
    let resolvedModel = model?.modelName || "claude-code";
    const actions = [];
    const stderrLines = [];

    return new Promise((resolve, reject) => {
      readline.createInterface({ input: proc.stdout }).on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let ev;
        try {
          ev = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (ev.session_id) {
          sessionId = ev.session_id;
          if (procKey !== sessionId && this.activeProcs.get(procKey) === proc) {
            this.activeProcs.delete(procKey);
            procKey = sessionId;
            this.activeProcs.set(procKey, proc);
          }
          onSessionReady?.(sessionId);
        }
        if (ev.type === "assistant" && ev.message) {
          if (ev.message.model) resolvedModel = ev.message.model;
          if (ev.message.usage) rawUsage = ev.message.usage;
          if (Array.isArray(ev.message.content)) {
            for (const [index, block] of ev.message.content.entries()) {
              if (block.type === "tool_use" && block.name) {
                actions.push(`tool: ${block.name}`);
                onActivity?.({ type: "cmd_start", summary: `tool: ${block.name}` });
              } else if (block.type === "text" && block.text) {
                finalText = block.text;
                const summary = proseTitle(block.text);
                onActivity?.({ ...(ev.message.id && { id: "claude_" + ev.message.id + "_" + index }),
                  type: "output", kind: "output", status: "done", summary, ...outputPreview(block.text) });
              }
            }
          }
        } else if (ev.type === "result") {
          failedResult = ev.is_error === true || ev.subtype?.startsWith("error");
          if (ev.session_id) sessionId = ev.session_id;
          if (typeof ev.result === "string" && ev.result) finalText = ev.result;
          if (ev.usage) rawUsage = ev.usage;
        }
      });

      readline.createInterface({ input: proc.stderr }).on("line", (line) => {
        if (line.trim()) stderrLines.push(line.trim());
      });

      proc.on("error", (err) => {
        releaseEphemeral();
        reject(err);
      });

      proc.on("close", (code) => {
        releaseEphemeral();
        if (this.activeProcs.get(procKey) === proc) this.activeProcs.delete(procKey);
        if (model?.mounted && (code !== 0 || failedResult || !finalText)) {
          return reject(new Error(this.id + " API stream did not complete"));
        }
        if (code !== 0) {
          const msg = `claude exited (${code}): ${stderrLines.slice(-5).join(" | ")}`;
          const err = new Error(msg);
          if (finalText) err.partialText = finalText;
          const low = msg.toLowerCase();
          if (low.includes("rate limit") || low.includes("429") || low.includes("limit reached")) {
            err.isRateLimit = true;
            err.resetsAtMs = Date.now() + 5 * 60 * 60 * 1000;
          }
          reject(err);
          return;
        }
        resolve({
          sessionId,
          turnId: "",
          reused: Boolean(existingSessionId),
          resumedFromDisk: Boolean(existingSessionId),
          resolvedModel,
          appliedEffort: nativeEffort || "",
          text: finalText || "(no response text)",
          usage: normalizeUsage(this.id, rawUsage),
          actions,
          elapsedMs: Date.now() - t0,
        });
      });

      proc.stdin.write(prompt);
      proc.stdin.end();
    });
  }

  async interruptTurn(sessionId) {
    return safeKillAll([this.activeProcs.get(sessionId)]);
  }

  async shutdown() {
    return safeKillAll([...this.activeProcs.values()]);
  }
}
