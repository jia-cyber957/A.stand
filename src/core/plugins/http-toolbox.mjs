import { lookup as dnsLookup } from "node:dns/promises";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { pluginError } from "./codes.mjs";
import { isMiniMaxBrokerDestination, MINIMAX_BROKER_BINDINGS, MINIMAX_BROKER_PLUGIN_ID } from "./minimax-broker.mjs";
import { parseAnchoredSlot } from "./account-anchors.mjs";

const MAX_BODY = 512 * 1024;
const MAX_REQUEST = 32 * 1024;
const MAX_REDIRECTS = 3;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const OMIT_HEADERS = /^(?:cookie2?|host|connection|content-length|transfer-encoding|upgrade|forwarded|proxy-|x-forwarded-)/i;
const ACCEPT_METHODS = new Set(["GET", "HEAD", "POST"]);
export const WORKBUDDY_CREDENTIAL_MODE = "workbuddy";
export const COOKIE_CREDENTIAL_MODE = "cookie";
const local = new BlockList();
// The last tuple element is the prefix length, preceding elements are prefix octets.
for (const network of [[0, 8], [10, 8], [100, 64, 10], [127, 8], [169, 254, 16], [172, 16, 12],
  [192, 0, 0, 24], [192, 0, 2, 24], [192, 88, 99, 24], [192, 168, 16], [198, 18, 15],
  [198, 51, 100, 24], [203, 0, 113, 24], [224, 3]]) {
  const prefix = network.at(-1);
  const octets = network.slice(0, -1);
  while (octets.length < 4) octets.push(0);
  local.addSubnet(octets.join("."), prefix, "ipv4");
}
for (const [ip, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]]) {
  local.addSubnet(ip, prefix, "ipv6");
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export function isPublicPluginAddress(address) {
  const family = isIP(address);
  if (family === 4) return !local.check(address, "ipv4");
  return family === 6 && globalV6.check(address, "ipv6") && !local.check(address, "ipv6");
}

export function pluginHttpsUrl(value, domains) {
  if (typeof value !== "string" || value.length > 4096) throw new Error("Invalid plugin URL");
  let url;
  try { url = new URL(value); } catch { throw pluginError("domain_not_allowed", "Invalid plugin URL"); }
  const name = url.hostname;
  if (url.protocol !== "https:" || url.port || url.username || url.password || isIP(name.replace(/^\[|\]$/g, "")) ||
      name === "localhost" || /\.(?:localhost|local|internal|home\.arpa)$/.test(name) || !domains.includes(name)) {
    throw pluginError("domain_not_allowed", "Plugin HTTP target is outside its HTTPS permissions", { host: name });
  }
  return url;
}

/**
 * A credential is domain-scoped when the manifest narrows it to an explicit subset of the
 * allow-list. Such a secret may only ever be injected by the host, never read by the worker.
 */
export function credentialIsDomainScoped(manifest, slot) {
  if (!slot) return false;
  const allowed = new Set(manifest?.allowedDomains || []);
  const domains = Array.isArray(slot.domains) ? slot.domains : [];
  return slot.domainScoped === true || (domains.length > 0 && domains.length < allowed.size);
}

function parseExpiryMs(value) {
  if (typeof value === "number" || (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim()))) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n < 1e11 ? n * 1000 : n;
  }
  if (typeof value === "string" && value.trim()) {
    const ts = Date.parse(value);
    if (Number.isFinite(ts) && ts > 0) return ts;
  }
  return 0;
}

/** Parse a WorkBuddy OAuth blob or desktop `.info` snapshot. Never returns unrelated fields. */
export function parseWorkBuddyCredential(raw) {
  if (typeof raw !== "string" || !raw) return null;
  let data;
  try { data = JSON.parse(raw); } catch { return null; }
  const auth = data?.auth && typeof data.auth === "object" ? data.auth : data;
  const account = data?.account && typeof data.account === "object" ? data.account : data;
  const accessToken = auth?.accessToken ?? auth?.access_token;
  if (typeof accessToken !== "string" || !accessToken) return null;
  const expiresAt = parseExpiryMs(auth?.expiresAt ?? auth?.expires_at);
  const uid = account?.uid ?? auth?.uid ?? "";
  return {
    accessToken,
    expiresAt,
    uid: uid === null || uid === undefined ? "" : String(uid),
    domain: typeof auth?.domain === "string" ? auth.domain : "",
    enterpriseId: account?.enterpriseId ?? auth?.enterpriseId,
  };
}

