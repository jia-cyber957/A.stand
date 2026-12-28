import { execFileSync } from "node:child_process";
import { sanitizeHandoffText } from "../gatekeeper.mjs";

const HANDOFF_ACTIVITY_LIMIT = 15;
export const HANDOFF_OUTPUT_LIMIT = 1_200;
export const HANDOFF_PROGRESS_KINDS = new Set([
  "cmd", "cmd_done", "cmd_err", "read", "search", "edit", "write", "file", "tool", "tool_call",
]);
const HANDOFF_SKIP_KINDS = new Set([
  "start", "touch", "log", "triage", "triage_alert", "steer", "interrupt", "fallback", "error",
  "thought", "output",
]);

function gitStatusShort(cwd) {
  const dir = String(cwd || "").trim();
  if (!dir) return "（未提供工作目录，已跳过 git status）";
  try {
    const out = execFileSync("git", ["-c", "safe.directory=*", "status", "--short"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 2_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out ? out.slice(0, 4_000) : "工作区干净（无未提交改动）";
  } catch {
    return "（当前目录不是 Git 仓库或 git 不可用，已安全跳过 git status）";
  }
}

/**
 * Zero-AI, zero-network handoff brief. It is intentionally synchronous and reads only local state:
 * task goal, completed tool steps, `git status --short`, and the tail of the interrupted output.
 */
export function buildLocalHandoffBrief({
  originalPrompt = "",
  fromLabel = "",
  reason = "",
  activities = [],
  cwd = "",
  lastOutput = "",
} = {}) {
  const goal = String(originalPrompt || "").replace(/\r\n/g, "\n").trim().slice(0, 4_000);
  const steps = [];
  const seen = new Set();
  for (const activity of Array.isArray(activities) ? activities : []) {
    const kind = String(activity?.kind || activity?.type || "");
    if (!kind || HANDOFF_SKIP_KINDS.has(kind)) continue;
    if (kind === "cmd" && activity?.status === "running") continue;
    if (!HANDOFF_PROGRESS_KINDS.has(kind) && !String(activity?.summary || "").trim()) continue;
    const line = sanitizeHandoffText(activity?.summary || activity?.title || "", 240);
    if (!line) continue;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    steps.push(`- ${line}`);
    if (steps.length >= HANDOFF_ACTIVITY_LIMIT) break;
  }

  const tail = String(lastOutput || "").replace(/\r\n/g, "\n").slice(-HANDOFF_OUTPUT_LIMIT).trim();
  const from = sanitizeHandoffText(fromLabel, 80) || "上一个执行通道";
  const why = sanitizeHandoffText(reason, 120) || "渠道故障";
  return [
    "## 1. 原始任务目标",
    goal || "(未提供原始任务)",
    "## 2. 已完成操作",
    steps.length ? steps.join("\n") : "- 暂无已完成的实质性操作",
    "## 3. 当前现场（git status --short）",
    gitStatusShort(cwd),
    "## 4. 中断前最后输出",
    tail || "(无输出)",
    "## 5. 接力要求",
    `上一棒 ${from} 因 ${why} 中断。请直接基于硬盘当前现场继续完成原任务，先核对已有改动与未完成步骤；` +
      "不要推倒重做已完成的工作，也不要重复执行已经成功的命令。",
  ].join("\n\n");
}
