// Prompt deadlines are progress-based, not wall-clock based: a turn may legitimately run for
// hours while it streams reasoning/tool activity, but a silent stall must not hold a session forever.
export const DEFAULT_PROMPT_IDLE_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_PROMPT_ABSOLUTE_TIMEOUT_MS = 4 * 60 * 60_000;
export const DEFAULT_PROMPT_DRAIN_TIMEOUT_MS = 60_000;
// dsh only emits these committed-progress updates during a turn. Topology/config
// notifications and transport keepalives must not extend the prompt idle deadline.
const PROGRESS_UPDATE_KINDS = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "usage_update",
]);

export const ACP_PROMPT_TIMEOUT_DEFAULTS = Object.freeze({
  idleMs: DEFAULT_PROMPT_IDLE_TIMEOUT_MS,
  absoluteMs: DEFAULT_PROMPT_ABSOLUTE_TIMEOUT_MS,
  drainMs: DEFAULT_PROMPT_DRAIN_TIMEOUT_MS,
});

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * True only for committed agent progress that proves the model is still working.
 * `config_option_update`, `available_commands_update`, permission requests and any
 * transport keepalive must NOT extend the prompt idle deadline.
 */
export function isPromptProgressUpdate(update) {
  return Boolean(update && PROGRESS_UPDATE_KINDS.has(String(update.sessionUpdate || "")));
}

/**
 * Sliding idle + absolute deadline for one `session/prompt` request.
 * The idle window is renewed only by `touch()` (real progress); the absolute cap never moves.
 * The deadline is cleared at turn exit.
 */
export class PromptDeadline {
  constructor({ idleMs = DEFAULT_PROMPT_IDLE_TIMEOUT_MS, absoluteMs = DEFAULT_PROMPT_ABSOLUTE_TIMEOUT_MS, now = Date.now, onExpire } = {}) {
    this.idleMs = Math.max(1, Number(idleMs) || DEFAULT_PROMPT_IDLE_TIMEOUT_MS);
    this.absoluteMs = Math.max(this.idleMs, Number(absoluteMs) || DEFAULT_PROMPT_ABSOLUTE_TIMEOUT_MS);
    this.now = now;
    this.onExpire = typeof onExpire === "function" ? onExpire : null;
    this.startedAt = 0;
    this.lastProgressAt = 0;
    this.expiredReason = "";
    this.timer = null;
    this.armed = false;
  }

  start() {
    if (this.armed) return this;
    this.armed = true;
    this.startedAt = this.now();
    this.lastProgressAt = this.startedAt;
    this.#schedule();
    return this;
  }

  /** Record meaningful progress; only this renews the idle window. */
  touch() {
    if (!this.armed || this.expiredReason) return;
    this.lastProgressAt = this.now();
  }

  stop() {
    this.armed = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  snapshot() {
    return {
      startedAt: this.startedAt,
      lastProgressAt: this.lastProgressAt,
      idleMs: this.idleMs,
      absoluteMs: this.absoluteMs,
      expiredReason: this.expiredReason,
      armed: this.armed,
    };
  }

  #schedule() {
    if (this.timer) clearTimeout(this.timer);
    const now = this.now();
    const idleRemaining = this.lastProgressAt + this.idleMs - now;
    const absoluteRemaining = this.startedAt + this.absoluteMs - now;
    const wait = Math.max(1, Math.min(idleRemaining, absoluteRemaining));
    // Deliberately NOT unref'd: an in-flight prompt already owns a pending RPC, and the deadline
    // must fire deterministically so a stalled turn can never be left dangling.
    this.timer = setTimeout(() => this.#check(), wait);
  }

  #check() {
    this.timer = null;
    if (!this.armed || this.expiredReason) return;
    const now = this.now();
    let reason = "";
    if (now >= this.startedAt + this.absoluteMs) reason = "absolute";
    else if (now >= this.lastProgressAt + this.idleMs) reason = "idle";
    if (!reason) {
      this.#schedule();
      return;
    }
    this.expiredReason = reason;
    this.armed = false;
    try {
      this.onExpire?.(reason);
    } catch {}
  }
}
