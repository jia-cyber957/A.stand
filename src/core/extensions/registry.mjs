/**
 * ExtensionRegistry: atomic persistence plus internal hosting of every body.
 *
 * Persists `<dataDir>/extensions.json` atomically as `{ version: 1, items: [] }`
 * and copies each skill / template body into `<dataDir>/extensions/<kind>/<id>/`.
 * Built-in guardrails are seeded exactly once (fresh store). Deleting one is
 * permanent: the store file still exists, so it is never re-seeded.
 */

import path from "node:path";

import { compileForRole } from "./compile.mjs";
import { BUILTIN_SEED, EXTENSION_ROLES, MCP_SECRET_FIELDS, STORE_VERSION } from "./constants.mjs";
import { importLocalSkill, scanLocalSkills } from "./import-local.mjs";
import { buildItem, isSafeExtensionId, normalizeStoredItem, seedItem } from "./item.mjs";
import { managedFile, resolveItemBody, hostItemBody, removeManaged } from "./managed.mjs";
import { fail, newExtensionId, nowIso, pathKey, readStoreFile, writeAtomicJson } from "./util.mjs";

export class ExtensionRegistry {
  constructor(dataDir) {
    this.dataDir = path.resolve(String(dataDir || "."));
    this.storePath = path.join(this.dataDir, "extensions.json");
    this.items = [];
    this.#load();
  }

