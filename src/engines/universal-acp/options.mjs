import { normalizeUsage } from "../../core/telemetry.mjs";

const round1 = (n) => Math.round(n * 10) / 10;
const asNumber = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
/**
 * Flatten ACP model catalogs from either:
 *  - `configOptions` array (`{ id/category: "model", options: [...] }`, used by OpenCode / Doubao / MiniMax Code)
 *  - `session/new` result object (`{ configOptions, models: { availableModels: [...] } }`, used by Qoder CN / Global)
 */
export function collectAcpModelOptions(source) {
  const configOptions = Array.isArray(source) ? source : source?.configOptions;
  const catalog = (Array.isArray(configOptions) ? configOptions : []).find(
    (option) => option?.id === "model" || option?.category === "model"
  );
  const out = [], seen = new Set();
  const push = (value, name = "", description = "") => {
    const clean = typeof value === "string" ? value.trim() : "";
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push({
      value: clean,
      name: typeof name === "string" ? name.trim() : "",
      ...(description ? { description: String(description).trim() } : {}),
    });
  };
  const walk = (items) => {
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || typeof item !== "object") continue;
      if (Array.isArray(item.options)) { walk(item.options); continue; }
      const value =
        typeof item.value === "string"
          ? item.value
          : typeof item.modelId === "string"
          ? item.modelId
          : typeof item.id === "string"
          ? item.id
          : "";
      push(value, item.name || item.displayName || "", item.description || "");
    }
  };
  walk(catalog?.options);
  if (!Array.isArray(source)) {
    const avail = source?.models?.availableModels || source?.availableModels || [];
    walk(avail);
    if (!out.length) {
      const current = source?.models?.currentModelId || catalog?.currentValue || "";
      if (typeof current === "string" && current.trim() && current.trim().toLowerCase() !== "default") {
        push(current, current);
      }
    }
  }
  return out;
}
/**
 * OpenCode reports inputTokens EXCLUDING cachedReadTokens while totalTokens covers both.
 * Detect that shape and normalize to normalizeUsage's inclusive contract.
 */
export function normalizeAcpUsage(raw, { contextWindow = null, contextUsed = null } = {}) {
  if (!raw || typeof raw !== "object") {
    const usage = normalizeUsage("openai", contextWindow ? { contextWindow } : null);
    if (contextWindow && contextUsed != null) usage.contextPct = round1((contextUsed / contextWindow) * 100);
    return usage;
  }
  const input = asNumber(raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens);
  const cached = asNumber(raw.cachedReadTokens ?? raw.cacheReadInputTokens ?? raw.cachedInputTokens ?? raw.cache_read_input_tokens);
  const cacheWrite = asNumber(raw.cachedWriteTokens ?? raw.cacheWriteInputTokens ?? raw.cachedWriteInputTokens ?? raw.cache_write_input_tokens);
  const output = asNumber(raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens);
  const total = asNumber(raw.totalTokens ?? raw.total_tokens);
  let totalInput = input;
  if (input != null && cached != null && total != null) {
    const expected = input + cached + (output || 0);
    if (Math.abs(total - expected) <= Math.max(2, Math.round(total * 0.02))) totalInput = input + cached;
  }
  const usage = normalizeUsage("openai", {
    inputTokens: totalInput, cachedInputTokens: cached, cacheWriteInputTokens: cacheWrite,
    outputTokens: output, contextWindow: contextWindow ?? raw.contextWindow,
  });
  if (contextWindow && contextUsed != null) usage.contextPct = round1((contextUsed / contextWindow) * 100);
  return usage;
}
