import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * CodeBuddy CLI does not report token usage over ACP, but it persists exact per-step
 * provider usage into `~/.codebuddy/projects/<encoded-cwd>/<sessionId>.jsonl`.
 * These helpers read that local transcript; they never fabricate missing usage.
 */

const finiteNum = (value) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

function firstNum(...values) {
  for (const value of values) {
    const num = finiteNum(value);
    if (num !== null) return num;
  }
  return null;
}

/** First positive entry; 0 when fields exist but are all zero; null when none are reported. */
function firstPositiveOrZero(...values) {
  let present = false;
  for (const value of values) {
    const num = finiteNum(value);
    if (num === null) continue;
    present = true;
    if (num > 0) return num;
  }
  return present ? 0 : null;
}

const cleanString = (value) => (typeof value === "string" ? value.trim() : "");

/** Encode an absolute workspace path the way CodeBuddy names its project folders. */
export function encodeCodebuddyProjectDir(cwd) {
  const text = String(cwd || "").trim().replace(/[\\/]+$/, "");
  if (!text) return "";
  return text
    .replace(/^([A-Za-z]):/, (_, drive) => drive.toLowerCase())
    .replace(/[\\/:]/g, "-");
}

export function resolveCodebuddyHome(home = "") {
  const explicit = cleanString(home);
  if (explicit) return explicit;
  const fromEnv = cleanString(process.env.CODEBUDDY_HOME);
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), ".codebuddy");
}

function homeFrom(opts) {
  if (typeof opts === "string") return resolveCodebuddyHome(opts);
  return resolveCodebuddyHome(opts?.codebuddyHome || opts?.home || "");
}

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

/** Resolve the session transcript: encoded cwd folder first, then scan all projects. */
export function findCodebuddySessionFile(sessionId, cwd, opts = {}) {
  const id = cleanString(sessionId);
  if (!id || /[\\/\0]/.test(id) || id.includes("..")) return "";
  const projectsRoot = path.join(homeFrom(opts), "projects");
  const encoded = encodeCodebuddyProjectDir(cwd);
  if (encoded) {
    const direct = path.join(projectsRoot, encoded, `${id}.jsonl`);
    if (isFile(direct)) return direct;
  }
  try {
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(projectsRoot, entry.name, `${id}.jsonl`);
      if (isFile(candidate)) return candidate;
    }
  } catch {}
  return "";
}

/**
 * Parse provider usage records from CodeBuddy JSONL lines. Each usage-bearing record
 * (`function_call` or assistant `message`) carries `providerData.rawUsage` / `.usage`;
 * rows are deduplicated by `(conversationRequestId, stepSeq)` (or `messageId`).
 */
export function parseCodebuddyUsageLines(text) {
  const steps = [];
  const indexByKey = new Map();
  const lines = String(text || "").split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line || (!line.includes('"rawUsage"') && !line.includes('"usage"'))) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (!record || typeof record !== "object") continue;
    const pd = record.providerData && typeof record.providerData === "object"
      ? record.providerData : record;
    const raw = pd.rawUsage && typeof pd.rawUsage === "object" ? pd.rawUsage
      : record.rawUsage && typeof record.rawUsage === "object" ? record.rawUsage : null;
    const usage = pd.usage && typeof pd.usage === "object" ? pd.usage
      : record.usage && typeof record.usage === "object" ? record.usage : null;
    if (!raw && !usage) continue;
    const source = raw || {};
    const inputTokens = firstNum(source.prompt_tokens, source.input_tokens, source.inputTokens, usage?.inputTokens);
    const outputTokens = firstNum(source.completion_tokens, source.output_tokens, source.outputTokens, usage?.outputTokens);
    const totalTokens = firstNum(source.total_tokens, source.totalTokens, usage?.totalTokens);
    const cachedInputTokens = firstPositiveOrZero(
      source.cache_read_input_tokens,
      source.prompt_cache_hit_tokens,
      source.prompt_tokens_details?.cached_tokens,
      source.cached_tokens,
      usage?.inputTokensDetails?.[0]?.cached_tokens,
    );
    const cacheWriteInputTokens = firstPositiveOrZero(
      source.cache_creation_input_tokens,
      source.prompt_cache_write_tokens,
      source.cache_write_input_tokens,
      source.cacheWriteInputTokens,
    );
    const thinkingTokens = firstPositiveOrZero(
      source.completion_thinking_tokens,
      source.completion_tokens_details?.reasoning_tokens,
      source.thinking_tokens,
      usage?.outputTokensDetails?.[0]?.reasoning_tokens,
    ) ?? 0;
    if (inputTokens === null && outputTokens === null && totalTokens === null && cachedInputTokens === null) continue;
    const conversationRequestId = cleanString(pd.conversationRequestId);
    const stepSeq = Number.isInteger(pd.stepSeq) ? pd.stepSeq : finiteNum(pd.stepSeq);
    const messageId = cleanString(pd.messageId || record.messageId || record.id);
    const key = conversationRequestId && stepSeq !== null
      ? `${conversationRequestId}:${stepSeq}`
      : messageId ? `message:${messageId}` : `line:${index}`;
    const step = {
      key,
      conversationRequestId,
      stepSeq,
      messageId,
      model: cleanString(pd.model || pd.requestModelId),
      inputTokens,
      cachedInputTokens,
      cacheWriteInputTokens,
      outputTokens,
      totalTokens,
      thinkingTokens,
      credit: finiteNum(source.credit) ?? 0,
    };
    if (indexByKey.has(key)) {
      steps[indexByKey.get(key)] = step;
    } else {
      indexByKey.set(key, steps.length);
      steps.push(step);
    }
  }
  return steps;
}

