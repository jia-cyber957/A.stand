import { getCliUiMetadata, listBuiltinCliManifests, listExtensibleCliManifests } from "./cli-catalog/manifest.mjs";

/**
 * Declarative registry for externally-installed coding CLIs. Nothing here launches a process.
 */
export const BUILTIN_CLI_ENGINE_IDS = Object.freeze(listBuiltinCliManifests().map(({ id }) => id));
export const RETIRED_CLI_ENGINE_ID = "antigravity";
const BUILTIN_ID_SET = new Set(BUILTIN_CLI_ENGINE_IDS);
const CUSTOM_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
export const MAX_CUSTOM_ENGINES = 20;

export const EXTENSIBLE_CLI_PRESETS = Object.freeze(listExtensibleCliManifests().map(
  ({ id, labelZh, labelEn, shortTag, protocol, command, args, windowsPaths, readOnlyMode, writeMode, capabilities, install, login }) => ({
    id, labelZh, labelEn, shortTag, protocol, command, args, windowsPaths, readOnlyMode, writeMode, capabilities,
    installCmd: install.installCmd, downloadUrl: install.downloadUrl, loginCmd: login.loginCmd,
    ...getCliUiMetadata(id),
  }),
));

const PRESET_ID_SET = new Set(EXTENSIBLE_CLI_PRESETS.map((p) => p.id));

function cleanText(value, max = 200) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) : "";
}

function cleanStringArray(value, maxItems = 32, maxLen = 500) {
  if (!Array.isArray(value) || value.length > maxItems) return null;
  const out = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length > maxLen || item.includes("\u0000")) return null;
    out.push(item);
  }
  return out;
}

/** Validate a user-supplied descriptor. Returns { ok: true, engine } or { ok: false, error }. */
export function sanitizeCustomCliEngine(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "Engine descriptor must be an object" };
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!CUSTOM_ID_RE.test(id)) return { ok: false, error: "id must match ^[a-z0-9][a-z0-9_-]{1,31}$" };
  if (id === RETIRED_CLI_ENGINE_ID) return { ok: false, error: `CLI engine "${id}" has been retired` };
  if (BUILTIN_ID_SET.has(id) || PRESET_ID_SET.has(id)) return { ok: false, error: `id "${id}" is reserved by a built-in engine or preset` };
  const name = cleanText(input.name, 60);
  if (!name) return { ok: false, error: "name is required" };
  const command = typeof input.command === "string" ? input.command.trim() : "";
  if (!command || command.length > 400) return { ok: false, error: "command is required" };
  if (/[\r\n;]/.test(command)) return { ok: false, error: "command must not contain newlines or semicolons" };
  if (command.includes("\u0000")) return { ok: false, error: "command contains an invalid character" };
  const args = cleanStringArray(input.args === undefined ? [] : input.args, 32, 500);
  if (!args) return { ok: false, error: "args must be an array of strings (max 32)" };
  const protocol = input.protocol === "acp" || input.protocol === "headless" ? input.protocol : "";
  if (!protocol) return { ok: false, error: "protocol must be 'acp' or 'headless'" };
  const windowsPaths = cleanStringArray(input.windowsPaths === undefined ? [] : input.windowsPaths, 8, 400);
  if (!windowsPaths) return { ok: false, error: "windowsPaths must be an array of strings" };
  let capabilities = {};
  if (input.capabilities && typeof input.capabilities === "object" && !Array.isArray(input.capabilities)) {
    try {
      const json = JSON.stringify(input.capabilities);
      if (json.length <= 2000) capabilities = JSON.parse(json);
    } catch {}
  }
  return {
    ok: true,
    engine: {
      id, name,
      labelZh: cleanText(input.labelZh, 60) || name,
      labelEn: cleanText(input.labelEn, 60) || name,
      shortTag: cleanText(input.shortTag, 8) || name.slice(0, 2).toUpperCase(),
      protocol, command, args, windowsPaths,
      installCmd: cleanText(input.installCmd, 400),
      loginCmd: cleanText(input.loginCmd, 400),
      downloadUrl: cleanText(input.downloadUrl, 400),
      readOnlyMode: cleanText(input.readOnlyMode, 40),
      writeMode: cleanText(input.writeMode, 40),
      capabilities, custom: true, extensible: true,
    },
  };
}

/** Presets first, then valid custom engines (deduplicated; invalid entries dropped). */
export function listAllExtensibleCliDefs(customList = []) {
  const defs = EXTENSIBLE_CLI_PRESETS.map((preset) => ({ ...preset, custom: false, extensible: true }));
  const seen = new Set(defs.map((d) => d.id));
  for (const raw of Array.isArray(customList) ? customList.slice(0, MAX_CUSTOM_ENGINES) : []) {
    const result = sanitizeCustomCliEngine(raw);
    if (!result.ok || seen.has(result.engine.id)) continue;
    seen.add(result.engine.id);
    defs.push(result.engine);
  }
  return defs;
}

export function findExtensibleCliDef(engineId, customList = []) {
  return engineId ? listAllExtensibleCliDefs(customList).find((d) => d.id === engineId) || null : null;
}
