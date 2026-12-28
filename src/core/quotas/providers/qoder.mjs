import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { stripVTControlCharacters } from "node:util";

export function parseQoderCredits(text) {
  const lines = stripVTControlCharacters(text).replace(/[,，](?=\d{3}\b)/g, "");
  const windows = [];
  for (const [label, pattern] of [
    ["Plan credits", /(?:Plan Credits Used|套餐积分(?:已用|使用量)?|已用套餐积分)\s*[:：]\s*([\d.]+)\s*\/\s*([\d.]+)/i],
    ["Add-on credits", /(?:Add-on Credits Used|加量包积分(?:已用)?|已用加量包积分)\s*[:：]\s*([\d.]+)\s*\/\s*([\d.]+)/i],
    ["Team credits", /(?:Org Resource Package|组织资源包)\s*[:：]\s*([\d.]+)\s*\/\s*([\d.]+)/i],
  ]) {
    const match = pattern.exec(lines);
    if (!match) continue;
    const used = Number(match[1]), limit = Number(match[2]);
    if (!Number.isFinite(used) || !Number.isFinite(limit)) continue;
    windows.push({ label, used, limit, remaining: Math.max(0, limit - used), unit: "credits" });
  }
  return windows.length ? { windows, plan: /Qoder(?:CN)? Plan\s*:\s*Free/i.test(lines) ? "Free" : undefined } : null;
}

let qoderPtyChain = Promise.resolve();

// Qoder 1.1.x status --output json has no quota. Read only the built-in /usage
// dialog. Never submit text unless the CLI has displayed the slash-command menu.
// Serialize PTY launches so Qoder & Qoder CN never starve each other at startup.
export function readQoderQuota(params) {
  const run = () => runQoderQuotaPty(params);
  const next = qoderPtyChain.then(run, run);
  qoderPtyChain = next.catch(() => {});
  return next;
}

async function runQoderQuotaPty({ provider, profileId, qoderDirectory, signal, env }) {
  if (signal?.aborted) return { status: "timeout" };
  const cn = provider === "qoder-cn";
  const entry = path.join(env.APPDATA || "", "npm", "node_modules", cn ?
    "@qodercn-ai/qoderclicn/bundle/qoderclicn.js" : "@qoder-ai/qodercli/bundle/qodercli.js");
  const unsupported = { status: "unsupported", error: "unsupported_version" };
  if (process.platform !== "win32" || !fs.existsSync(entry)) return unsupported;
  let pty;
  try { pty = createRequire(import.meta.url)("@lydell/node-pty"); } catch { return unsupported; }
  const args = [entry, ...(profileId === "default" ? [] : ["--config-dir", qoderDirectory])];
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "astand-usage-"));
  return new Promise(resolve => {
    let proc, buffer = "", stage = 0, sent = 0, finished = false, trusted = false;
    const remove = () => { try { fs.rmdirSync(cwd); } catch {} };
    const abort = () => finish({ status: "timeout" });
    const finish = result => {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      signal?.removeEventListener("abort", abort);
      try { proc?.kill(); } catch {}
      remove();
      resolve(result);
    };
    const deadline = Date.now() + 34000;
    const timer = setInterval(() => {
      if (Date.now() > deadline || signal?.aborted) return abort();
      const text = stripVTControlCharacters(buffer);
      try {
        if (!stage && /Do you trust the files in this folder|信任此文件夹/.test(text)) {
          // Only the new, empty scratch directory owned by this probe. Never
          // accept a trust prompt for the user's workspace or their home.
          if (trusted || !text.includes(path.basename(cwd)) || fs.readdirSync(cwd).length) return;
          trusted = true;
          buffer = "";
          proc.write("\r");
        } else if (!stage && /Model\s*·\s*ctx|模型\s*·\s*ctx/i.test(text)) {
          stage = 1;
          sent = Date.now();
          buffer = "";
          proc.write("/usage");
        } else if (stage === 1 && Date.now() - sent > 650 && /\/usage\b/.test(text)) {
          stage = 2;
          buffer = "";
          proc.write("\r");
        } else if (stage === 2 && /Total Duration|总时长|Plan Credits Used|套餐积分/.test(text)) {
          const result = parseQoderCredits(text);
          if (result) finish(result);
        }
      } catch { finish(unsupported); }
    }, 250);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      proc = pty.spawn(process.execPath, args, { cwd, cols: 125, rows: 40, env: {
        ...env, TERM: "xterm-256color", COLORTERM: "truecolor", NO_COLOR: "1",
      } });
      proc.onData(chunk => {
        buffer = (buffer + chunk).slice(-32768);
        if (chunk.includes("\x1b[6n") && !finished) { try { proc.write("\x1b[1;1R"); } catch {} }
      });
      proc.onExit(() => { remove(); finish(unsupported); });
    } catch { finish(unsupported); }
  });
}
