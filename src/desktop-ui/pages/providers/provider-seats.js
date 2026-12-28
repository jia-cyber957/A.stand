// A provider keeps one seat until its real membership or bound account roster changes.
export function createProviderSeats() {
  const seats = new Map();
  return (rows, quotaReady) => {
    const visible = new Set(rows.map((row) => row.id));
    for (const id of seats.keys()) if (!visible.has(id)) seats.delete(id);

    const groups = { queue: [], signed: [], signedWithQuota: [], signedWithoutQuota: [], signedOut: [] };
    for (const row of rows) {
      if (!row.usable || row.queued) {
        seats.delete(row.id);
        groups[row.usable ? "queue" : "signedOut"].push(row.id);
        continue;
      }
      groups.signed.push(row.id);
      let seat = seats.get(row.id);
      if (seat?.roster !== row.roster) {
        seat = { roster: row.roster, quota: row.quota, models: row.models };
        // A render before the first quota response is only provisional.
        if (quotaReady) seats.set(row.id, seat);
        else seats.delete(row.id);
      }
      groups[seat.quota ? "signedWithQuota" : "signedWithoutQuota"].push({ id: row.id, models: seat.models });
    }
    for (const name of ["signedWithQuota", "signedWithoutQuota"]) {
      const items = groups[name];
      groups[name] = [...items.filter((item) => item.models), ...items.filter((item) => !item.models)].map((item) => item.id);
    }
    return groups;
  };
}
