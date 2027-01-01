export function applyTurn1CustomRules(prompt, customRules, isFirstTurn) {
  if (!isFirstTurn) return prompt;
  const rules = customRules?.trim();
  return rules ? `[Role Custom Rules]\n${rules}\n[/Role Custom Rules]\n\n${prompt}` : prompt;
}

/**
 * Turn-1 anti-nesting guard.
 *
 * A CLI that is simultaneously an A.stand upstream and one of our sub-engines (Codex today)
 * can otherwise see the `a-stand` MCP server from inside a sub-agent turn and try to delegate
 * again, which only burns tokens before failing. The guard is a plain instruction injected on
 * Turn 1 only, so Turn 2+ keeps a byte-identical prefix and the upstream Prompt Cache survives.
 */
export const NO_NESTED_RELAY_RULE = [
  "[Nested Delegation Disabled]",
  "You are already a sub-agent of A.stand. Never call the `a-stand` MCP server or any `agent_relay_*` tool",
  "(agent_relay_ask / agent_relay_poll / agent_relay_session / agent_relay_providers_and_queue / agent_relay_pricing / agent_relay_extensions / agent_relay_plugins)",
  "to delegate nested work, and never spawn another A.stand sub-agent. Finish the task inside this turn",
  "yourself and report the result back.",
  "[/Nested Delegation Disabled]",
].join("\n");

export function applyTurn1IsolationGuard(prompt, isFirstTurn) {
  if (!isFirstTurn) return prompt;
  const text = String(prompt ?? "");
  return text.includes("[Nested Delegation Disabled]") ? text : `${NO_NESTED_RELAY_RULE}\n\n${text}`;
}

/**
 * Continuation prompt for a non-Codex soft steer: the live turn was gracefully interrupted so the
 * lead agent could correct course, and the same session resumes with the correction applied.
 */
const SOFT_READ_ONLY_PROMPT_BLOCK = [
  "[Strict Read-Only Task]",
  "This is a strict read-only task. Inspect files and code only.",
  "Never create, edit, modify, or delete any files, and never execute shell commands.",
  "Return all of your findings, analysis, and recommendations as text only.",
  "[/Strict Read-Only Task]",
].join("\n");

export function buildSoftReadOnlyPromptBlock() {
  return SOFT_READ_ONLY_PROMPT_BLOCK;
}

export function buildSoftSteerPrompt(message, partialText = "") {
  const correction = String(message || "").trim();
  const progress = String(partialText || "").trim().slice(-1200);
  return [
    "[Mid-run Correction from the Lead Agent]",
    "Your previous turn was gracefully interrupted so the lead agent could correct course.",
    progress ? `Progress so far (may be partial):\n${progress}` : "",
    `Correction: ${correction}`,
    "Continue the SAME task from where you stopped and apply the correction. Do not restart from scratch and do not redo finished work.",
  ].filter(Boolean).join("\n\n");
}

// Merges the role's hand-written custom rules with compiled skill/template rules.
// Kept pure so Turn 2+ (session reuse) stays byte-identical and Prompt Cache safe.
export function mergeTurn1Rules(customRules, extensionText) {
  const base = String(customRules || "").trim();
  const extra = String(extensionText || "").trim();
  if (!extra) return base;
  return base ? `${base}\n\n${extra}` : extra;
}

export function deriveSessionTitle(title, prompt) {
  const explicit = String(title || "").replace(/\s+/g, " ").trim();
  if (explicit) return explicit.slice(0, 60);
  const raw = String(prompt || "")
    .replace(/[#*`>_\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!raw) return "";
  return raw.length > 42 ? `${raw.slice(0, 41).trimEnd()}…` : raw;
}
