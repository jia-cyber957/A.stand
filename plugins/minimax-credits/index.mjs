// Portions adapted from dsh-connect-minimaxcode (src/credits.ts, MIT). See LICENSE.
// Reads only the desktop app's own credit endpoints; never logs in, refreshes or writes back.
const REGIONS = [
  { key: "cn", slot: "cn_token", host: "agent.minimax.cn", snapshotRegion: "default" },
  { key: "en", slot: "en_token", host: "agent.minimax.io", snapshotRegion: "en" },
];
const MEMBERSHIP_PATH = "/matrix/api/v1/commerce/get_membership_info";
const CREDIT_DETAILS_PATH = "/minimax-cloud/api/v1/credit/details?page_number=1&page_size=100";

function toAmount(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/**
 * The desktop app's membership document carries `op_credit_summary.total_remaining_amount`
 * (string decimal). The flat `opcredit_balance` / `total_remains_credit` fields are a legacy
 * view that reads zero on accounts migrated to the credit pool, so they are only used when
 * the summary is absent altogether. A present summary without a readable total is unknown,
 * never a guessed zero.
 */
export function parseCreditSummary(document) {
  if (!document || typeof document !== "object") return null;
  const summary = document.op_credit_summary;
  if (summary && typeof summary === "object") {
    const total = toAmount(summary.total_remaining_amount);
    if (total === null) return null;
    const purchased = toAmount(summary.purchased_remaining_amount) ?? 0;
    return { total, purchased, free: toAmount(summary.free_remaining_amount) ?? total - purchased };
  }
  const flat = toAmount(document.opcredit_balance) ?? toAmount(document.total_remains_credit);
  return flat === null ? null : { total: flat, purchased: 0, free: flat };
}

/**
 * Per-grant credit lots (`details[]`): only lots still holding a positive remainder and not
 * yet expired contribute an expiry batch. Expired lots keep a residual (even negative)
 * remainder upstream but no longer count against the balance, which stays authoritative.
 */
export function parseCreditLots(document, now = Date.now()) {
  const details = document?.details;
  if (!Array.isArray(details)) return [];
  const batches = [];
  for (const entry of details) {
    if (!entry || typeof entry !== "object") continue;
    const expiresAt = toAmount(entry.expire_at_ms);
    const amount = toAmount(entry.remaining_amount);
    if (expiresAt === null || amount === null || amount <= 0 || expiresAt <= now) continue;
    batches.push({ amount, unit: "credits", expiresAt });
  }
  batches.sort((a, b) => a.expiresAt - b.expiresAt || b.amount - a.amount);
  return batches.slice(0, 16);
}

async function readCredits(host, region) {
  // The host injects the logged-in profile's token for this exact region; the worker only
  // learns whether that slot is configured and never sees the credential itself.
  if (!await host.credentials.has(region.slot)) return null;
  const membership = await host.http.fetch(`https://${region.host}${MEMBERSHIP_PATH}`, {
    method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: "{}", credentialSlot: region.slot,
  });
  if ([401, 403].includes(membership.status)) return { region: region.snapshotRegion, engineId: "minimax", status: "unauthenticated" };
  if (!membership.ok) return { region: region.snapshotRegion, engineId: "minimax", status: "error" };
  const summary = parseCreditSummary(await membership.json());
  if (!summary) return { region: region.snapshotRegion, engineId: "minimax", status: "unknown" };
  // The balance is authoritative on its own: a failed or unreadable ledger read only drops
  // the expiry batches, never the balance reading.
  let batches = [];
  try {
    const ledger = await host.http.fetch(`https://${region.host}${CREDIT_DETAILS_PATH}`, {
      headers: { Accept: "application/json" }, credentialSlot: region.slot,
    });
    if (ledger.ok) batches = parseCreditLots(await ledger.json());
  } catch { batches = []; }
  return {
    region: region.snapshotRegion, engineId: "minimax", status: "ok",
    // A bare remaining amount with no proven total: value_only by the shared schema, never a ring.
    windows: [{ label: "Credits", remaining: summary.total, unit: "credits" }],
    ...(batches.length ? { expiresAt: batches[0].expiresAt, expiryBatches: batches } : {}),
  };
}

export async function quota(host) {
  const outcomes = await Promise.all(REGIONS.map(async (region) => {
    try { return await readCredits(host, region); } catch (error) {
      const { pluginCode: code, slot, host: targetHost, httpStatus } = error || {};
      const unauthenticated = ["credential_missing", "credential_expired"].includes(code);
      return { region: region.snapshotRegion, engineId: "minimax",
        status: unauthenticated ? "unauthenticated" : "error",
        lastError: { code, slot, host: targetHost, httpStatus } };
    }
  }));
  const snapshots = outcomes.filter(Boolean);
  return snapshots.length ? { snapshots } : {
    snapshots: [], status: "unauthenticated", lastError: { code: "credential_missing" },
  };
}
