import { readModelCatalog } from "../../core/downstream/catalog.mjs";
import { resolveDshBinary } from "../../core/paths.mjs";
import { getCliManifest } from "../../core/cli-catalog/manifest.mjs";
import { utf8EnvChecked } from "../base.mjs";
import { closeAcpClient, spawnAcpChild } from "../acp-base/lifecycle.mjs";
import { bindAcpTransport, initializeAcp } from "../acp-base/transport.mjs";
import { parseAcpModelOptions } from "./config-options.mjs";

/**
 * Discover the logged-in DeepSeek Account models by briefly spawning `dsh --profile acp`
 * and reading `session/new -> result.configOptions`. Cached for 5 minutes, deduplicated
 * across concurrent callers, with a temporary read-only process.
 */
export async function probeAcpAccountModels(engine, force = false, options) {
  if (!force && engine.modelsFetchedAt > 0 && Date.now() - engine.modelsFetchedAt < 300_000) {
    return engine.latestModels;
  }
  return readModelCatalog(engine, async () => {
    let state = null;
    try {
      const bin = resolveDshBinary(engine.dataDir);
      if (!bin || bin.nodeTooOld) throw new Error("DSH unavailable");

      const env = await utf8EnvChecked({ DSH_PERMISSION_MODE: "read-only" });
      const probe = { processBudget: engine.processBudget, probeOnly: true, deferrableProbe: !force };
      const { proc, ticket } = await spawnAcpChild(probe, bin, getCliManifest("deepseek-harness").args, { env });
      state = { proc, sessionRoles: new Map(), budgetTicket: ticket, initialized: false, inUse: 1 };
      ticket.bind(state, () => closeAcpClient(state, { force: true }));
      bindAcpTransport(state, {
        timeoutError: () => new Error("DSH model discovery timed out"),
        responseError: () => new Error("DSH model discovery failed"),
        exitError: () => new Error("DSH exited during model discovery"),
        onMessage() {}, stderrLines: 0,
      });
      const deadline = Date.now() + 18_000;
      await initializeAcp(state, 18_000);
      const created = await state.request("session/new", {
        cwd: engine.dataDir || process.cwd(), mcpServers: [],
      }, Math.max(1, deadline - Date.now()));
      return parseAcpModelOptions(created?.configOptions);
    } finally {
      if (state) {
        state.inUse = 0;
        const result = await closeAcpClient(state, { force: true });
        if (!result.verified) throw Object.assign(new Error("DSH model probe process exit could not be verified"), {
          probeExitUnverified: true,
        });
      }
    }
  }, options);
}
