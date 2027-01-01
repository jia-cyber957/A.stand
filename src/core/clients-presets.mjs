import crypto from "node:crypto";

/**
 * Built-in upstream MCP client presets.
 * `patterns` are matched case-insensitively as substrings of the MCP `clientInfo.name`
 * reported during the `initialize` handshake, so an upstream AI can be identified on Turn 1.
 */
const PROFILES = [
  {
    key: "antigravity",
    terminalDoorbell: true,
    toolTimeoutSec: 900,
    label: "Antigravity",
    color: "#4f46e5",
    patterns: ["antigravity", "agy", "google-antigravity"],
    antiRecursionEngines: ["antigravity"],
  },
  {
    key: "codex",
    toolTimeoutSec: 900,
    label: "Codex CLI",
    color: "#10a37f",
    patterns: ["codex", "openai-codex"],
    antiRecursionEngines: ["codex"],
  },
  {
    key: "claude-code",
    terminalDoorbell: true,
    toolTimeoutSec: 900,
    label: "Claude Code",
    color: "#d97757",
    patterns: ["claude", "claude-code", "anthropic"],
    antiRecursionEngines: ["claude-code"],
  },
  {
    key: "cursor",
    label: "Cursor",
    color: "#111827",
    patterns: ["cursor"],
    antiRecursionEngines: [],
  },
  {
    key: "workbuddy",
    label: "WorkBuddy",
    color: "#0ea5e9",
    patterns: ["workbuddy", "codebuddy", "tencent"],
    antiRecursionEngines: [],
  },
  {
    key: "windsurf",
    label: "Windsurf",
    color: "#06b6d4",
    patterns: ["windsurf", "codeium"],
    antiRecursionEngines: [],
  },
  {
    key: "vscode",
    label: "VS Code / Cline",
    color: "#007acc",
    patterns: ["vscode", "visual studio code", "cline", "roo"],
    antiRecursionEngines: [],
  },
  {
    key: "generic",
    label: "MCP Client",
    color: "#64748b",
    patterns: [],
    antiRecursionEngines: [],
  },
];

// Keep the /api/state presentation schema unchanged. Unknown hosts default to MCP polling.
export const DOORBELL_CAPABLE_HOST_KEYS = Object.freeze(PROFILES.filter(p => p.terminalDoorbell).map(p => p.key));
export const CLIENT_PRESETS = PROFILES.map(({ terminalDoorbell, ...preset }) => preset);
export const GENERIC_PRESET = CLIENT_PRESETS[CLIENT_PRESETS.length - 1];
const TOKEN_PREFIX = "ast_";

export function newClientToken() {
  return `${TOKEN_PREFIX}${crypto.randomBytes(16).toString("hex")}`;
}

export function newClientId() {
  return `cli_${crypto.randomBytes(6).toString("hex")}`;
}

export function matchClientPreset(name) {
  const needle = String(name || "").trim().toLowerCase();
  if (!needle) return null;
  for (const preset of CLIENT_PRESETS) {
    if (preset.key === "generic") continue;
    if (preset.patterns.some((pattern) => needle.includes(pattern))) return preset;
  }
  return null;
}

export function presetByKey(key) {
  return CLIENT_PRESETS.find((preset) => preset.key === key) || null;
}

/** Declared host MCP tool timeout capability (seconds), or 0 when the preset has no known long timeout. */
export function presetToolTimeoutSec(key) {
  return PROFILES.find((preset) => preset.key === key)?.toolTimeoutSec || 0;
}
