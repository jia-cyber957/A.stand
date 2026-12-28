import fs from "node:fs";
import { createFileReadCache } from "../file-read-cache.mjs";
const readCachedText = createFileReadCache();
import os from "node:os";
import path from "node:path";

function unquoteValue(s) {
  const t = String(s || "").trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t.replace(/\s+#.*$/, "").trim();
}

/** Best-effort read-only credentials lookup across the YAML/JSON credential file variants. */
function readDshCredentialMap(dshHome) {
  const credMap = {};
  for (const fname of [".credentials.yaml", ".credentials.yml", "credentials.yaml", "credentials.json"]) {
    const fp = path.join(dshHome, fname);
    try {
      if (!fs.existsSync(fp)) continue;
      const raw = readCachedText(fp);
      if (fname.endsWith(".json")) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === "string") credMap[k] = v;
            else if (v && typeof v === "object") {
              const keyVal = v.api_key || v.apiKey || v.key || v.token || "";
              if (typeof keyVal === "string" && keyVal) credMap[k] = keyVal;
              if (k === "providers" || k === "keys") {
                for (const [pk, pv] of Object.entries(v)) {
                  if (typeof pv === "string") credMap[pk] = pv;
                  else if (pv && typeof pv === "object") {
                    const pkv = pv.api_key || pv.apiKey || pv.key || pv.token || "";
                    if (typeof pkv === "string" && pkv) credMap[pk] = pkv;
                  }
                }
              }
            }
          }
        }
      } else {
        let curSection = "";
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trim() || line.trim().startsWith("#")) continue;
          const indent = line.match(/^(\s*)/)[1].length;
          const kv = line.trim().match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
          if (!kv) continue;
          const [, key, valRaw] = kv;
          const val = unquoteValue(valRaw);
          if (!val) {
            curSection = key;
          } else if (["api_key", "apiKey", "key", "token"].includes(key) && curSection) {
            credMap[curSection] = val;
          } else if (indent === 0 || key.includes("_")) {
            credMap[key] = val;
          } else if (curSection && !["providers", "credentials", "keys"].includes(curSection)) {
            credMap[curSection] = credMap[curSection] || val;
          } else {
            credMap[key] = val;
          }
        }
      }
    } catch {}
  }
  return credMap;
}

/** Parse the `providers:` block of a dsh settings/patch file into `{ providerKey: provider }`. */
function parseDshProvidersFile(fp, providersMap) {
  const raw = readCachedText(fp);
  if (fp.endsWith(".json")) {
    const parsed = JSON.parse(raw);
    const provs = parsed?.providers;
    if (Array.isArray(provs)) {
      for (const p of provs) {
        const pk = p?.id || p?.name;
        if (pk) providersMap[pk] = p;
      }
    } else if (provs && typeof provs === "object") {
      Object.assign(providersMap, provs);
    }
    return;
  }

  const lines = raw.split(/\r?\n/);
  let inProviders = false;
  let providersIndent = -1;
  let curProvKey = "";
  let curProvIndent = -1;
  let inModels = false;
  let modelsIndent = -1;
  let curModel = null;

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    const trimmed = line.trim();

    if (/^providers\s*:\s*$/.test(trimmed)) {
      inProviders = true;
      providersIndent = indent;
      curProvKey = "";
      inModels = false;
      continue;
    }
    if (!inProviders) continue;
    if (indent <= providersIndent) {
      inProviders = false;
      inModels = false;
      curProvKey = "";
      continue;
    }

    if (curProvKey && indent <= curProvIndent && !trimmed.startsWith("-")) {
      curProvKey = "";
      inModels = false;
    }

    if (!curProvKey || (indent > providersIndent && indent <= (curProvIndent === -1 ? indent : curProvIndent))) {
      const pm = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
      if (pm && !pm[2]) {
        curProvKey = pm[1];
        curProvIndent = indent;
        inModels = false;
        curModel = null;
        providersMap[curProvKey] = providersMap[curProvKey] || { models: [] };
        continue;
      }
    }

    if (!curProvKey) continue;
    const pObj = providersMap[curProvKey];

    if (/^models\s*:\s*$/.test(trimmed)) {
      inModels = true;
      modelsIndent = indent;
      curModel = null;
      pObj.models = pObj.models || [];
      continue;
    }

    if (inModels && indent >= modelsIndent) {
      if (trimmed.startsWith("-")) {
        const afterDash = trimmed.slice(1).trim();
        const subKv = afterDash.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
        if (subKv) {
          curModel = { [subKv[1]]: unquoteValue(subKv[2]) };
          pObj.models.push(curModel);
        } else if (afterDash) {
          curModel = { id: unquoteValue(afterDash) };
          pObj.models.push(curModel);
        }
        continue;
      }
      const mkv = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
      if (mkv && curModel) {
        curModel[mkv[1]] = unquoteValue(mkv[2]);
        continue;
      }
    } else {
      inModels = false;
    }

    const kv = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (kv) {
      pObj[kv[1]] = unquoteValue(kv[2]);
    }
  }
}

export function readDshConfigModels() {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  try {
    if (!fs.existsSync(dshHome)) return [];
  } catch {
    return [];
  }

  const credMap = readDshCredentialMap(dshHome);
  const providersMap = {};
  const configCandidates = [
    path.join(dshHome, "profiles", "acp", "cordis.patch.yml"),
    path.join(dshHome, "profiles", "web", "cordis.patch.yml"),
    path.join(dshHome, "settings.json"),
    path.join(dshHome, "settings.yaml"),
    path.join(dshHome, "settings.yml"),
  ];
  for (const fp of configCandidates) {
    try {
      if (!fs.existsSync(fp)) continue;
      parseDshProvidersFile(fp, providersMap);
      if (Object.keys(providersMap).length > 0) break;
    } catch {}
  }

  const out = [];
  const seenIds = new Set();
  for (const [providerKey, pObj] of Object.entries(providersMap)) {
    if (!pObj || typeof pObj !== "object") continue;
    const provDisplay = String(pObj.displayName || pObj.name || providerKey).trim();
    let baseUrl = String(pObj.baseURL || pObj.base_url || pObj.baseUrl || "").trim();
    if (!baseUrl && providerKey.toLowerCase().includes("deepseek")) {
      baseUrl = "https://api.deepseek.com/v1";
    }
    const apiKey = String(
      pObj.api_key ||
        pObj.apiKey ||
        pObj.key ||
        credMap[providerKey] ||
        credMap[`${providerKey}_api_key`] ||
        (providerKey.toLowerCase().includes("deepseek") ? process.env.DEEPSEEK_API_KEY : "") ||
        process.env.OPENAI_API_KEY ||
        ""
    ).trim();

    const list = Array.isArray(pObj.models) ? pObj.models : [];
    for (const item of list) {
      const modelId =
        typeof item === "string" ? item.trim() : String(item?.id || item?.model || item?.name || "").trim();
      if (!modelId) continue;
      const fullId = `dsh:${providerKey}:${modelId}`;
      if (seenIds.has(fullId)) continue;
      seenIds.add(fullId);
      const itemLabel = typeof item === "object" && item?.name && item.name !== modelId ? String(item.name).trim() : "";
      out.push({
        id: fullId,
        name: itemLabel || `${provDisplay}: ${modelId}`,
        mode: "api",
        engine: "deepseek-harness",
        providerId: providerKey,
        baseUrl,
        modelName: modelId,
        source: "dsh",
        readonly: true,
        apiKey,
      });
    }
  }
  return out;
}