export function aggregateCodebuddyUsage(steps) {
  const list = Array.isArray(steps) ? steps : [];
  let inputTokens = null, cachedInputTokens = null, cacheWriteInputTokens = null;
  let outputTokens = null, totalTokens = null, thinkingTokens = 0, credit = 0;
  for (const step of list) {
    if (!step || typeof step !== "object") continue;
    const input = finiteNum(step.inputTokens);
    if (input !== null) inputTokens = (inputTokens ?? 0) + input;
    const cached = finiteNum(step.cachedInputTokens);
    if (cached !== null) cachedInputTokens = (cachedInputTokens ?? 0) + cached;
    const cacheWrite = finiteNum(step.cacheWriteInputTokens);
    if (cacheWrite !== null) cacheWriteInputTokens = (cacheWriteInputTokens ?? 0) + cacheWrite;
    const output = finiteNum(step.outputTokens);
    if (output !== null) outputTokens = (outputTokens ?? 0) + output;
    const total = finiteNum(step.totalTokens);
    if (total !== null) totalTokens = (totalTokens ?? 0) + total;
    thinkingTokens += finiteNum(step.thinkingTokens) ?? 0;
    credit += finiteNum(step.credit) ?? 0;
  }
  if (totalTokens === null && (inputTokens !== null || outputTokens !== null)) {
    totalTokens = (inputTokens ?? 0) + (outputTokens ?? 0);
  }
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    totalTokens,
    thinkingTokens,
    credit: Math.round(credit * 1e6) / 1e6,
    stepCount: list.length,
  };
}

function readSessionStepsSync(sessionId, cwd, opts = {}) {
  const file = findCodebuddySessionFile(sessionId, cwd, opts);
  if (!file) return null;
  try {
    return { file, steps: parseCodebuddyUsageLines(fs.readFileSync(file, "utf8")) };
  } catch {
    return null;
  }
}

export function countCodebuddyUsageSteps(sessionId, cwd, opts = {}) {
  return readSessionStepsSync(sessionId, cwd, opts)?.steps.length ?? 0;
}

/**
 * Read usage steps appended after `prevStepCount`, polling briefly (up to ~600ms) so
 * CodeBuddy's asynchronous transcript flush lands before we give up. Returns
 * `{ file, steps, usage }` or null when no new usage is available; never throws.
 */
export async function readCodebuddyTurnUsage(sessionId, cwd, prevStepCount = 0, opts = {}) {
  if (!cleanString(sessionId)) return null;
  const waitMs = finiteNum(opts?.waitMs) ?? 600;
  const pollMs = Math.max(10, finiteNum(opts?.pollMs) ?? 60);
  const startedAt = Date.now();
  let snap = null;
  for (;;) {
    snap = readSessionStepsSync(sessionId, cwd, opts);
    if (snap && snap.steps.length > prevStepCount) break;
    if (Date.now() - startedAt >= waitMs) break;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  if (!snap) return null;
  const steps = snap.steps.slice(Math.max(0, Number(prevStepCount) || 0));
  if (!steps.length) return null;
  return { file: snap.file, steps, usage: aggregateCodebuddyUsage(steps) };
}
