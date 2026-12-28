import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Precise host credential broker for the bundled MiniMax credits plugin (#37).
//
// The plugin worker is domain-scoped and can never read a credential itself. For exactly
// two declared slots the host resolves the token from the logged-in host profile's own
// MiniMax Code record — `~/.minimax/auth/prod/<region>/mcode-public/auth.json` — and injects
// it per allowed domain through the existing HTTP toolbox. The file is only ever read:
// the desktop app owns login and refresh, so an expired record resolves to "not configured"
// here instead of being replayed or renewed behind the app's back.
export const MINIMAX_BROKER_PLUGIN_ID = "minimax-credits";
export const MINIMAX_BROKER_SLOTS = Object.freeze({ cn_token: "cn", en_token: "en" });
/** Fixed host-held slot -> region/destination binding. A manifest may declare these slots,
 * but it can never widen, move or rebind them: the destination is exact and host-owned. */
export const MINIMAX_BROKER_BINDINGS = Object.freeze({
  cn_token: Object.freeze({ region: "cn", domain: "agent.minimax.cn" }),
  en_token: Object.freeze({ region: "en", domain: "agent.minimax.io" }),
});
/** Digest of the vetted bundled package under `plugins/minimax-credits/` (storage digest over
 * sorted file names and bytes). Held by the host: an imported package that merely claims the
 * plugin id, a slot name or a domain does not match it and therefore gains no host credential.
 * Update this constant in the same host change that updates the bundled plugin bytes. */
export const MINIMAX_TRUSTED_PACKAGE_DIGEST = "1053b51912d73367bec02e139e496f961aee5f102f9d477cb52c132b31898271";
const TRUSTED_DOMAINS = Object.freeze(["agent.minimax.cn", "agent.minimax.io"]);

function sameStringSet(values, expected) {
  return Array.isArray(values) && values.length === expected.length &&
    [...values].sort().join("\u0000") === [...expected].sort().join("\u0000");
}

/** Exact host-side shape a MiniMax manifest must have before the broker may serve it at all. */
export function isTrustedMiniMaxManifest(manifest) {
  if (!manifest || manifest.id !== MINIMAX_BROKER_PLUGIN_ID || manifest.entry !== "index.mjs") return false;
  if (!sameStringSet(manifest.allowedDomains, TRUSTED_DOMAINS)) return false;
  const slots = manifest.credentials || [];
  if (slots.length !== Object.keys(MINIMAX_BROKER_BINDINGS).length) return false;
  for (const [slotId, binding] of Object.entries(MINIMAX_BROKER_BINDINGS)) {
    const slot = slots.find((candidate) => candidate?.id === slotId);
    if (!slot || !sameStringSet(slot.domains, [binding.domain]) || slot.domainScoped !== true ||
        slot.internal !== true || slot.localSign === true || slot.fileExtension) return false;
  }
  const binding = manifest.quotaBinding || {};
  return binding.engineId === "minimax" && binding.region === "default" &&
    binding.credentialSlot === "cn_token" && binding.channelId === undefined;
}

/** A registry entry is broker-trusted only when its exact manifest *and* its exact vetted
 * package bytes match the host-held expectation. Self-declaration earns nothing. */
export function isTrustedMiniMaxEntry(entry) {
  return isTrustedMiniMaxManifest(entry?.manifest) &&
    entry?.digest === MINIMAX_TRUSTED_PACKAGE_DIGEST;
}

/** Pure exact-match destination contract for broker slots: each slot has exactly one
 * host-fixed destination; unknown slots and every other hostname do not match. */
export function isMiniMaxBrokerDestination(slot, hostname) {
  const binding = MINIMAX_BROKER_BINDINGS[slot];
  return binding !== undefined && hostname === binding.domain;
}

const MAX_AUTH_BYTES = 512 * 1024;

export function miniMaxAuthPath(home, region) {
  return path.join(home, ".minimax", "auth", "prod", region, "mcode-public", "auth.json");
}

function expiryMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim()) {
    if (/^\d+(?:\.\d+)?$/.test(value.trim())) {
      const number = Number(value);
      if (number > 0) return number < 1e11 ? number * 1000 : number;
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

const EXPIRY_KEYS = Object.freeze(["expiresAtMs", "expiresAt", "expires_at"]);
const directAccessToken = (entry) => entry?.accessToken ?? entry?.access_token;

/**
 * Effective expiry for a token found at the end of an ancestor chain (root -> record ->
 * nested tokens object): the earliest expiry stated anywhere along the chain governs.
 * A present-but-unparsable expiry makes the candidate unverifiable, hence unusable.
 */
function chainExpired(chain, now) {
  let earliest = 0;
  for (const level of chain) {
    if (!level || typeof level !== "object") continue;
    for (const key of EXPIRY_KEYS) {
      const value = level[key];
      if (value === undefined || value === null || (typeof value === "string" && !value.trim())) continue;
      const parsed = expiryMs(value);
      if (!parsed) return true;
      if (!earliest || parsed < earliest) earliest = parsed;
    }
  }
  return earliest > 0 && earliest <= now;
}

/**
 * Extract the live access token from a parsed `mcode-public/auth.json` document.
 * Returns null when there is no usable (unexpired) token: a dead session must surface as
 * signed-out, never as a replayable credential. A token nested under `tokens` inherits the
 * expiry of every ancestor level, so an expired parent can never be bypassed by reading
 * the child object alone.
 */
export function miniMaxTokenFromAuth(auth, now = Date.now()) {
  if (!auth || typeof auth !== "object") return null;
  const candidates = [{ source: auth, chain: [auth] }];
  if (auth.tokens && typeof auth.tokens === "object") candidates.push({ source: auth.tokens, chain: [auth, auth.tokens] });
  const records = Object.values(auth.records ?? {}).filter((entry) => entry && typeof entry === "object");
  for (const record of records) {
    // A record is a peer credential entry, not a child of the root object; only its own
    // nested `tokens` inherit its expiry.
    candidates.push({ source: record, chain: [record] });
    if (record.tokens && typeof record.tokens === "object") {
      candidates.push({ source: record.tokens, chain: [record, record.tokens] });
    }
  }
  for (const { source, chain } of candidates) {
    const token = directAccessToken(source);
    if (typeof token !== "string" || !token.trim()) continue;
    if (chainExpired(chain, now)) continue;
    return token.trim();
  }
  return null;
}

async function readBrokerToken(home, region, now = Date.now()) {
  let raw;
  try {
    const handle = await fs.open(miniMaxAuthPath(home, region), "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_AUTH_BYTES) return null;
      raw = await handle.readFile({ encoding: "utf8" });
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
  try {
    return miniMaxTokenFromAuth(JSON.parse(raw), now);
  } catch {
    return null;
  }
}

/**
 * Wrap the plugin credential vault so the two MiniMax slots resolve from the host profile
 * files above. Every other plugin/slot delegates to the vault unchanged. Broker slots are
 * host-managed: a worker attempt to set or delete one fails instead of planting a value the
 * host would then hash as binding evidence. Construction defaults to deny: only an explicit
 * host-side `trusted: true` enables resolution. The registry derives that decision from
 * `isTrustedMiniMaxEntry` (host-held manifest shape + pinned package-byte digest), so package
 * self-declaration can never enable the broker.
 */
export function createMiniMaxCredentialBroker(vault, { home = os.homedir(), now = Date.now, trusted = false } = {}) {
  const brokered = (id, slot) => id === MINIMAX_BROKER_PLUGIN_ID && Object.hasOwn(MINIMAX_BROKER_SLOTS, slot);
  return {
    async get(id, slot) {
      if (!brokered(id, slot)) return vault.get(id, slot);
      // Untrusted package bytes/claims fail closed: no host token, ever.
      if (!trusted) return null;
      return readBrokerToken(home, MINIMAX_BROKER_SLOTS[slot], now());
    },
    async configured() {
      let configured = new Set();
      try { configured = await vault.configured(); } catch {}
      for (const slot of Object.keys(MINIMAX_BROKER_SLOTS)) configured.delete(`${MINIMAX_BROKER_PLUGIN_ID}/${slot}`);
      if (trusted) {
        for (const [slot, region] of Object.entries(MINIMAX_BROKER_SLOTS)) {
          if (await readBrokerToken(home, region, now())) {
            configured.add(`${MINIMAX_BROKER_PLUGIN_ID}/${slot}`);
          }
        }
      }
      return configured;
    },
    async set(id, slot, value) {
      if (brokered(id, slot)) throw new Error("Host-managed MiniMax credential slot");
      return vault.set(id, slot, value);
    },
    async delete(id, slot) {
      if (brokered(id, slot)) {
        if (slot) throw new Error("Host-managed MiniMax credential slot");
        for (const brokerSlot of Object.keys(MINIMAX_BROKER_SLOTS)) await vault.delete(id, brokerSlot).catch(() => {});
        return;
      }
      return vault.delete(id, slot);
    },
  };
}
