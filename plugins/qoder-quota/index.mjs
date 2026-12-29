// Portions adapted from magpie-community/plugins under MIT. See LICENSE.
const HOSTS = { global: ["openapi.qoder.com", "openapi.qoder.sh"], cn: ["openapi.qoder.com.cn"] };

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

async function readUsage(host, region) {
  const slot = `${region}_token`;
  // The host injects the bearer token; the worker only learns whether the slot is configured.
  if (!await host.credentials.has(slot)) return null;
  let last = { status: "error", region };
  for (const targetHost of HOSTS[region]) {
    const result = await host.http.fetch(`https://${targetHost}/sash/api/v2/me/usage`, {
      headers: { Accept: "application/json", "Cosy-ClientType": "10", "User-Agent": "Qoder" }, credentialSlot: slot,
    });
    if (result.ok) return parseQoderUsage(await result.json(), region);
    last = [401, 403].includes(result.status) ? { status: "unauthenticated", region } : { status: "error", region };
  }
  return last;
}

export async function quota(host) {
  const outcomes = await Promise.all(Object.keys(HOSTS).map(async (region) => {
    try { return await readUsage(host, region); } catch (error) {
      const { pluginCode: code, slot, host: targetHost, httpStatus } = error || {};
      return { region, status: code === "credential_missing" ? "unauthenticated" : "error",
        lastError: { code, slot, host: targetHost, httpStatus } };
    }
  }));
  const snapshots = outcomes.filter(Boolean).map((snapshot) => ({ ...snapshot,
    engineId: snapshot.region === "cn" ? "qoder-cn" : "qoder" }));
  return snapshots.length ? { snapshots } : { status: "unauthenticated" };
}
