import { cliAccountSlots } from "./cli-availability.js";

export function quotaAuthorities(state) {
  const result = new Map();
  for (const engineId of Object.keys(state?.engines || {})) {
    const slots = new Map();
    for (const profile of cliAccountSlots(state, engineId)) {
      if (!profile.enabled) continue;
      const fingerprint = profile.accountFingerprint ||
        (profile.id === "default" && state.cliAccounts?.[engineId]?.accountFingerprint) || "";
      slots.set(profile.id, JSON.stringify([profile.loggedIn, profile.noAuthRequired, fingerprint]));
    }
    result.set(engineId, slots);
  }
  return result;
}

export function quotaAuthorityChanged(previous, next, engineId, profileId) {
  return previous.get(engineId)?.get(profileId) !== next.get(engineId)?.get(profileId);
}

export function providerRoster(owners, engineId) {
  return JSON.stringify([...(owners.get(engineId) || [])].sort(([a], [b]) => a.localeCompare(b)));
}
