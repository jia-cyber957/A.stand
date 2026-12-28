import path from "node:path";

import { readJsonBody, sendJson } from "../http-util.mjs";
import {
  configureUpstreamHost,
  detectUpstreamHosts,
  removeUpstreamHost,
} from "../../core/upstream-hosts/manager.mjs";

/**
 * Local AI host adapter routes.
 *
 *   GET  /api/upstream-hosts                     -> probe every supported host
 *   POST /api/upstream-hosts/:hostId/configure   -> controlled write (MCP + rules + Skills)
 *   POST /api/upstream-hosts/:hostId/remove      -> controlled removal of the a-stand footprint
 *
 * The whole /api/* surface is already UI-token gated upstream. A conflict is always answered with
 * 409 + `fallbackRecommended` and zero writes, so the console can steer the user to the Prompt
 * fallback instead of silently overwriting somebody else's configuration.
 */
export async function handleUpstreamHosts(ctx, req, res, url, segments) {
  const [, resource, hostId, action] = segments;
  if (resource !== "upstream-hosts") return false;

  const { clientRegistry, broadcast, buildStatePayload, mcpUrl, systemPaths, store, upstreamHostOptions } = ctx;
  const options = () => ({
    dataDir: store?.dataDir || "",
    clientRegistry,
    mcpUrl: typeof mcpUrl === "function" ? mcpUrl() : "",
    bridgeScript: systemPaths?.bridgeScript || "",
    rulesSourceFile: systemPaths?.rulesFile || "",
    skillsSourceDir: systemPaths?.skillsFile ? path.dirname(systemPaths.skillsFile) : "",
    ...(upstreamHostOptions || {}),
  });

  if (req.method === "GET" && segments.length === 2) {
    let hosts;
    try {
      hosts = detectUpstreamHosts(options());
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
      return true;
    }
    sendJson(res, 200, { ok: true, hosts });
    return true;
  }

  if (req.method !== "POST" || segments.length !== 4 || !hostId) return false;
  if (action !== "configure" && action !== "remove") return false;

  const body = await readJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { ok: false, error: body.error });
    return true;
  }
  const input = body.value || {};

  let result;
  try {
    result = action === "configure"
      ? configureUpstreamHost({ hostId, clientId: input.clientId || "", transport: input.transport || "http", ...options() })
      : removeUpstreamHost({ hostId, revokeClient: input.revokeClient === true, ...options() });
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    sendJson(res, status, { ok: false, code: err?.code || "UPSTREAM_HOST_WRITE_FAILED", error: err?.message || String(err) });
    return true;
  }

  if (!result.ok) {
    const status = Number.isInteger(result.status) ? result.status : 409;
    sendJson(res, status, {
      ok: false,
      code: result.code || "HOST_CONFLICT",
      error: result.error || "检测到配置冲突，已拒绝自动写入",
      ...(result.fallbackRecommended ? { fallbackRecommended: true } : {}),
      ...(result.host ? { host: result.host } : {}),
    });
    return true;
  }

  broadcast("client_updated");
  sendJson(res, 200, {
    ok: true,
    host: result.host,
    ...(action === "configure" ? { client: result.client, transport: result.transport } : { revokedClientId: result.revokedClientId }),
    backupDir: result.backupDir,
    changedFiles: result.changedFiles,
    state: await buildStatePayload(false, false),
  });
  return true;
}
