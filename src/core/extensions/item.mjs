/**
 * Item shape: normalization, building and store round-tripping.
 *
 * Three kinds share one shape so the console can render a single Magpie list:
 *   skill    · { mountMode, sourcePath, managedPath, content }
 *   mcp      · { transport, url, command, args, envKeys }  (metadata only, never secrets)
 *   template · { mountMode, sourcePath, managedPath, content }
 */

import { EXTENSION_KINDS, EXTENSION_ROLES } from "./constants.mjs";
import { cleanContent, cleanLine, clipText, fail, newExtensionId, nowIso } from "./util.mjs";

/**
 * Stored ids become directory names under `<dataDir>/extensions/<kind>/<id>/`, so
 * only these two shapes may ever reach the filesystem. Anything else (legacy
 * records, traversal fragments, absolute paths) is rejected before any I/O.
 */
export const SAFE_EXTENSION_ID = /^(?:ext_[0-9a-f]{12}|builtin-[A-Za-z0-9_-]{1,64})$/;

export function isSafeExtensionId(value) {
  return typeof value === "string" && SAFE_EXTENSION_ID.test(value);
}

export function normalizeKind(value) {
  const kind = String(value || "").trim().toLowerCase();
  if (!EXTENSION_KINDS.includes(kind)) throw fail(`Unknown extension kind: ${value}`);
  return kind;
}

export function normalizeRoles(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const roles = [...new Set(list.map((r) => String(r || "").trim().toLowerCase()).filter((r) => EXTENSION_ROLES.includes(r)))];
  return roles.length ? roles : [...EXTENSION_ROLES];
}

export function normalizeMountMode(value) {
  return String(value || "").trim() === "path_index" ? "path_index" : "inject";
}

export function normalizeStringArray(value, maxItems = 60, maxLen = 300) {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(/\s+/) : [];
  return list.map((v) => clipText(v, maxLen).trim()).filter(Boolean).slice(0, maxItems);
}

export function normalizeEnvKeys(value) {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\s,]+/) : [];
  const keys = list
    .map((v) => String(v || "").trim())
    .filter((v) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(v));
  return [...new Set(keys)].slice(0, 40);
}

export function seedItem(raw) {
  return {
    ...raw,
    roles: [...raw.roles],
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
}

export function buildItem(raw, existing) {
  const kind = normalizeKind(raw.kind ?? existing?.kind);
  const name = cleanLine(raw.name ?? existing?.name, 120);
  if (!name) throw fail("扩展名称不能为空 (name is required)");

  const item = {
    id: existing?.id || "",
    kind,
    name,
    description: cleanLine(raw.description ?? existing?.description, 400),
    enabled: raw.enabled === undefined ? (existing?.enabled ?? true) : Boolean(raw.enabled),
    roles: normalizeRoles(raw.roles ?? existing?.roles),
    builtin: Boolean(existing?.builtin || raw.builtin === true),
    createdAt: existing?.createdAt || nowIso(),
    updatedAt: nowIso(),
  };

  if (kind === "skill" || kind === "template") {
    item.mountMode = normalizeMountMode(raw.mountMode ?? existing?.mountMode);
    item.sourcePath = clipText(raw.sourcePath ?? existing?.sourcePath, 1_000).trim();
    item.managedPath = clipText(raw.managedPath ?? existing?.managedPath, 1_000).trim();
    item.content = cleanContent(raw.content ?? existing?.content);
    if (!item.content && !item.sourcePath) {
      throw fail(`${kind} 需要内容或 sourcePath (content or sourcePath is required)`);
    }
    return item;
  }

  // MCP is a metadata registry: only whitelisted fields survive, so raw secrets
  // (apiKey / token / headers) can never be written to extensions.json.
  item.transport = raw.transport === "stdio" || existing?.transport === "stdio" ? "stdio" : "http";
  item.url = clipText(raw.url ?? existing?.url, 2_000).trim();
  item.command = clipText(raw.command ?? existing?.command, 500).trim();
  item.args = normalizeStringArray(raw.args ?? existing?.args);
  item.envKeys = normalizeEnvKeys(raw.envKeys ?? existing?.envKeys);
  if (!item.url && !item.command) throw fail("MCP 需要 url 或 command (url or command is required)");
  return item;
}

export function normalizeStoredItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  try {
    const item = buildItem(raw, raw);
    // A dirty legacy id would let the managed host escape `<dataDir>/extensions/`,
    // so an id that fails the whitelist is replaced instead of trusted.
    item.id = isSafeExtensionId(raw.id) ? raw.id : newExtensionId();
    item.builtin = Boolean(raw.builtin || item.id.startsWith("builtin-"));
    item.createdAt = typeof raw.createdAt === "string" ? raw.createdAt : nowIso();
    item.updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : item.createdAt;
    return item;
  } catch {
    return null;
  }
}