function abortable(promise, signal) {
  signal.throwIfAborted();
  let abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  return Promise.race([promise, stopped]).finally(() => signal.removeEventListener("abort", abort));
}

async function publicLookup(host, lookup, signal) {
  signal.throwIfAborted();
  const addresses = await abortable(lookup(host, { all: true, verbatim: true }), signal);
  if (!addresses.length || addresses.some(({ address, family }) => family !== isIP(address) || !isPublicPluginAddress(address))) {
    throw pluginError("dns_forbidden", "Plugin HTTP target resolved to a forbidden network", { host });
  }
  return addresses;
}

function requestPinned(url, { addresses, method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method, headers, signal, agent: false,
      lookup(hostname, options, callback) {
        if (hostname !== url.hostname) return callback(new Error("Unexpected HTTPS name"));
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
    }, (response) => {
      if (REDIRECTS.has(response.statusCode)) {
        response.destroy();
        resolve({ status: response.statusCode, location: response.headers.location });
        return;
      }
      let size = 0;
      const chunks = [];
      response.on("error", reject);
      response.on("aborted", () => reject(new Error("Plugin HTTP response was interrupted")));
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) response.destroy(new Error("Plugin response exceeded size limit"));
        else chunks.push(chunk);
      });
      response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

function requestOptions(options) {
  const method = String(options?.method || "GET").toUpperCase();
  if (!ACCEPT_METHODS.has(method)) throw new Error("Unsupported plugin HTTP method");
  const headers = Object.create(null);
  const provided = Object.entries(options?.headers || {});
  if (provided.length > 32) throw new Error("Too many plugin HTTP headers");
  for (const [name, value] of provided) {
    if (!/^[0-9A-Za-z-]+$/.test(name) || OMIT_HEADERS.test(name) || typeof value !== "string" || value.length > 8192 || /[\r\n]/.test(value)) {
      throw new Error("Invalid plugin HTTP header");
    }
    headers[name.toLowerCase()] = value;
  }
  const body = options?.body;
  if (body !== undefined && (method !== "POST" || typeof body !== "string" || Buffer.byteLength(body) > MAX_REQUEST)) {
    throw new Error("Invalid or oversized plugin HTTP request body");
  }
  return { method, headers, body };
}

