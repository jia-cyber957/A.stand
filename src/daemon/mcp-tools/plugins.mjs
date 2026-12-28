import { z } from "zod";

import { errorResult, failureResult, okResult } from "./shared.mjs";

/** Only non-sensitive plugin fields are ever exposed to an MCP caller. */
export function sanitizePluginRow(row) {
  return {
    id: row?.id || "",
    name: row?.name || "",
    version: row?.version || "",
    enabled: row?.enabled === true,
    allowedDomains: Array.isArray(row?.allowedDomains) ? [...row.allowedDomains] : [],
    lastError: row?.lastError || null,
    status: row?.running ? "running" : row?.status || "idle",
    risk: row?.risk || "",
    configuredSlots: [...(row?.publicConfiguredSlots ?? row?.configuredSlots ?? [])],
  };
}

export function registerPluginsTool(server, deps) {
  const { plugins, recordCall } = deps;

  server.registerTool(
    "agent_relay_plugins",
    {
      title: "Inspect and self-test installed plugins",
      description:
        "List installed plugins with id, name, enabled, allowedDomains, lastError and status; toggle enable/disable; run the plugin self-test or refresh its quota. Installing, uninstalling and reading credentials are deliberately NOT available through MCP.",
      inputSchema: {
        action: z.enum(["list", "setEnabled", "test", "refresh"]).optional().default("list"),
        id: z.string().optional(),
        enabled: z.boolean().optional(),
      },
    },
    async (args) => {
      recordCall("agent_relay_plugins", { action: args.action || "list" });
      if (!plugins) return errorResult("Plugin registry is not available");
      const action = args.action || "list";
      try {
        const listRows = async () => (await plugins.list()).map(sanitizePluginRow);
        if (action === "list") return okResult({ ok: true, plugins: await listRows() });
        if (!args.id) return errorResult("id is required");
        if (action === "setEnabled") {
          if (typeof args.enabled !== "boolean") return errorResult("enabled must be a boolean");
          await plugins.setEnabled(args.id, args.enabled);
          return okResult({ ok: true, plugins: await listRows() });
        }
        // Self-test / quota refresh are read-only workers; no install/uninstall path exists here.
        const accepted = await plugins.start(args.id, action === "test" ? "test" : "quota");
        return okResult({ ok: true, accepted, plugins: await listRows() });
      } catch (error) {
        return failureResult("Plugins error", error);
      }
    }
  );
}
