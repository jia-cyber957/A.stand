/** Installation, remembered model IDs, and quota do not prove a usable account. */
export function cliAccountSlots(snapshot, id) {
  const engine = snapshot?.engines?.[id];
  const account = snapshot?.cliAccounts?.[id];
  const configured = snapshot?.cliAccountProfiles?.[id];
  const unbound = snapshot?.cliDefaultAccountUnbound?.[id] === true;
  const slots = Array.isArray(configured) ? configured : [{ id: "default" }];
  if (!engine || engine.installed === false) return [];
  return slots.flatMap((slot) => {
    if (!slot?.id || slot.defaultAccountUnbound === true || (slot.id === "default" && unbound)) return [];
    const enabled = slot.enabled !== false;
    const primary = slot.id === "default";
    const observed = primary ? { ...engine, ...account, ...slot } : slot;
    return [{ ...slot, enabled, loggedIn: enabled && observed.loggedIn === true,
      noAuthRequired: enabled && observed.noAuthRequired === true }];
  });
}

export function usableCliSlots(snapshot, id) {
  return cliAccountSlots(snapshot, id).filter((row) => row.loggedIn || row.noAuthRequired);
}

export function hasUsableCliAccount(snapshot, id, profileId) {
  return usableCliSlots(snapshot, id).some((row) => !profileId || profileId === row.id);
}