export function createPluginHttp(manifest, credentials, { lookup = dnsLookup, request = requestPinned } = {}) {
  return async (value, options, outerSignal) => {
    const deadline = AbortSignal.timeout(10_000);
    if (!outerSignal || AbortSignal.any) {
      return run(value, options, outerSignal ? AbortSignal.any([outerSignal, deadline]) : deadline);
    }
    const controller = new AbortController();
    const abortOuter = () => controller.abort(outerSignal.reason);
    const abortDeadline = () => controller.abort(deadline.reason);
    outerSignal.addEventListener("abort", abortOuter, { once: true });
    deadline.addEventListener("abort", abortDeadline, { once: true });
    if (outerSignal.aborted) abortOuter();
    try { return await run(value, options, controller.signal); } finally {
      outerSignal.removeEventListener("abort", abortOuter);
      deadline.removeEventListener("abort", abortDeadline);
    }
  };

  /**
   * Resolve `credentialSlot` (one slot or an ordered list) into headers injected by the HOST.
   * The worker never sees the secret: it only learns whether the request was authenticated.
   */
  async function credentialHeaders(options, hostname, headers) {
    if (headers.authorization) throw new Error("Choose one authorization header source");
    const requested = Array.isArray(options.credentialSlot) ? options.credentialSlot : [options.credentialSlot];
    if (!requested.length || requested.length > 4) throw new Error("Invalid plugin credential slot");
    const entries = requested.map((slotId) => {
      if (typeof slotId !== "string") throw new Error("Undeclared plugin credential slot");
      const anchored = parseAnchoredSlot(slotId);
      const baseId = anchored ? anchored.baseSlot : slotId;
      const slot = manifest.credentials.find(({ id }) => id === baseId);
      if (!slot || (slotId.startsWith("acct:") && !anchored)) throw new Error("Undeclared plugin credential slot");
      const domains = Array.isArray(slot.domains) ? slot.domains : [];
      // Anchored slots inherit the exact domain allowlist and domainScoped policy of <declaredSlot>.
      if (!domains.includes(hostname)) {
        throw pluginError("domain_not_allowed", "Credential cannot be used with this domain", { slot: baseId, host: hostname });
      }
      // Host-held MiniMax broker slots have one fixed destination each, owned by the host.
      const brokerBinding = manifest.id === MINIMAX_BROKER_PLUGIN_ID ? MINIMAX_BROKER_BINDINGS[slot.id] : undefined;
      if (brokerBinding && !isMiniMaxBrokerDestination(slot.id, hostname)) {
        throw pluginError("domain_not_allowed", "Credential cannot be used with this domain", { slot: slot.id, host: hostname });
      }
      return { slot, slotName: anchored ? slotId : slot.id };
    });
    let expired;
    for (const { slot, slotName } of entries) {
      let raw;
      try { raw = await credentials.get(manifest.id, slotName); } catch { continue; }
      if (!raw) continue;
      if (options.credentialMode === WORKBUDDY_CREDENTIAL_MODE) {
        const token = parseWorkBuddyCredential(raw);
        if (!token) continue;
        if (token.expiresAt > 0 && token.expiresAt <= Date.now()) {
          expired ??= slotName;
          continue;
        }
        return { slot: slotName, headers: {
          authorization: `Bearer ${token.accessToken}`,
          ...(token.uid ? { "x-user-id": token.uid } : {}),
          "x-domain": token.domain || hostname,
          ...(token.enterpriseId ? { "x-enterprise-id": String(token.enterpriseId), "x-tenant-id": String(token.enterpriseId) } : {}),
        } };
      }
      if (typeof raw !== "string" || raw.length > 8192 || /[\r\n]/.test(raw)) {
        continue;
      }
      if (options.credentialMode === COOKIE_CREDENTIAL_MODE) {
        const cookie = raw.trim().replace(/^cookie\s*:\s*/i, "").trim();
        if (!cookie || /[\r\n\u0000-\u001f\u007f]/.test(cookie)) continue;
        return { slot: slotName, headers: { cookie } };
      }
      return { slot: slotName, headers: { authorization: `Bearer ${raw}` } };
    }
    throw pluginError(expired ? "credential_expired" : "credential_missing", undefined,
      { slot: expired ?? entries[0].slotName, host: hostname });
  }

  async function run(value, options, signal) {
    let url = pluginHttpsUrl(value, manifest.allowedDomains);
    const origin = url.origin;
    let { method, headers, body } = requestOptions(options);
    let slot;
    if (options?.credentialSlot !== undefined) {
      const injected = await credentialHeaders(options, url.hostname, headers);
      slot = injected.slot;
      Object.assign(headers, injected.headers);
    }
    for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
      const addresses = await publicLookup(url.hostname, lookup, signal);
      const result = await abortable(request(url, { addresses, method, headers, body, signal, redirect: "manual" }), signal);
      if (!REDIRECTS.has(result.status) || !result.location) {
        return { status: result.status, ok: result.status >= 200 && result.status < 300,
          body: result.body || "", host: url.hostname, slot };
      }
      let next;
      try { next = new URL(result.location, url); } catch {}
      if (options?.redirect === "error" || next?.origin !== origin) {
        throw pluginError("redirect_forbidden", "Cross-domain plugin redirects are forbidden", { host: url.hostname, slot });
      }
      url = pluginHttpsUrl(next.href, manifest.allowedDomains);
      if ((result.status === 303 && method !== "HEAD") || ([301, 302].includes(result.status) && method === "POST")) {
        method = "GET";
        body = undefined;
        delete headers["content-type"];
      }
    }
    throw pluginError("redirect_forbidden", "Too many plugin HTTP redirects", { host: url.hostname, slot });
  }
}
