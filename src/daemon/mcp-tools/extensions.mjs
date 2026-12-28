import { z } from "zod";

import { AUTO_INJECT_MAX } from "../../core/extensions/constants.mjs";
import {
  errorResult,
  fieldError,
  okResult,
  redactSecrets,
  safeArgvCount,
  safeCommandName,
  safeFailureResult,
  safeUrlOrigin,
} from "./shared.mjs";

const ROLES = ["oracle", "hephaestus"];
const MOUNT_MODES = ["auto", "inject", "path_index"];

/**
 * Strict output whitelist: skill bodies (`content`) and secret slots are never echoed, and the
 * two credential-bearing fields are projected instead of copied:
 *   - `url`  -> `urlOrigin` (scheme://host[:port], no userinfo/path/query/hash)
 *   - `args` -> `argCount`  (count only, never flag names or values)
 * `command` is reduced to its basename. Nothing here relies on regex redaction, so an
 * unrecognised flag or `https://user:pass@host` can never slip through.
 */
const SAFE_TEXT_FIELDS = [
  "id", "kind", "name", "description", "enabled", "roles", "mountMode",
  "sourcePath", "managedPath", "transport", "envKeys", "builtin", "createdAt", "updatedAt",
];

export function sanitizeExtensionItem(item) {
  const safe = {};
  for (const key of SAFE_TEXT_FIELDS) {
    if (item?.[key] !== undefined) safe[key] = item[key];
  }
  for (const key of ["name", "description"]) {
    if (typeof safe[key] === "string") safe[key] = redactSecrets(safe[key]);
  }
  if (item?.url !== undefined) safe.urlOrigin = safeUrlOrigin(item.url);
  if (item?.command !== undefined) safe.command = safeCommandName(item.command);
  if (item?.args !== undefined) safe.argCount = safeArgvCount(item.args);
  return safe;
}

function resolveMountMode(mountMode, content = "") {
  if (mountMode === "auto") return content.length <= AUTO_INJECT_MAX ? "inject" : "path_index";
  return mountMode;
}

export function registerExtensionsTool(server, deps) {
  const { extensionRegistry, broadcast, recordCall } = deps;

  server.registerTool(
    "agent_relay_extensions",
    {
      title: "Manage subagent Skills / MCP entries / templates",
      description:
        "List, enable/disable, re-scope roles (oracle/hephaestus), change mount mode (auto/inject/path_index), import a local SKILL.md path, or create/update a Skill, subagent MCP entry or template. Output is a strict metadata whitelist: URLs are reduced to their origin and argv is reduced to an argument count, so embedded tokens are never echoed (error paths use the same projection). Hard deletion is intentionally unsupported — disable an item instead.",
      inputSchema: {
        action: z.enum(["list", "update", "import", "upsert"]).optional().default("list"),
        id: z.string().optional().describe("Existing extension id for action='update'."),
        path: z.string().optional().describe("Local SKILL.md path (or folder) for action='import'."),
        kind: z.enum(["skill", "mcp", "template"]).optional(),
        name: z.string().max(120).optional(),
        description: z.string().max(400).optional(),
        enabled: z.boolean().optional(),
        roles: z.array(z.enum(ROLES)).max(2).optional(),
        mountMode: z.enum(MOUNT_MODES).optional(),
        content: z.string().max(120_000).optional(),
        transport: z.enum(["http", "stdio"]).optional(),
        url: z.string().max(2_000).optional(),
        command: z.string().max(500).optional(),
        args: z.array(z.string().max(300)).max(60).optional(),
        envKeys: z.array(z.string().max(64)).max(40).optional(),
      },
    },
    async (args) => {
      recordCall("agent_relay_extensions", { action: args.action || "list" });
      if (!extensionRegistry) return errorResult("Extension registry is not available");
      const action = args.action || "list";
      const run = () => {
        if (action === "list") return null;
        const patch = {
          ...(args.kind && { kind: args.kind }),
          ...(args.name !== undefined && { name: args.name }),
          ...(args.description !== undefined && { description: args.description }),
          ...(args.enabled !== undefined && { enabled: args.enabled }),
          ...(args.roles && { roles: args.roles }),
          ...(args.mountMode && { mountMode: resolveMountMode(args.mountMode, args.content || "") }),
          ...(args.content !== undefined && { content: args.content }),
          ...(args.transport && { transport: args.transport }),
          ...(args.url !== undefined && { url: args.url }),
          ...(args.command !== undefined && { command: args.command }),
          ...(args.args && { args: args.args }),
          ...(args.envKeys && { envKeys: args.envKeys }),
        };
        if (action === "update") {
          if (!args.id) throw fieldError("id is required for action='update'", "missing_id");
          return extensionRegistry.update(args.id, patch);
        }
        if (action === "import") {
          if (!args.path) throw fieldError("path is required for action='import'", "missing_path");
          return extensionRegistry.importSkill(args.path, {
            roles: args.roles,
            ...(args.mountMode && args.mountMode !== "auto" && { mountMode: args.mountMode }),
          });
        }
        return extensionRegistry.upsert({ ...patch, ...(args.id && { id: args.id }) });
      };
      try {
        const changed = run();
        if (changed) broadcast?.("extensions_changed");
        const state = extensionRegistry.getPublicState();
        return okResult({
          ok: true,
          items: state.items.map(sanitizeExtensionItem),
          counts: state.counts,
          ...(changed && { item: sanitizeExtensionItem(changed) }),
        });
      } catch (error) {
        // Error messages can echo the raw URL/argv; never pass them through.
        return safeFailureResult("Extensions error", error);
      }
    }
  );
}
