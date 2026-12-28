import { spawn } from "node:child_process";
import readline from "node:readline";
import { resolveDshBinary } from "../../core/paths.mjs";
import { utf8EnvChecked } from "../base.mjs";
import { closeAcpClient } from "../acp-base/lifecycle.mjs";
import { SLOT_TIER_COLD } from "../acp-base/pool.mjs";
import { parseAcpModelOptions } from "./config-options.mjs";

/**
 * Discover the logged-in DeepSeek Account models by briefly spawning `dsh --profile acp`
 * and reading `session/new -> result.configOptions`. Cached for 5 minutes, deduplicated
 * across concurrent callers, read-only, and never throws.
 */
export async function probeAcpAccountModels(engine, force = false) {
  if (!force && engine.modelsFetchedAt > 0 && Date.now() - engine.modelsFetchedAt < 300_000) {
    return engine.latestModels;
  }
  if (engine.modelsPromise) return engine.modelsPromise;

  engine.modelsPromise = (async () => {
    let timer = null;
    let state = null;
    let ticket;
    try {
      const bin = resolveDshBinary(engine.dataDir);
      if (!bin || bin.nodeTooOld) {
        engine.modelsFetchedAt = Date.now();
        return engine.latestModels;
      }

      const env = await utf8EnvChecked({ DSH_PERMISSION_MODE: "read-only" });
      ticket = await engine.processBudget.acquire({ lane: "probe", tier: SLOT_TIER_COLD, deferrable: !force });
      const proc = spawn(bin.command, [...(bin.prefixArgs || []), "--profile", "acp"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: bin.useShell,
        env,
      });
      // Bind the reservation to a real state so an unverified exit leaves a retryable
      // slot instead of an orphan entry the pool can never reclaim.
      state = { proc, pending: new Map(), budgetTicket: ticket, initialized: false, inUse: 1 };
      ticket.bind(state, () => closeAcpClient(state, { force: true }));

      const configOptions = await new Promise((resolve) => {
        let settled = false;
        let nextId = 1;
        const pending = new Map();
        const finish = (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };

        const send = (obj) => {
          try {
            if (proc.stdin?.writable) proc.stdin.write(JSON.stringify(obj) + "\n");
          } catch {
            finish(null);
          }
        };

        const request = (method, params) =>
          new Promise((resolveReq) => {
            const id = nextId++;
            pending.set(id, { method, resolveReq });
            send({ jsonrpc: "2.0", id, method, params });
          });

        timer = setTimeout(() => finish(null), 18_000);
        timer.unref?.();

        proc.on("error", () => finish(null));
        proc.on("exit", () => finish(null));
        readline.createInterface({ input: proc.stdout }).on("line", async (line) => {
          const trimmed = String(line || "").trim();
          if (!trimmed) return;
          let msg;
          try {
            msg = JSON.parse(trimmed);
          } catch {
            return;
          }
          if (msg?.id === undefined) return;
          const pendingReq = pending.get(msg.id);
          if (!pendingReq) return;
          pending.delete(msg.id);
          pendingReq.resolveReq(msg.error ? null : msg.result);

          if (pendingReq.method !== "initialize") return;
          // initialize replied -> create a throwaway session and read its model catalog.
          try {
            const created = await request("session/new", {
              cwd: engine.dataDir || process.cwd(),
              mcpServers: [],
            });
            finish(Array.isArray(created?.configOptions) ? created.configOptions : null);
          } catch {
            finish(null);
          }
        });

        request("initialize", {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "agent-relay", version: "1.0.0" },
        });
      });

      const parsed = parseAcpModelOptions(configOptions);
      if (parsed.length > 0) engine.latestModels = parsed;
      engine.modelsFetchedAt = Date.now();
      return engine.latestModels;
    } catch {
      engine.modelsFetchedAt = Date.now();
      return engine.latestModels;
    } finally {
      if (timer) clearTimeout(timer);
      engine.modelsPromise = null;
      if (state) {
        state.inUse = 0;
        const result = await closeAcpClient(state, { force: true });
        if (!result.verified) throw Object.assign(new Error("DSH model probe process exit could not be verified"), {
          probeExitUnverified: true,
        });
      } else ticket?.release();
    }
  })();

  return engine.modelsPromise;
}
