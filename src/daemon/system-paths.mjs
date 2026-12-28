import path from "node:path";

/**
 * Canonical absolute-path bundle of this daemon installation.
 *
 * These are the only local filesystem paths the console ever needs (data directory, stdio
 * bridge, rules/skills sources, bundled desktop page). They are resolved ONCE here so the
 * controlled `GET /api/system/paths` route and the client setup bundles can never disagree,
 * and so the ordinary `/api/state` projection has no reason to carry any of them.
 */
export function resolveSystemPaths({
  dataDir = "",
  bridgeScript = "",
  rulesFile = "",
  skillsFile = "",
  desktopHtml = "",
  cwd = process.cwd(),
} = {}) {
  const absolute = (value, fallback = "") => path.resolve(value || fallback);
  return {
    dataDir: absolute(dataDir),
    bridgeScript: absolute(bridgeScript, path.join(cwd, "dist", "stdio-bridge.mjs")),
    rulesFile: absolute(rulesFile, path.join(cwd, "plugin", "rules", "AGENTS.md")),
    skillsFile: absolute(skillsFile, path.join(cwd, "plugin", "skills", "agent-relay", "SKILL.md")),
    desktopHtml: absolute(desktopHtml),
  };
}

/** The subset an upstream client setup bundle (MCP config) is allowed to embed. */
export function setupPaths(systemPaths = {}) {
  return {
    bridgeScript: systemPaths.bridgeScript || "",
    rulesFile: systemPaths.rulesFile || "",
    skillsFile: systemPaths.skillsFile || "",
  };
}
