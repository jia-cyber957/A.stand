import fs from "node:fs";
import path from "node:path";
import { collectDiagnosticSecrets, exportSanitizedDiagnostics, openInExplorer } from "../../core/diagnostics.mjs";
import { readJsonBody, sendJson } from "../http-util.mjs";

/** Sanitized diagnostics bundle export and log-folder reveal. */
export async function handleDiagnostics(ctx, req, res, url, segments) {
  const { store, orchestrator, version, doctorOptions, resolvedUiToken } = ctx;
  const [, resource, id] = segments;
  if (resource !== "diagnostics") return false;

  if (req.method === "POST" && id === "export") {
    const body = await readJsonBody(req);
    if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
    const input = body.value || {};
    const maxJobs = Math.max(1, Math.min(100, Number(input.maxJobs) || 15));
    const extraSecrets = collectDiagnosticSecrets(store, [resolvedUiToken]);
    try {
      const options = doctorOptions();
      const result = await exportSanitizedDiagnostics({
        dataDir: store.dataDir,
        daemonInfo: options.daemonInfo,
        doctorReport: await orchestrator.runDoctor(options),
        version,
        maxJobs,
        extraSecrets,
      });
      let revealError = "";
      if (input.reveal === true && result.zipPath) {
        try {
          openInExplorer(result.zipPath, { dataDir: store.dataDir, selectFile: true });
        } catch (err) {
          revealError = err?.message || String(err);
        }
      }
      sendJson(res, 200, { ok: true, ...result, ...(revealError ? { revealError } : {}) });
    } catch (err) {
      sendJson(res, Number(err?.status) || 500, { ok: false, error: err?.message || String(err) });
    }
    return true;
  }

  if (req.method === "POST" && id === "open-logs") {
    const body = await readJsonBody(req);
    if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
    const subdir = ["root", "jobs", "diagnostics"].includes(body.value?.subdir) ? body.value.subdir : "root";
    const target = subdir === "root" ? store.dataDir : path.join(store.dataDir, subdir);
    try {
      fs.mkdirSync(target, { recursive: true });
      openInExplorer(target, { dataDir: store.dataDir });
      sendJson(res, 200, { ok: true, path: target });
    } catch (err) {
      sendJson(res, Number(err?.status) || 500, { ok: false, error: err?.message || String(err) });
    }
    return true;
  }

  return false;
}
