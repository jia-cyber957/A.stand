import fs from "node:fs";
import path from "node:path";
import { isRunningStatusFile } from "./fs-utils.mjs";

export function pruneExpiredSessions(store) {
  const days = store.settings.retentionDays;
  if (!days || days <= 0) return 0;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const [k, rec] of Object.entries(store.sessions.records)) {
    const ts = Date.parse(rec.updatedAt || rec.createdAt || "");
    if (Number.isFinite(ts) && ts < cutoff) {
      delete store.sessions.records[k];
      removed++;
    }
  }
  if (removed > 0) store.saveSessions();
  // Handoff receipts follow the same retention window as sessions/jobs.
  let receiptsRemoved = 0;
  for (const [k, rec] of Object.entries(store.receipts?.items || {})) {
    const ts = Date.parse(rec?.createdAt || "");
    if (Number.isFinite(ts) && ts < cutoff) {
      delete store.receipts.items[k];
      receiptsRemoved++;
    }
  }
  if (receiptsRemoved > 0) store.saveReceipts();
  // Also prune expired job logs, structured events, status snapshots & outputs under <dataDir>/jobs/ and <dataDir>/outputs/
  for (const sub of ["jobs", "outputs"]) {
    try {
      const dir = path.join(store.dataDir, sub);
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        // Running jobs still own their snapshot; never prune a live status file by mtime alone.
        const isStatus = name.endsWith(".status.json");
        if (!isStatus && !(sub === "jobs" && name.endsWith(".events.json")) && !name.endsWith(".log") && !name.endsWith(".txt") && !name.endsWith(".md")) continue;
        if (isStatus && isRunningStatusFile(path.join(dir, name))) continue;
        const fp = path.join(dir, name);
        try {
          const st = fs.statSync(fp);
          if (st.isFile() && st.mtimeMs < cutoff) {
            fs.unlinkSync(fp);
          }
        } catch {}
      }
    } catch {}
  }
  return removed;
}
