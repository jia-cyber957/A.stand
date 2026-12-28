import crypto from "node:crypto";

export const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const SSE_PING_MS = 20_000;

const ALLOWED_ORIGIN_PATTERNS = [
  /^http:\/\/127\.0\.0\.1(:\d+)?$/i,
  /^http:\/\/localhost(:\d+)?$/i,
  /^tauri:\/\/localhost$/i,
  /^http:\/\/tauri\.localhost$/i,
  /^https:\/\/tauri\.localhost$/i,
];

export function isAllowedHost(hostHeader) {
  const value = String(hostHeader || "").trim().toLowerCase();
  if (!value) return false;
  return /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(value);
}

export function isAllowedOrigin(origin) {
  const value = String(origin || "").trim();
  if (!value) return true; // Non-browser clients (curl / MCP SDK) omit Origin.
  return ALLOWED_ORIGIN_PATTERNS.some((re) => re.test(value));
}

export function timingSafeEqualString(a, b) {
  const ha = crypto.createHash("sha256").update(String(a ?? "")).digest();
  const hb = crypto.createHash("sha256").update(String(b ?? "")).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function sendJson(res, status, payload) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export function sendJsonRpcError(res, status, message, code = -32001) {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null });
}

export function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      resolve(result);
    };
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        finish({ ok: false, status: 413, error: "Request body too large" });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return finish({ ok: true, value: undefined });
      try {
        finish({ ok: true, value: JSON.parse(text) });
      } catch {
        finish({ ok: false, status: 400, error: "Invalid JSON body" });
      }
    });
    req.on("error", () => finish({ ok: false, status: 400, error: "Request stream error" }));
    req.on("aborted", () => finish({ ok: false, status: 400, error: "Request aborted" }));
  });
}

export function parseBooleanFlag(value) {
  return value === "1" || value === "true" || value === "yes";
}

export function splitPath(urlPath) {
  try {
    return urlPath.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment));
  } catch {
    const err = new Error("Invalid path encoding");
    err.status = 400;
    throw err;
  }
}

export function extractMcpToken(req, url) {
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match) return match[1].trim();
  }
  const headerToken = req.headers["x-astand-token"];
  if (typeof headerToken === "string" && headerToken.trim()) return headerToken.trim();
  return url.searchParams.get("token") || "";
}
