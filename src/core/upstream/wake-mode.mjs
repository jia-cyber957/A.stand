import { DOORBELL_CAPABLE_HOST_KEYS, matchClientPreset, presetByKey } from "../clients-presets.mjs";

/**
 * Pool A #49: multi-host adaptive wakeup — pure judgement, no I/O.
 *
 * Mode A (`terminal_doorbell`): the upstream host can run a zero-token background
 * `wait-job.mjs` doorbell and wake its own conversation when the job exits
 * (Antigravity / Claude Code), and background async mode is enabled.
 * Mode B (`mcp_long_poll`): every other standard MCP host (Codex / Cursor /
 * Windsurf / VS Code / WorkBuddy / unknown), or async mode disabled. Results are
 * collected by polling `agent_relay_poll`; nothing promises an automatic wakeup.
 * Mode C was cut and is intentionally absent.
 */
export const WAKE_MODE_TERMINAL_DOORBELL = "terminal_doorbell";
export const WAKE_MODE_MCP_LONG_POLL = "mcp_long_poll";
export const WAKE_MODES = Object.freeze([WAKE_MODE_TERMINAL_DOORBELL, WAKE_MODE_MCP_LONG_POLL]);

/** Preset keys whose host can launch a background terminal doorbell that wakes the chat. */
export { DOORBELL_CAPABLE_HOST_KEYS };

/** Mode B default when `waitSec` is omitted: block like the pre-async default (capped downstream). */
export const MODE_B_DEFAULT_WAIT_SEC = 120;

export function normalizeWakeMode(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return WAKE_MODES.includes(text) ? text : "";
}

export function normalizeWakeupMode(value) {
  return value === "individual" ? "individual" : "batch";
}

/**
 * Best-known preset key for an upstream client record / handshake. Priority:
 * explicit brandKey/iconKey preset, then preset match over every reported name
 * (clientInfo.name, detected name, brand name, label). Unknown hosts yield "generic".
 */
export function hostKeyFromClient(client = {}) {
  const keyed = presetByKey(client.brandKey) || presetByKey(client.iconKey);
  if (keyed && keyed.key !== "generic") return keyed.key;
  const names = [
    client.clientInfo?.name,
    client.detectedClientName,
    client.clientName,
    client.name,
    client.label,
    client.customName,
  ];
  for (const name of names) {
    const preset = matchClientPreset(name);
    if (preset) return preset.key;
  }
  return keyed?.key || "generic";
}

// Live MCP calls and offline inspection must honor the same slot override and global switch.
export function clientWakeMode(client, settings) {
  return resolveWakeMode({
    wakeMode: client?.wakeMode,
    iconKey: client?.iconKey,
    detectedClientName: client?.detectedClientName,
    clientName: client?.clientName,
    label: client?.customName || client?.label,
    asyncBackgroundMode: settings?.asyncBackgroundMode === true,
  });
}

export function wakeModeGuidance(wakeMode, hostKey = "generic") {
  if (normalizeWakeMode(wakeMode) === WAKE_MODE_TERMINAL_DOORBELL) {
    return "Mode A terminal_doorbell：ask 省略 waitSec 即异步立返 jobId，并附零 Token 门铃命令 `node wait-job.mjs`；门铃退出时由终端宿主自动唤醒当前对话。wakeMode=terminal_doorbell";
  }
  return "Mode B mcp_long_poll：本宿主无后台自动唤醒（no automatic background wakeup，不会承诺后台自动开新轮）；ask 省略 waitSec 时默认阻塞等待（默认 120s，宿主工具超时能力允许时最长 800s，以 status 的 defaultBlockingWaitSec/maxBlockingWaitSec 为准）。未完结、超时或返回 check-in 后请留在当前轮次持续调用 agent_relay_poll(jobIds=[...]) 长轮询直到完成；已有工具句柄（cell/handle）仍在运行时原地等待该句柄，切勿重复派发相同任务，也切勿调用 wait-job.mjs 外部守候脚本。wakeMode=mcp_long_poll";
}

/**
 * Resolve the effective wake mode for one MCP session.
 * Precedence: explicit `wakeMode` override > async-off forces Mode B >
 * doorbell-capable host + async on = Mode A > Mode B.
 */
export function resolveWakeMode(input = {}) {
  const hostKey = hostKeyFromClient(input);
  const explicit = normalizeWakeMode(input.wakeMode ?? input.explicitWakeMode);
  const doorbellCapable = isDoorbellCapableHost(hostKey);
  const asyncBackgroundMode = input.asyncBackgroundMode === true;
  let wakeMode;
  let reason;
  if (explicit) {
    wakeMode = explicit;
    reason = "explicit-config";
  } else if (!asyncBackgroundMode) {
    wakeMode = WAKE_MODE_MCP_LONG_POLL;
    reason = "async-background-mode-off";
  } else if (doorbellCapable) {
    wakeMode = WAKE_MODE_TERMINAL_DOORBELL;
    reason = "doorbell-capable-host";
  } else {
    wakeMode = WAKE_MODE_MCP_LONG_POLL;
    reason = "standard-mcp-host";
  }
  return {
    wakeMode,
    mode: wakeMode === WAKE_MODE_TERMINAL_DOORBELL ? "A" : "B",
    hostKey,
    doorbellCapable,
    asyncBackgroundMode,
    explicit: Boolean(explicit),
    reason,
    guidance: wakeModeGuidance(wakeMode, hostKey),
  };
}

