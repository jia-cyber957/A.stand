import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWin, resolveGenericBinary } from "./binary.mjs";

export function isNodeVersionAtLeast(verStr, minMajor = 24, minMinor = 9) {
  const m = String(verStr || "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)/);
  if (!m) return false;
  const maj = Number(m[1]);
  const min = Number(m[2]);
  return maj > minMajor || (maj === minMajor && min >= minMinor);
}

export function resolveDshBinary(dataDir = "") {
  const dshBin = resolveGenericBinary("dsh");
  const binJsCandidates = [];
  if (dshBin?.command) {
    const dir = path.dirname(dshBin.command);
    binJsCandidates.push(
      path.join(dir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
      path.resolve(dir, "..", "lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js")
    );
  }
  if (isWin) {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    binJsCandidates.push(path.join(appData, "npm", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"));
  }
  const binJs = binJsCandidates.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  }) || "";

  if (!dshBin && !binJs) return null;

  if (isNodeVersionAtLeast(process.versions?.node, 24, 9)) {
    if (binJs) {
      return { command: process.execPath, prefixArgs: [binJs], useShell: false, binJs, nodeTooOld: false };
    }
    return { command: dshBin.command, prefixArgs: [], useShell: dshBin.useShell, binJs, nodeTooOld: false };
  }

  // System Node < 24.9: check user-specified AGENT_RELAY_DSH_NODE or opt-in portable Node 24 runtime
  const nodeRel = isWin ? path.join("runtime", "node24", "node.exe") : path.join("runtime", "node24", "bin", "node");
  const nodeCandidates = [
    process.env.AGENT_RELAY_DSH_NODE || "",
    dataDir ? path.join(dataDir, nodeRel) : "",
    path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "agent-relay", nodeRel),
  ].filter(Boolean);

  if (binJs) {
    for (const nodeExe of nodeCandidates) {
      try {
        if (fs.existsSync(nodeExe)) {
          return {
            command: nodeExe,
            prefixArgs: [binJs],
            useShell: false,
            binJs,
            nodeTooOld: false,
            runtimeNote: nodeExe === process.env.AGENT_RELAY_DSH_NODE ? "env-node24" : "bundled-node24",
          };
        }
      } catch {}
    }
  }

  return {
    command: dshBin ? dshBin.command : process.execPath,
    prefixArgs: dshBin ? [] : [binJs],
    useShell: dshBin ? dshBin.useShell : false,
    binJs,
    nodeTooOld: true,
    currentNode: process.version,
    requiredNode: ">=24.9.0",
  };
}
