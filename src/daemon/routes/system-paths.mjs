import { sendJson, timingSafeEqualString } from "../http-util.mjs";

/**
 * `GET /api/system/paths` — the only carrier of this machine's absolute install paths.
 *
 * The ordinary `/api/state` projection is cached, copied and screenshotted; a filesystem map of
 * the user's machine must not ride along in it. This route sits behind the global `/api/*`
 * UI-token gate AND additionally rejects URL-borne tokens: the token has to arrive in the
 * `X-Astand-UI-Token` header so it can never be replayed from browser history, a referrer or a
 * reverse-proxy access log. The reply is `no-store` for the same reason.
 */
export async function handleSystemPaths(ctx, req, res, url, segments) {
  const [, resource, action] = segments;
  if (resource !== "system" || action !== "paths" || segments.length !== 3) return false;
  if (req.method !== "GET") {
    sendJson(res, 405, { ok: false, error: "Method not allowed" });
    return true;
  }
  const header = req.headers["x-astand-ui-token"];
  if (typeof header !== "string" || !header || !timingSafeEqualString(header, ctx.resolvedUiToken)) {
    sendJson(res, 401, { ok: false, error: "X-Astand-UI-Token header required" });
    return true;
  }
  res.setHeader("Cache-Control", "private, no-store");
  sendJson(res, 200, { ok: true, paths: { ...ctx.systemPaths } });
  return true;
}
