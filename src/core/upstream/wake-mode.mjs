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
  const codexLine = hostKey === "codex"
    ? " Codex 没有后台自动唤醒：任务完成后请稍后发一句「继续」，再调用 agent_relay_poll 拉取结果（recover/ack 契约不变）。"
    : "";
  return `Mode B mcp_long_poll：该宿主没有终端自动后台唤醒（no automatic background wakeup），不会承诺门铃自动唤醒新对话；ask 省略 waitSec 时默认阻塞等待，超时或以 waitSec=0 真并行发射后，请用 agent_relay_poll(jobIds=[...]) 标准 MCP 长轮询拉取结果。${codexLine}wakeMode=mcp_long_poll`;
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
 * Effective `waitSec` for `agent_relay_ask` under an adaptive wake mode.
 * Explicit values always win (`0` = immediate async on every host, `>0` = explicit wait).
 * Omitted: Mode A launches async (doorbell); Mode B blocks (long-poll collection).
 */
export function effectiveAskWaitSec(waitSec, wake) {
  if (waitSec !== undefined && waitSec !== null) return waitSec;
  return normalizeWakeMode(wake?.wakeMode) === WAKE_MODE_TERMINAL_DOORBELL ? 0 : MODE_B_DEFAULT_WAIT_SEC;
}

export function isDoorbellCapableHost(hostKey) {
  return DOORBELL_CAPABLE_HOST_KEYS.includes(hostKey);
}

/** One-line	next-hop hint appended to ask/poll replies so the Lead never has to guess the wake contract. */
export function wakeReplyLine(wake, { jobId = "", wakeupMode = "batch" } = {}) {
  const resolved = wake?.wakeMode ? wake : resolveWakeMode(wake || {});
  const ids = jobId ? `[${JSON.stringify(jobId)}]` : "[...]";
  const asyncTag = resolved.asyncBackgroundMode ? "（asyncBackgroundMode 已开启：后台完工不主动推送）" : "";
  if (resolved.wakeMode === WAKE_MODE_TERMINAL_DOORBELL) {
    return `Wake mode: terminal_doorbell (Mode A) — ${asyncTag}请运行门铃命令等待零 Token 唤醒，或调用 agent_relay_poll(jobIds=${ids}) 接回结果（多窗口共用 clientId 时仅拉取本窗口 jobId）。`;
  }
  return `Wake mode: mcp_long_poll (Mode B) — 本宿主无自动后台唤醒（no automatic background wakeup）${asyncTag}，请用 agent_relay_poll(jobIds=${ids}, wakeupMode="${normalizeWakeupMode(wakeupMode)}") 长轮询接回结果（多窗口共用 clientId 时仅拉取本窗口 jobId）${resolved.hostKey === "codex" ? "，稍后可发一句「继续」" : ""}。`;
}

export function pollWakeGuidance(wake, wakeupMode) {
  const resolved = wake?.wakeMode ? wake : resolveWakeMode(wake || {});
  const strategy = normalizeWakeupMode(wakeupMode);
  const strategyText = strategy === "individual"
    ? "wakeupMode=individual：任一任务完结/失败即返回，其余仍在运行的任务继续用 agent_relay_poll 拉取"
    : "wakeupMode=batch：等全部任务完结（或任一出错/巡检到期）再统一返回";
  return `Wake mode: ${resolved.wakeMode} · wakeupMode: ${strategy} — ${strategyText}。`;
}
