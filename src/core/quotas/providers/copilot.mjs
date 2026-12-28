import { quantity } from "../schema.mjs";

// Legacy fixture/cache decoder. Never call the private gh endpoint.
export function parseCopilotUsage(json) {
  const plan = json?.copilot_plan || json?.access_type_sku;
  const account = json?.login;
  if (json?.access_type_sku === "no_access" || (json?.chat_enabled === false && !json.quota_snapshots)) {
    return { status: "not_subscribed", plan: json.copilot_plan, account };
  }
  const resetsAt = json?.quota_reset_date;
  const current = Object.entries(json?.quota_snapshots || {}).filter(([, item]) => item && item.unlimited !== true);
  const windows = current.map(([label, item]) => ({
    label, remainingPercent: item.percent_remaining, remaining: item.remaining ?? item.quota_remaining,
    limit: item.entitlement, unit: "requests", resetsAt: item.reset_at || resetsAt,
  }));
  if (!windows.length) {
    for (const [label, remaining] of Object.entries(json?.limited_user_quotas || {})) {
      windows.push({ label, remaining, limit: json?.monthly_quotas?.[label], unit: "requests",
        resetsAt: json?.limited_user_reset_date || resetsAt });
    }
  }
  return { plan, account, windows };
}

// Public SDK account.getQuota is unrelated to /usage (session tokens / costs).
// https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/usage-and-billing
export function parseCopilotEntitlement(response) {
  const snapshots = response?.quotaSnapshots;
  if (!snapshots || typeof snapshots !== "object" || Array.isArray(snapshots)) {
    return { status: "unknown", error: "unrecognized_response" };
  }
  const windows = [];
  for (const [label, meter] of Object.entries(snapshots)) {
    if (!/^[a-z0-9_-]{1,48}$/i.test(label) || !meter || meter.unlimited === true ||
        meter.entitlementRequests === -1 || meter.isUnlimited === true || meter.isUnlimitedEntitlement === true) continue;
    const limit = quantity(meter.entitlementRequests);
    const used = quantity(meter.usedRequests);
    const remainingPercent = quantity(meter.remainingPercentage);
    if (!(limit > 0) || remainingPercent > 100 || (remainingPercent === null && used === null)) continue;
    // Request entitlements and AI credits are not interchangeable.
    windows.push({ label, remainingPercent, limit, used, unit: "requests",
      ...(limit > 0 && used !== null && { remaining: Math.max(0, limit - used) }),
      resetsAt: meter.resetDate });
  }
  return windows.length ? { windows } : { status: "unknown", error: "unrecognized_response" };
}

// Fixed, read-only RPC vocabulary. No model session, prompt, credentials or tool approvals.
// SDK transport: github/copilot-sdk/nodejs/src/client.ts, connect then account.getQuota.
export function copilotQuotaExchange(child, { signal, stop, maxBytes }) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0), size = 0, done = false;
    let id = 0, method;
    const finish = async (error, value) => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", abort);
      child.stdin.end();
      try { await stop(child); } catch { /* preserve the original result */ }
      child.stdout.destroy();
      child.stderr.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const abort = () => void finish(signal.reason || new Error("Quota timeout"));
    const fail = () => void finish(new Error("Copilot quota RPC failed"));
    const send = name => {
      method = name;
      const body = JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: {} });
      child.stdin.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
    };
    const receive = msg => {
      if (msg?.jsonrpc !== "2.0" || msg.method || msg.id !== id) return;
      if (msg.error) {
        if (method === "connect" && msg.error.code === -32601) return send("ping");
        if (msg.error.code === -32601) return void finish(null, { status: "unsupported", error: "unsupported_version" });
        if (/not (?:logged|signed) in|unauthenticated|authentication required/i.test(msg.error.message)) {
          return void finish(null, { status: "unauthenticated" });
        }
        return fail();
      }
      if (method === "connect" || method === "ping") return send("account.getQuota");
      void finish(null, parseCopilotEntitlement(msg.result));
    };
    child.on("error", fail);
    child.on("close", fail);
    child.stdin.on("error", fail);
    child.stderr.on("data", chunk => { if ((size += chunk.length) > maxBytes) fail(); });
    child.stdout.on("data", chunk => {
      if (done) return;
      if ((size += chunk.length) > maxBytes) return fail();
      buf = Buffer.concat([buf, chunk]);
      while (!done) {
        const boundary = buf.indexOf("\r\n\r\n");
        if (boundary < 0) return;
        const header = buf.subarray(0, boundary).toString("ascii");
        const length = Number(/^Content-Length:\s*(\d+)\s*$/im.exec(header)?.[1]);
        if (!Number.isSafeInteger(length) || length <= 0 || length > maxBytes) return fail();
        const end = boundary + 4 + length;
        if (buf.length < end) return;
        try { receive(JSON.parse(buf.subarray(boundary + 4, end).toString("utf8"))); }
        catch { return fail(); }
        buf = buf.subarray(end);
      }
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    else send("connect");
  });
}

export async function readCopilotQuota({ run, accountVerified }) {
  if (accountVerified === false) return { status: "unknown", error: "not_configured" };
  return run("copilot", ["--headless", "--no-auto-update", "--stdio"], { copilotQuota: true });
}
