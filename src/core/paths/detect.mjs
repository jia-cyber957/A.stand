import { getCliManifest } from "../cli-catalog/manifest.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLI_ENGINES_META } from "../constants.mjs";
import { listAllExtensibleCliDefs } from "../cli-registry.mjs";
import { getCachedCliAccountInfo } from "../cli-profiles/account-cache.mjs";
import { hasAccountProbe } from "../cli-profiles/probes.mjs";
import { probeCodeArtsAccount } from "../cli-profiles/probes/codearts.mjs";
import { probeCodebuddyAccount } from "../cli-profiles/probes/codebuddy.mjs";
import { parseCodexAuthIdentity } from "../cli-profiles/probes/codex.mjs";
import { probeGeminiOrQwen } from "../cli-profiles/probes/gemini-qwen.mjs";
import { probeJunieAccount } from "../cli-profiles/probes/junie.mjs";
import { readMiniMaxStaticAuth } from "../cli-profiles/probes/minimax.mjs";
import { probeOfficialAccount } from "../cli-profiles/probes/official-state.mjs";
import { probeOpencodeConfig } from "../cli-profiles/probes/opencode.mjs";
import { hasQoderLocalAuth } from "../cli-profiles/probes/qoder.mjs";
import { resolveCliPresetBinary, resolveCodexBinary, resolveGenericBinary } from "./binary.mjs";
import { resolveDshBinary } from "./dsh.mjs";
import { clearVersionCache, getCachedVersion, probeVersion, queueAsyncVersionProbes } from "./version.mjs";

/** Resolve the same executable for dispatch discovery and offline checks. No CLI is started. */
export function resolveAdapterBinary(def, dataDir = "") {
  if (def.id === "codex") return resolveCodexBinary();
  if (def.id === "deepseek-harness") return resolveDshBinary(dataDir);
  if (def.id === "claude-code") return resolveGenericBinary(def.command);
  return resolveCliPresetBinary(def);
}

let detectionCache = { ts: 0, data: null };
const DETECTION_TTL_MS = 60_000;
let extensibleDetectionCache = { key: "", ts: 0, data: {} };

export function readCodexConfigSummary() {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const configPath = path.join(codexHome, "config.toml");
  const authPath = path.join(codexHome, "auth.json");
  const summary = {
    codexHome,
    hasAuth: parseCodexAuthIdentity(authPath).hasAuth,
    defaultModel: "",
  };
  try {
    if (fs.existsSync(configPath)) {
      const text = fs.readFileSync(configPath, "utf8");
      const m = text.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
      if (m) summary.defaultModel = m[1];
    }
  } catch {}
  return summary;
}

function hasClaudeAuth() {
  if (process.env.ANTHROPIC_API_KEY) return true;
  const home = os.homedir();
  const candidates = [
    path.join(home, ".claude", ".credentials.json"),
    path.join(home, ".claude", "credentials.json"),
    path.join(home, ".claude.json"),
  ];
  return candidates.some((p) => {
    try {
      return fs.existsSync(p) && fs.statSync(p).size > 20;
    } catch {
      return false;
    }
  });
}

function localAccountEvidence(def, dataDir, agyQuotaAvailable) {
  const { id } = def;
  const local = probeOfficialAccount(id, { agyQuotaAvailable });
  if (local) return local;
  if (!hasAccountProbe(id)) return {};
  if (id === "opencode") return probeOpencodeConfig();
  if (id === "gemini" || id === "qwen") return probeGeminiOrQwen(id);
  if (id === "codearts") return probeCodeArtsAccount("", def);
  if (id === "codebuddy") return probeCodebuddyAccount();
  if (id === "qoder" || id === "qoder-cn") {
    return getCachedCliAccountInfo(id, "") || (hasQoderLocalAuth(id) ? { loggedIn: true, loginMethod: id } : {});
  }
  const evidence = id === "junie" ? probeJunieAccount() : id === "minimax" ? readMiniMaxStaticAuth() : {};
  if (evidence.loggedIn) return evidence;
  return getCachedCliAccountInfo(id, "", id === "doubao" ? { dataDir } : {}) || evidence;
}

function detectExtensibleCliEngines(defs, force, { dataDir, nonBlocking = false, asyncQueue = null, engineId = "", agyQuotaAvailable = false } = {}) {
  const filtered = engineId ? defs.filter((d) => d.id === engineId) : defs;
  const key = JSON.stringify([agyQuotaAvailable, filtered.map((d) => [d.id, d.command, d.args, d.windowsPaths])]);
  const now = Date.now();
  if (!engineId && !force && extensibleDetectionCache.key === key && now - extensibleDetectionCache.ts < DETECTION_TTL_MS) {
    return extensibleDetectionCache.data;
  }
  const data = {};
  for (const def of filtered) {
    const bin = resolveAdapterBinary(def, dataDir);
    let version = "";
    if (bin) {
      if (nonBlocking) {
        const cached = getCachedVersion(bin);
        if (cached !== null) version = cached;
      } else {
        version = probeVersion(bin);
      }
    }
    const installed = nonBlocking ? Boolean(bin) : Boolean(bin && version);
    // `noAuthRequired` marks a CLI that is usable without any account (OpenCode free tier):
    // it is ready even though no login session exists.
    const { loggedIn = false, localConfigOnly = false, noAuthRequired = false } = installed ? localAccountEvidence(def, dataDir, agyQuotaAvailable) : {};
    const entry = {
      ...def,
      installed,
      loggedIn,
      localConfigOnly,
      noAuthRequired,
      status: !bin ? "missing" : loggedIn || noAuthRequired ? "ready" : localConfigOnly ? "local_config" : "unauthenticated",
      version,
      binaryPath: bin?.command || "",
      installCmd: def.installCmd || "",
      loginCmd: def.loginCmd || "",
      extensible: true,
      custom: Boolean(def.custom),
    };
    data[def.id] = entry;
    if (nonBlocking && bin && !version && asyncQueue) {
      asyncQueue.push({ bin, target: entry });
    }
  }
  if (!engineId) extensibleDetectionCache = { key, ts: now, data };
  return data;
}

