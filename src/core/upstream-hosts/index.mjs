/**
 * Public surface of the controlled upstream-host adapter.
 *
 * Import order is strictly one-way: `index -> manager -> { catalog, markers, backup }`. No file
 * in this folder imports the daemon, the HTTP layer or any other core module that could call back
 * into it, so the adapter can never form a cycle with the gateway.
 */

export {
  configureUpstreamHost,
  detectUpstreamHosts,
  removeUpstreamHost,
  HOST_NOT_INSTALLED,
  HOST_UNKNOWN,
  RULE_MARKER_CONFLICT,
} from "./manager.mjs";

export {
  A_STAND_KEY,
  buildMcpEntry,
  findHostDescriptor,
  FOREIGN_ASTAND_ENTRY,
  hostTargets,
  inspectMcpEntry,
  listHostDescriptors,
  MCP_JSON_INVALID,
} from "./catalog.mjs";

export {
  applyMarkerBlock,
  inspectCodexTomlMcp,
  inspectMarkerBlock,
  readFileText,
  removeCodexTomlMcp,
  removeMarkerBlock,
  removeMcpJsonEntry,
  renderCodexTomlSection,
  renderMarkerBlock,
  renderMcpJsonEntry,
  upsertCodexTomlMcp,
  validateMcpJsonRemoved,
  validateMcpJsonText,
  CURSOR_MDC_FRONTMATTER,
  MARKER_END,
  MARKER_START,
  TOML_CONFLICT,
  TOML_INVALID,
} from "./markers.mjs";

export {
  atomicWriteFileValidated,
  backupRoot,
  createBackup,
  listBackups,
  pruneBackups,
} from "./backup.mjs";
