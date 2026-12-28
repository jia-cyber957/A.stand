import { createSseWriter, SSE_HEARTBEAT } from "../sse-writer.mjs";
import fs from "node:fs";
import path from "node:path";
import { SSE_PING_MS, parseBooleanFlag, readJsonBody, sendJson } from "../http-util.mjs";

/** Doctor, dashboard state, SSE stream, job detail, UI theme and orchestrator actions. */
export async function handleStateAndJobs(ctx, req, res, url, segments) {
  const { store, telemetry, orchestrator, broadcast, buildStatePayload, doctorOptions, sseClients } = ctx;
  const [, resource, id] = segments;

  if (req.method === "POST" && resource === "quit" && segments.length === 2) {
    if (!ctx.supervised) {
      sendJson(res, 409, { ok: false, error: "not_tauri_managed" });
    } else if (!ctx.shutdown) {
      sendJson(res, 503, { ok: false, error: "shutdown_unavailable" });
    } else {
      res.once("finish", () => { void ctx.shutdown(); });
      sendJson(res, 200, { ok: true });
    }
    return true;
  }

  if (req.method === "GET" && resource === "doctor" && segments.length === 2) {
    sendJson(res, 200, await orchestrator.runDoctor(doctorOptions()));
    return true;
  }

  if (req.method === "GET" && resource === "state") {
    const forceDetect = parseBooleanFlag(url.searchParams.get("forceDetect"));
    const fetchRateLimits = parseBooleanFlag(url.searchParams.get("fetchRateLimits"));
    // Fixed projection; history pagination lives exclusively at /api/jobs.
    const snapshot = ctx.snapshotCache.encode(await buildStatePayload(forceDetect, fetchRateLimits));
    res.setHeader("ETag", snapshot.etag);
    res.setHeader("Cache-Control", "private, no-cache");
    if (String(req.headers["if-none-match"] || "").split(/,\s*/).includes(snapshot.etag)) {
      res.writeHead(304); res.end();
    } else {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Length": snapshot.bytes.length });
      res.end(snapshot.bytes);
    }
    return true;
  }

  if (req.method === "GET" && resource === "events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const writer = createSseWriter(res, { onClose: () => sseClients.delete(res) });
    sseClients.add(res);
    const ping = setInterval(() => {
      try {
        writer.send(SSE_HEARTBEAT);
      } catch {
        clearInterval(ping);
        sseClients.delete(res);
      }
    }, SSE_PING_MS);
    ping.unref?.();
    const cleanup = () => {
      clearInterval(ping);
      writer.close();
      sseClients.delete(res);
    };
    req.on("close", cleanup);
    req.on("error", cleanup);
    res.on("close", cleanup);
    writer.send("retry: 3000\n\n");
    return true;
  }

  if (req.method === "GET" && resource === "jobs" && id) {
    sendJson(res, 200, orchestrator.getJobDetail(id));
    return true;
  }

  if (req.method === "POST" && resource === "ui-theme") {
    const body = await readJsonBody(req);
    if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
    const theme = body.value?.theme === "dark" ? "dark" : body.value?.theme === "light" ? "light" : "";
    if (!theme) { sendJson(res, 400, { ok: false, error: "Invalid theme" }); return true; }
    try {
      const themePath = path.join(store.dataDir, "ui-theme.txt");
      fs.mkdirSync(path.dirname(themePath), { recursive: true });
      fs.writeFileSync(themePath, `${theme}\n`, "utf8");
      sendJson(res, 200, { ok: true, theme });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
    return true;
  }

  if (req.method === "POST" && resource === "fetch-models") {
    const body = await readJsonBody(req);
    if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
    sendJson(res, 200, await orchestrator.fetchProviderModels(body.value || {}));
    return true;
  }

  if (req.method === "POST" && resource === "test-connection") {
    const body = await readJsonBody(req);
    if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
    sendJson(res, 200, await orchestrator.testConnection(body.value || {}));
    return true;
  }

  // Pool A #41 one-click release: exact account (accountScope/profileId) or whole slot.
  if (req.method === "POST" && resource === "cooldowns" && id === "clear" && segments.length === 3) {
    const body = await readJsonBody(req);
    if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
    const { modelId, accountScope, profileId } = body.value || {};
    if (typeof modelId !== "string" || !modelId.trim()) {
      sendJson(res, 400, { ok: false, error: "modelId_required" });
      return true;
    }
    const scoped = {
      ...(typeof accountScope === "string" && { accountScope }),
      ...(typeof profileId === "string" && { profileId }),
    };
    const result = store.clearAccountCooldown(modelId.trim(), scoped);
    if (result.ok) broadcast?.({ type: "state", domains: ["cooldowns"] });
    sendJson(res, result.ok ? 200 : 404, result);
    return true;
  }

  if (req.method === "POST" && resource === "session-action") {
    const body = await readJsonBody(req);
    if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
    const { action: sessionAction, sessionId, jobId, modelId, message } = body.value || {};
    let result;
    if (sessionAction === "clear_cooldown" && modelId) {
      store.clearCooldown(modelId);
      result = { ok: true, text: "cooldown cleared" };
    } else if (sessionAction === "interrupt" && jobId) {
      result = await orchestrator.stopJob(jobId);
    } else {
      result = await orchestrator.sessionAction({
        action: sessionAction,
        sessionId,
        jobId,
        message,
        // The console always attributes steering to the local UI.
        ...(sessionAction === "steer" && { steerSource: "ui" }),
      });
    }
    broadcast("orchestrator_state");
    sendJson(res, 200, {
      ok: true,
      actionResult: result,
      state: await buildStatePayload(false, false),
    });
    return true;
  }

  if (req.method === "POST" && resource === "dismiss-interrupted") {
    const body = await readJsonBody(req);
    if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
    const result = orchestrator.dismissInterrupted(body.value?.jobId);
    broadcast("orchestrator_state");
    sendJson(res, 200, {
      ok: true,
      actionResult: result,
      state: await buildStatePayload(false, false),
    });
    return true;
  }

  if (req.method === "POST" && resource === "clear-logs") {
    telemetry.clear();
    broadcast("telemetry_cleared");
    sendJson(res, 200, { ok: true, state: await buildStatePayload(false, false) });
    return true;
  }

  return false;
}