export function detectEngines(force = false, dataDir = "", customCliEngines = [], options = {}) {
  // Read surfaces must opt into active discovery. Even nonBlocking used to queue --version.
  const cacheOnly = options.cacheOnly ?? !force;
  const nonBlocking = cacheOnly || Boolean(options?.nonBlocking);
  const engineId = typeof options?.engineId === "string" ? options.engineId.trim() : "";
  const asyncQueue = nonBlocking ? [] : null;
  if (force && !engineId && !cacheOnly) clearVersionCache();
  const now = Date.now();
  let base = {};
  if (!engineId || getCliManifest(engineId)?.builtin) {
    if (!engineId && !force && detectionCache.data && now - detectionCache.ts < DETECTION_TTL_MS) {
      base = detectionCache.data;
    } else {
      const binary = id => !engineId || engineId === id ? resolveAdapterBinary(getCliManifest(id), dataDir) : null;
      const codexBin = binary("codex");
      const codexMeta = !engineId || engineId === "codex" ? readCodexConfigSummary() : { hasAuth: false, defaultModel: "" };
      const claudeBin = binary("claude-code");
      const dshBin = binary("deepseek-harness");
      const readVer = (bin) => {
        if (!bin) return "";
        if (!nonBlocking) return probeVersion(bin);
        return getCachedVersion(bin) ?? "";
      };
      const dshVersion = dshBin && !dshBin.nodeTooOld ? readVer(dshBin) : "";
      const dshReady = nonBlocking
        ? Boolean(dshBin && !dshBin.nodeTooOld)
        : Boolean(dshBin && !dshBin.nodeTooOld && dshVersion);

      base = {
        ...(!engineId || engineId === "codex" ? {
          codex: {
            ...CLI_ENGINES_META.codex,
            installed: Boolean(codexBin),
            loggedIn: Boolean(codexBin && (codexMeta.hasAuth || process.env.OPENAI_API_KEY)),
            status: !codexBin ? "missing" : codexMeta.hasAuth || process.env.OPENAI_API_KEY ? "ready" : "unauthenticated",
            version: readVer(codexBin),
            detectedModel: codexMeta.defaultModel || "gpt-6.2-sol",
            binaryPath: codexBin?.command || "",
            extensible: false,
            custom: false,
          },
        } : {}),
        ...(!engineId || engineId === "claude-code" ? {
          "claude-code": {
            ...CLI_ENGINES_META["claude-code"],
            installed: Boolean(claudeBin),
            loggedIn: Boolean(claudeBin && hasClaudeAuth()),
            status: !claudeBin ? "missing" : hasClaudeAuth() ? "ready" : "unauthenticated",
            version: readVer(claudeBin),
            detectedModel: "",
            binaryPath: claudeBin?.command || "",
            extensible: false,
            custom: false,
          },
        } : {}),
        ...(!engineId || engineId === "deepseek-harness" ? {
          "deepseek-harness": {
            ...CLI_ENGINES_META["deepseek-harness"],
            installed: Boolean(dshBin),
            loggedIn: dshReady,
            status: !dshBin ? "missing" : dshBin.nodeTooOld ? "node_too_old" : dshReady ? "ready" : "unauthenticated",
            version: dshVersion,
            currentNode: dshBin?.nodeTooOld ? process.version : "",
            requiredNode: dshBin?.nodeTooOld ? ">=24.9.0" : "",
            detectedModel: "",
            binaryPath: dshBin?.binJs || dshBin?.command || "",
            extensible: false,
            custom: false,
          },
        } : {}),
      };
      if (nonBlocking && asyncQueue) {
        if (codexBin && base.codex && !base.codex.version) asyncQueue.push({ bin: codexBin, target: base.codex });
        if (claudeBin && base["claude-code"] && !base["claude-code"].version) asyncQueue.push({ bin: claudeBin, target: base["claude-code"] });
        if (dshBin && base["deepseek-harness"] && !dshBin.nodeTooOld && !base["deepseek-harness"].version) {
          asyncQueue.push({ bin: dshBin, target: base["deepseek-harness"] });
        }
      }

      if (!engineId) detectionCache = { ts: now, data: base };
    }
  }

  const extensible = !engineId || !getCliManifest(engineId)?.builtin
    ? detectExtensibleCliEngines(listAllExtensibleCliDefs(customCliEngines), force, {
        dataDir,
        nonBlocking,
        asyncQueue,
        engineId,
        agyQuotaAvailable: options.agyQuotaAvailable,
      })
    : {};
  if (!cacheOnly && nonBlocking && asyncQueue?.length) {
    queueAsyncVersionProbes(asyncQueue, options?.onVersionsReady);
  }
  return { ...base, ...extensible };
}
