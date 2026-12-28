/**
 * A.stand v2 — Skills / Subagent MCP / Templates registry (thin entry).
 *
 * Implementation lives in `./extensions/`:
 *   constants.mjs    · shared caps, seeds and managed-directory layout
 *   util.mjs         · text hygiene, frontmatter, atomic persistence
 *   item.mjs         · item shape + store round-tripping
 *   managed.mjs      · unified internal hosting directory
 *   import-local.mjs · single import + recursive `SKILL.md` scan
 *   compile.mjs      · Turn-1 prompt compilation
 *   registry.mjs     · ExtensionRegistry
 */

export {
  BUILTIN_SEED,
  EXTENSION_KINDS,
  EXTENSION_ROLES,
  INJECT_ITEM_MAX,
  INJECT_TOTAL_MAX,
  STORE_VERSION,
} from "./extensions/constants.mjs";
export { compileRoleExtensionsPrompt } from "./extensions/compile.mjs";
export { importLocalSkill, scanLocalSkills } from "./extensions/import-local.mjs";
export { ExtensionRegistry } from "./extensions/registry.mjs";
