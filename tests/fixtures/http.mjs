/**
 * HTTP / JSON-RPC fixtures shared by the daemon end-to-end suites.
 *
 * One canonical `request()` implementation replaces the two near-duplicate
 * copies that used to live in `scripts/e2e-test.mjs` and
 * `scripts/e2e-v2-daemon.mjs`: both had the same semantics (bounded timeout,
 * JSON body auto-parse, raw text always kept) and are now shared.
 */
import http from "node:http";

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Perform one HTTP request against 127.0.0.1 and resolve with
 * `{ status, headers, text, json }`. The request is destroyed (and therefore
 * rejected) once `timeoutMs` elapses.
 */
export function request(port, method, urlPath, { headers = {}, body, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: urlPath,
        headers: {
          ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    const timer = setTimeout(() => {
      req.destroy(new Error(`HTTP ${method} ${urlPath} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    req.on("close", () => clearTimeout(timer));
    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * Parse either a plain JSON-RPC response or an SSE frame carrying one.
 * Returns `null` when the payload carries no JSON-RPC object at all.
 */
export function parseRpc(res) {
  if (res?.json && typeof res.json === "object" && !Array.isArray(res.json)) return res.json;
  for (const frame of String(res?.text || "").split(/\r?\n\r?\n/)) {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n")
      .trim();
    if (!data) continue;
    try {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {}
  }
  return null;
}

/**
 * Minimal `http.ServerResponse` double for route-level tests: it records the
 * status code and parses the JSON body written by the handler.
 */
export function captureResponse() {
  return {
    status: 0,
    body: null,
    headersSent: false,
    writableEnded: false,
    writeHead(status) { this.status = status; this.headersSent = true; },
    end(text) { this.body = text ? JSON.parse(text) : null; this.writableEnded = true; },
  };
}

/** Promise that rejects with `TIMEOUT after ${ms}ms: ${label}`. */
export function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`TIMEOUT after ${ms}ms: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Poll `predicate` until it returns true; throws a labelled timeout error. */
export async function waitFor(predicate, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
