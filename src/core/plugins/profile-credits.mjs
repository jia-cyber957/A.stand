import { createMiniMaxCredentialBroker } from "./minimax-broker.mjs";
import { pluginQuotaProjection } from "../quotas/plugin-bridge.mjs";
import { quotaScope } from "../quotas/schema.mjs";

// Called only after the host has checked the package digest. Each worker has exactly
// one profile home. The plugin cannot supply a profile id or choose the target row.
export async function runProfileCredits(run, bundle, options, profiles) {
  const snapshots = [];
  let failure;
  for (const profile of profiles) {
    if (options.signal.aborted) break;
    const credentials = createMiniMaxCredentialBroker(options.credentials, { home: profile.home, trusted: true });
    const configured = await credentials.configured();
    if (![...configured].some(key => key.startsWith("minimax-credits/"))) continue;
    const result = await run(bundle, { ...options, credentials });
    if (result.status !== "ok") { failure = result; continue; }
    for (const row of pluginQuotaProjection(bundle.manifest, result)) {
      const slot = row.region === "en" ? "en_token" : "cn_token";
      const hashes = result.credentialHashes?.[slot];
      if (hashes?.length !== 1) continue;
      row.profileId = profile.id;
      row.accountLabel = profile.label;
      row.accountScope = creditsScope(profile.id, row.region, hashes[0]);
      snapshots.push(row);
    }
  }
  if (!snapshots.length && failure) return failure;
  return { status: "ok", projected: snapshots, value: { status: snapshots.length ? "ok" : "unauthenticated" } };
}

export function creditsScope(profileId, region, hash) {
  return quotaScope(JSON.stringify(["minimax-credits", profileId, region, hash]));
}
