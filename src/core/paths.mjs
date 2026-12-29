import path from "node:path";
import { isWin } from "./paths/binary.mjs";

export { resolveCliPresetBinary, resolveCodexBinary, resolveGenericBinary } from "./paths/binary.mjs";
export { parseNpmCmdShim, unwrapNpmCmdShim } from "./downstream/execution.mjs";
export { resolveDshBinary } from "./paths/dsh.mjs";
export { detectEngines, readCodexConfigSummary } from "./paths/detect.mjs";
export { readDshConfigModels } from "./paths/dsh-config.mjs";

export function normalizeWorkspaceKey(cwd) {
  const resolved = path.resolve(cwd || process.cwd());
  return isWin ? resolved.toLowerCase() : resolved;
}