  #load() {
    const { fresh, items } = readStoreFile(this.storePath);
    if (fresh) {
      this.items = BUILTIN_SEED.map(seedItem);
      for (const item of this.items) hostItemBody(this.dataDir, item);
      this.#persist();
      return;
    }
    let repaired = false;
    for (const raw of items) {
      const item = normalizeStoredItem(raw);
      if (!item) continue;
      const expectedManaged = (() => {
        try { return managedFile(this.dataDir, item.kind, item.id); } catch { return ""; }
      })();
      const recorded = item.managedPath ? path.resolve(item.managedPath) : "";
      const canonicalRecorded = recorded && expectedManaged &&
        (process.platform === "win32"
          ? recorded.toLowerCase() === path.resolve(expectedManaged).toLowerCase()
          : recorded === path.resolve(expectedManaged));
      if (item.managedPath && canonicalRecorded) {
        // The hosted file is the source of truth after import. A replacement (new ino/mtime)
        // is re-read here instead of being overwritten by the stale extensions.json body.
        const resolved = resolveItemBody(this.dataDir, item);
        if (resolved.available && resolved.content !== item.content) {
          item.content = resolved.content;
          repaired = true;
        }
      } else {
        // A legacy/foreign managedPath is never trusted or read: migrate the stored body into
        // this item's canonical managed directory.
        item.managedPath = "";
        hostItemBody(this.dataDir, item);
        repaired = true;
      }
      this.items.push(item);
      if (item.id !== raw.id || item.managedPath !== raw.managedPath || item.content !== raw.content) repaired = true;
    }
    if (repaired) this.#persist();
  }

  #persist() {
    writeAtomicJson(this.storePath, { version: STORE_VERSION, items: this.items });
  }

  list() {
    return this.items.map((item) => ({
      ...item,
      roles: [...item.roles],
      ...(Array.isArray(item.args) ? { args: [...item.args] } : {}),
      ...(Array.isArray(item.envKeys) ? { envKeys: [...item.envKeys] } : {}),
    }));
  }

  get(id) {
    return this.list().find((item) => item.id === id) || null;
  }

  upsert(input = {}) {
    const id = String(input.id || "").trim();
    if (id && !isSafeExtensionId(id)) throw fail("Invalid extension ID");
    const existing = id ? this.items.find((item) => item.id === id) : null;
    if (id && !existing) throw fail(`扩展不存在 (extension not found): ${id}`, 404);

    const sanitized = { ...input };
    for (const key of Object.keys(sanitized)) {
      if (MCP_SECRET_FIELDS.test(key)) delete sanitized[key];
    }
    const item = buildItem({ ...existing, ...sanitized }, existing || null);
    item.id = existing?.id || newExtensionId();
    item.createdAt = existing?.createdAt || nowIso();
    item.updatedAt = nowIso();
    item.builtin = Boolean(existing?.builtin || input.builtin === true);
    hostItemBody(this.dataDir, item);

    const index = existing ? this.items.indexOf(existing) : -1;
    if (index >= 0) this.items[index] = item;
    else this.items.push(item);
    this.#persist();
    return this.get(item.id);
  }

  update(id, patch = {}) {
    return this.upsert({ ...patch, id });
  }

  delete(id) {
    const index = this.items.findIndex((item) => item.id === id);
    if (index < 0) return false;
    const removed = this.items[index];
    removeManaged(this.dataDir, removed.kind, removed.id);
    this.items.splice(index, 1);
    this.#persist();
    return true;
  }

  /** De-duplication probe: same external origin path, or same skill name. */
  findExistingSkill(candidate) {
    const source = pathKey(candidate.sourcePath);
    const name = String(candidate.name || "").trim().toLowerCase();
    return (
      this.items.find(
        (item) =>
          item.kind === "skill" &&
          ((source && item.sourcePath && pathKey(item.sourcePath) === source) ||
            (name && item.name.toLowerCase() === name))
      ) || null
    );
  }

  scanLocal(inputPath, options) {
    const result = scanLocalSkills(inputPath, options);
    return {
      ...result,
      items: result.items.map((row) => ({ ...row, alreadyExists: Boolean(this.findExistingSkill(row)) })),
    };
  }

  importSkill(inputPath, { roles, mountMode } = {}) {
    const { items } = this.importSkillsBatch([inputPath], { roles, mountMode });
    return items[0] || null;
  }

  importSkillsBatch(paths, { roles, mountMode } = {}) {
    const list = Array.isArray(paths) ? paths.map((value) => String(value || "").trim()).filter(Boolean) : [];
    if (!list.length) throw fail("请至少勾选一个 Skill (no skill selected)");

    const items = [];
    let created = 0;
    let updated = 0;
    for (const parsed of list.map(importLocalSkill)) {
      const existing = this.findExistingSkill(parsed);
      const item = this.upsert({
        ...(existing ? { id: existing.id } : {}),
        kind: "skill",
        name: parsed.name,
        description: parsed.description,
        content: parsed.content,
        sourcePath: parsed.sourcePath,
        mountMode: mountMode === "inject" || mountMode === "path_index" ? mountMode : parsed.mountMode,
        roles: roles ?? EXTENSION_ROLES,
        enabled: true,
      });
      items.push(item);
      if (existing) updated += 1;
      else created += 1;
    }
    return { items, created, updated };
  }

  compileForRole(role) {
    // Read fresh bodies by stable file identity for every session compile. Turn 2+ never calls
    // this again, so an existing session keeps its original byte-identical prefix while a new
    // session sees a replaced/deleted managed file immediately.
    const items = this.items.map((item) => {
      if (!item.enabled || (item.kind !== "skill" && item.kind !== "template")) return item;
      const resolved = resolveItemBody(this.dataDir, item);
      return {
        ...item,
        content: resolved.content,
        managedPath: resolved.available ? resolved.path : "",
        // Never expose a stale external path: the managed copy is the only read target.
        sourcePath: "",
      };
    });
    return compileForRole(items, role);
  }

  /** One pass over the stored items; never clones an item or its body. */
  #counts() {
    const counts = { total: 0, active: 0, skill: 0, mcp: 0, template: 0 };
    for (const item of this.items) {
      counts.total += 1;
      if (item.enabled) counts.active += 1;
      if (item.kind === "skill") counts.skill += 1;
      else if (item.kind === "mcp") counts.mcp += 1;
      else if (item.kind === "template") counts.template += 1;
    }
    return counts;
  }

  /** Summary-only projection for the light `/api/state` snapshot. */
  getPublicSummary() {
    return { version: STORE_VERSION, counts: this.#counts() };
  }

  getPublicState() {
    return { version: STORE_VERSION, items: this.list(), counts: this.#counts() };
  }
}
