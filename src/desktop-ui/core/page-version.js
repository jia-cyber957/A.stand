const FIELDS = {
  roles: ['settings', 'engines', 'cliSubModels', 'cliAccounts', 'cliAccountProfiles', 'cliDefaultAccountUnbound', 'cliModelWhitelist', 'cooldowns', 'accountCooldowns', 'accountRotations'],
  activity: ['settings', 'activeJobs', 'interruptedJobs', 'clients'],
  clients: ['settings', 'clients', 'clientPresets'],
  providers: ['settings', 'channels', 'engines', 'cliAccounts', 'cliAccountProfiles', 'cliDefaultAccountUnbound', 'cliInstalls', 'cliLogins', 'dshChannels', 'cliModelProbing'],
  observability: ['settings', 'activeJobs', 'clients', 'daemon', 'accountCooldowns'],
  settings: ['settings', 'dataDir', 'daemon', 'version', 'perf'],
  extensions: ['settings', 'extensions'],
  plugins: ['settings'],
};
const CATALOG_FIELDS = ['codexModels', 'dshModels', 'cliSubModels', 'cliEnginesMeta', 'cliEnginePresets', 'customCliEngines'];

/** Bounded snapshot fields only; panel bodies and activity streams carry their own revision. */
export function pageVersion(page, state, localRevision) {
  const fields = [...(FIELDS[page] || ['settings'])];
  if (['roles', 'providers', 'observability', 'activity', 'settings'].includes(page)) fields.push(...CATALOG_FIELDS);
  return JSON.stringify([page, localRevision, fields.map(key => state?.[key])]);
}
