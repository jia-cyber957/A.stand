import fs from "node:fs";
import path from "node:path";
import { decompressZstdFile, toLongFsPath } from "./fs-utils.mjs";
import { parseAcpProjectionRecord } from "./projection.mjs";

/**
 * Read the dsh session-projection cache record for one session.
 * Returns `{ snapshot, path, mtimeMs }` or null; never throws.
 */
export function readProjectionCacheRecord(dshHome, sessionId) {
  if (!dshHome || !sessionId) return null;
  try {
    const file = path.join(dshHome, "storages", "session_projcache", "sessions", `${sessionId}.json`);
    const fsPath = toLongFsPath(file);
    if (!fs.existsSync(fsPath)) return null;
    const stat = fs.statSync(fsPath);
    const text = fs.readFileSync(fsPath, "utf8");
    const snapshot = parseAcpProjectionRecord(text);
    if (!snapshot) return null;
    return { snapshot, path: file, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Read the last assistant usage / stop reason from the on-disk session transcript.
 * Waits briefly (up to 600ms) for dsh's async session persistence to flush the new turn/end.
 */
export async function readDshSessionCacheUsage(dataDir, dshHome, sessionId, prevTurnCount = 0) {
  if (!dshHome || !sessionId) return null;
  const readOnce = () => {
    try {
      const sessionsRoot = path.join(dshHome, "sessions");
      if (!fs.existsSync(toLongFsPath(sessionsRoot))) return null;
      let targetFile = "";
      for (const wsEntry of fs.readdirSync(toLongFsPath(sessionsRoot))) {
        const candZstd = path.join(sessionsRoot, wsEntry, sessionId, "session.v4.jsonl.zstd");
        if (fs.existsSync(toLongFsPath(candZstd))) {
          targetFile = candZstd;
          break;
        }
        const candPlain = path.join(sessionsRoot, wsEntry, sessionId, "session.v4.jsonl");
        if (fs.existsSync(toLongFsPath(candPlain))) {
          targetFile = candPlain;
          break;
        }
      }
      if (!targetFile) return null;
      const text = decompressZstdFile(targetFile, dataDir);
      if (!text) return null;
      const lines = text.split(/\r?\n/);
      let turnEnds = 0;
      let lastStopReason = "";
      let lastUsage = null;
      let lastStep = null;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        if (line.includes('"turn/end"')) {
          turnEnds++;
          try {
            const obj = JSON.parse(line);
            const kind = obj?.data?.reason?.kind || obj?.data?.stopReason || "";
            if (kind) lastStopReason = String(kind);
          } catch {}
        } else if (line.includes('"assistant/message"')) {
          try {
            const obj = JSON.parse(line);
            const u = obj?.data?.usage || obj?.data?.message?.usage;
            if (u && typeof u === "object" && (typeof u.inputTokens === "number" || typeof u.cacheReadTokens === "number")) {
              lastUsage = u;
            }
            const turn = obj?.data?.turn;
            const step = obj?.data?.step;
            if (Number.isInteger(turn) && Number.isInteger(step)) lastStep = { turn, step };
          } catch {}
        }
      }
      if (!lastUsage) return { turnEnds, lastStopReason, lastStep, usage: null };
      const uncached = typeof lastUsage.inputTokens === "number" ? lastUsage.inputTokens : 0;
      const hasCache = typeof lastUsage.cacheReadTokens === "number";
      const cached = hasCache ? lastUsage.cacheReadTokens : null;
      const cacheWrite = typeof lastUsage.cacheWriteTokens === "number" ? lastUsage.cacheWriteTokens : 0;
      const totalInput = uncached + (cached || 0) + cacheWrite;
      return {
        turnEnds,
        lastStopReason,
        lastStep,
        usage: {
          inputTokens: totalInput > 0 ? totalInput : null,
          ...(hasCache ? { cachedInputTokens: cached } : {}),
          ...(cacheWrite > 0 ? { cacheWriteInputTokens: cacheWrite } : {}),
          ...(typeof lastUsage.outputTokens === "number" ? { outputTokens: lastUsage.outputTokens } : {}),
        },
      };
    } catch {
      return null;
    }
  };

  // Wait briefly (up to 600ms) for dsh's async session persistence to flush the new turn/end
  let best = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    const snap = readOnce();
    if (snap && (snap.usage || snap.lastStopReason)) best = snap;
    if (snap && snap.turnEnds > prevTurnCount && (snap.usage || snap.lastStopReason)) return snap;
    await new Promise((r) => setTimeout(r, 60));
  }
  return best;
}

export function countDshTurnEnds(dataDir, dshHome, sessionId) {
  if (!dshHome || !sessionId) return 0;
  try {
    const sessionsRoot = path.join(dshHome, "sessions");
    if (!fs.existsSync(toLongFsPath(sessionsRoot))) return 0;
    for (const wsEntry of fs.readdirSync(toLongFsPath(sessionsRoot))) {
      for (const fname of ["session.v4.jsonl.zstd", "session.v4.jsonl"]) {
        const fp = path.join(sessionsRoot, wsEntry, sessionId, fname);
        if (!fs.existsSync(toLongFsPath(fp))) continue;
        const text = decompressZstdFile(fp, dataDir);
        if (!text) continue;
        return (text.match(/"turn\/end"/g) || []).length;
      }
    }
  } catch {}
  return 0;
}
