// Portions adapted from magpie-community/plugins under MIT. See LICENSE.
const HOSTS = { global: ["openapi.qoder.com", "openapi.qoder.sh"], cn: ["openapi.qoder.com.cn"] };
const ANCHORED_RE = /^acct:([a-z0-9_-]{1,40}):([a-f0-9]{12,64})$/;

export function parseQoderUsage(body, region = "global") {
  if (body?.displayMode !== "qoder" || !body.qoderUsage || typeof body.qoderUsage !== "object") {
    return { region, status: "unknown", ...(body?.displayMode === "enterprise" ? { plan: "Enterprise" } : {}) };
  }
  const data = body.qoderUsage;
  const plan = data.userType ?? data.user_type;
  const expiry = data.expiresAt ?? data.expires_at;
  const pools = [
    [data.userQuota ?? data.user_quota, "Personal credits", expiry],
    [data.addOnQuota ?? data.add_on_quota, "Add-on credits"],
    [data.orgResourcePackage ?? data.org_resource_package, "Team credits"],
  ];
  const windows = pools.flatMap(([pool, label, reset]) => {
    if (!pool || typeof pool !== "object") return [];
    const limit = pool.total ?? pool.cap;
    const used = pool.used ?? (Number.isFinite(pool.remaining) ? limit - pool.remaining : undefined);
    if (!Number.isFinite(limit) || limit < 0 || !Number.isFinite(used) || used < 0) return [];
    const resetsAt = pool.expiresAt ?? pool.expires_at ?? reset;
    return [{ label, unit: pool.unit || "credits", used, limit, resetsAt,
      ...(limit === 0 ? { remainingPercent: 0 } : {}) }];
  });
  return { region, plan: plan === "personal_standard" ? "Free" : plan, windows };
}

async function regionSlots(host, region, listed) {
  const base = `${region}_token`;
  const anchored = listed.filter((slot) => {
    const match = typeof slot === "string" ? ANCHORED_RE.exec(slot) : null;
    return Boolean(match && match[1] === base);
  }).sort();
  let legacy = listed.includes(base);
  if (!legacy && typeof host.credentials.has === "function") {
    legacy = Boolean(await host.credentials.has(base));
  }
  // Legacy slot first (backward-compatible single-account layout), then each anchored account.
  return [...(legacy ? [base] : []), ...anchored];
}

async function readSlot(host, region, slot) {
  const match = ANCHORED_RE.exec(slot);
  const anchorHash = match ? match[2] : "";
  const meta = { slot, ...(anchorHash ? { accountKey: anchorHash, accountLabel: "账号·" + anchorHash.slice(0, 6) } : {}) };
  let last = { status: "error", region, ...meta };
  for (const targetHost of HOSTS[region]) {
    const result = await host.http.fetch(`https://${targetHost}/sash/api/v2/me/usage`, {
      headers: { Accept: "application/json", "Cosy-ClientType": "10", "User-Agent": "Qoder" }, credentialSlot: slot,
    });
    const usedSlot = result.slot || slot;
    if (result.ok) return { ...parseQoderUsage(await result.json(), region), ...meta, slot: usedSlot };
    last = { ...meta, slot: usedSlot, status: [401, 403].includes(result.status) ? "unauthenticated" : "error", region };
  }
  return last;
}

export async function quota(host) {
  let listed = [];
  if (typeof host.credentials.list === "function") {
    listed = await host.credentials.list().catch(() => []);
  }
  listed = Array.isArray(listed) ? listed : [];
  const snapshots = [];
  for (const region of Object.keys(HOSTS)) {
    for (const slot of await regionSlots(host, region, listed)) {
      try {
        snapshots.push({ ...await readSlot(host, region, slot),
          engineId: region === "cn" ? "qoder-cn" : "qoder" });
      } catch (error) {
        const { pluginCode: code, slot: errorSlot, host: targetHost, httpStatus } = error || {};
        snapshots.push({ region, slot, ...(ANCHORED_RE.test(slot) ? { accountKey: slot.split(":").pop() } : {}),
          status: ["credential_missing", "credential_expired"].includes(code) ? "unauthenticated" : "error",
          engineId: region === "cn" ? "qoder-cn" : "qoder",
          lastError: { code, slot: errorSlot || slot, host: targetHost, httpStatus } });
      }
    }
  }
  return snapshots.length ? { snapshots } : { snapshots: [], status: "unauthenticated" };
}
