/** HTTP validators belong to one authenticated document lifetime. */
export function createStateHttpCache() {
  let entry = null;
  return {
    clear() { entry = null; },
    validator(token) { return entry?.token === token ? entry.etag : ''; },
    remember(token, etag, data) { entry = etag ? { token, etag, data: structuredClone(data) } : null; },
    reuse(token) {
      if (!entry || entry.token !== token) throw new Error('304 without authenticated state cache');
      return { ...structuredClone(entry.data), _snapshotETag: entry.etag };
    },
  };
}

export function versionsApplied(applied, versions) {
  return Boolean(applied && Object.keys(versions).length && Object.entries(versions)
    .every(([domain, version]) => typeof applied[domain] === 'number' && Number.isFinite(version) && version <= applied[domain]));
}
