import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { claudeScope, claudeStatusPath, parseClaudeStatusLine } from "../quotas/providers/claude.mjs";

// Opt-in only. This one-shot tool never starts a daemon or edits Claude settings.
export async function receiveClaudeStatusLine(input, dataDir, home, env) {
  const chunks = [];
  let size = 0;
  for await (const chunk of input) {
    if ((size += chunk.length) > 256 * 1024) return false;
    chunks.push(Buffer.from(chunk));
  }
  const rate_limits = parseClaudeStatusLine(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  if (!Object.keys(rate_limits).length) return false;
  const scope = await claudeScope(home, env);
  if (!scope) return false;
  const dest = claudeStatusPath(dataDir);
  const tmp = dest + "." + randomUUID() + ".tmp";
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const payload = { v: 1, scope, at: Date.now(), rate_limits };
  await fs.writeFile(tmp, JSON.stringify(payload), { flag: "wx", mode: 0o600 });
  try { await fs.rename(tmp, dest); }
  finally { await fs.unlink(tmp).catch(() => {}); }
  return true;
}