/**
 * Blocking wait budget for ask/poll under an adaptive wake mode and host tool timeout.
 * Mode B relaxes the legacy 120s cap only when the host's MCP tool timeout is >= 180s:
 * maxWaitSec = clamp(toolTimeoutSec - 60, 120, 800) (900s -> 800s, 600s -> 540s), default = min(max, 600).
 * Mode A and short/unknown-timeout Mode B hosts keep maxWaitSec = defaultWaitSec = 120.
 */
export function resolveBlockingWaitBudget({ wakeMode, toolTimeoutSec } = {}) {
  const normalized = normalizeWakeMode(wakeMode) || WAKE_MODE_MCP_LONG_POLL;
  const knownTimeout = Number.isFinite(toolTimeoutSec) ? toolTimeoutSec : null;
  if (normalized === WAKE_MODE_MCP_LONG_POLL && knownTimeout !== null && knownTimeout >= 180) {
    const maxWaitSec = Math.min(800, Math.max(120, Math.floor(knownTimeout) - 60));
    return {
      wakeMode: normalized,
      toolTimeoutSec: knownTimeout,
      maxWaitSec,
      defaultWaitSec: Math.min(maxWaitSec, 600),
    };
  }
  return { wakeMode: normalized, toolTimeoutSec: knownTimeout, maxWaitSec: 120, defaultWaitSec: 120 };
}

/**
 * Effective `waitSec` for `agent_relay_ask` under an adaptive wake mode.
 * Supports both `(wakeInfo, waitSec)` and legacy `(waitSec, wake)` argument orders.
 * Explicit `0` always means immediate async; explicit `>0` clamps to `maxWaitSec` when known.
 * Omitted: Mode A launches async (0); Mode B blocks using `defaultWaitSec` (or 120 fallback).
 */
export function effectiveAskWaitSec(first, second) {
  const [waitSec, wake] = first && typeof first === "object" ? [second, first] : [first, second];
  if (waitSec !== undefined && waitSec !== null) {
    if (waitSec <= 0) return 0;
    return Number.isFinite(wake?.maxWaitSec) ? Math.min(waitSec, wake.maxWaitSec) : waitSec;
  }
  if (normalizeWakeMode(wake?.wakeMode) === WAKE_MODE_TERMINAL_DOORBELL) return 0;
  return Number.isFinite(wake?.defaultWaitSec) ? wake.defaultWaitSec : MODE_B_DEFAULT_WAIT_SEC;
}

/** Strip Mode A doorbell / rearm / "发一句继续" lines from orchestrator receipts for Mode B replies. */
export function stripModeBDoorbellText(text) {
  return String(text ?? "")
    .split("\n")
    .filter((line) => !/doorbell|wait-job\.mjs|--rearm\b|\bre-?arm\b|重新挂钟|发一句/i.test(line))
    .join("\n");
}

export function isDoorbellCapableHost(hostKey) {
  return DOORBELL_CAPABLE_HOST_KEYS.includes(hostKey);
}

/** One-line next-hop hint appended to ask replies so the Lead never has to guess the wake contract. */
export function wakeReplyLine(wake, { jobId = "", wakeupMode = "batch" } = {}) {
  const resolved = wake?.wakeMode ? wake : resolveWakeMode(wake || {});
  const ids = jobId ? `[${JSON.stringify(jobId)}]` : "[...]";
  const asyncTag = resolved.asyncBackgroundMode ? "（asyncBackgroundMode 已开启：后台完工不主动推送）" : "";
  if (resolved.wakeMode === WAKE_MODE_TERMINAL_DOORBELL) {
    return `Wake mode: terminal_doorbell (Mode A) — ${asyncTag}请运行门铃命令等待零 Token 唤醒，或调用 agent_relay_poll(jobIds=${ids}) 接回结果（多窗口共用 clientId 时仅拉取本窗口 jobId）。`;
  }
  return `Wake mode: mcp_long_poll (Mode B) — 本宿主无后台自动唤醒（no automatic background wakeup）${asyncTag}，请留在当前轮次用 agent_relay_poll(jobIds=${ids}, wakeupMode="${normalizeWakeupMode(wakeupMode)}") 长轮询接回结果直到完成（超时或 check-in 后接着拉取，原地等待已有工具句柄，切勿重复派单；多窗口共用 clientId 时仅拉取本窗口 jobId）。`;
}

export function pollWakeGuidance(wake, wakeupMode, { locked = false } = {}) {
  const resolved = wake?.wakeMode ? wake : resolveWakeMode(wake || {});
  const strategy = normalizeWakeupMode(wakeupMode);
  const strategyText = strategy === "individual"
    ? "wakeupMode=individual：任一任务完结/失败即返回，其余仍在运行的任务持续用 agent_relay_poll 拉取"
    : "wakeupMode=batch：等全部任务完结（或任一出错/巡检到期）再统一返回，未完结任务持续用 agent_relay_poll 拉取";
  return `Wake mode: ${resolved.wakeMode} · wakeupMode: ${strategy} — ${strategyText}。${locked ? "（已由用户策略锁定，不可覆盖）" : ""}`;
}
