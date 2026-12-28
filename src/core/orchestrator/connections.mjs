import { clearOnConnectionSuccess } from "../model-cooldown.mjs";
import { probeCliAccountInfo } from "../cli-profiles.mjs";
import { hasAccountProbe } from "../cli-profiles/probes.mjs";
import { detectEngines } from "../paths.mjs";
import { assertCanReuseApiKey } from "../store.mjs";

export function createConnectionsMethods(ops) {
  return {
    private: {
      resolveApiConnection(input) {
        const { channelId, modelId } = input;
        let existing;
        if (channelId) {
          existing = this.store.getChannelById(channelId);
        } else if (modelId) {
          const model = this.store.getModelById(modelId);
          if (model?.id === modelId && model.mode === "api") existing = model;
        }
        const baseUrl = input.baseUrl?.trim() || existing?.baseUrl || "";
        const explicitKey = input.apiKey?.trim() || "";
        if (existing && !explicitKey) assertCanReuseApiKey(baseUrl, existing.baseUrl);
        return {
          baseUrl,
          apiKey: explicitKey || existing?.apiKey || "",
          modelName: input.modelName || existing?.modelName || existing?.models?.[0]?.modelName,
        };
      },

      async probeConnection(input) {
        if (input.mode === "api") {
          let connection;
          try {
            connection = ops(this).resolveApiConnection(input);
          } catch (err) {
            return { ok: false, latencyMs: 0, error: err.message };
          }
          return this.engines["deepseek-harness"].testApiConnection(connection);
        }

        const engineId = input.engine || "codex";
        const detected = detectEngines(true, this.store.dataDir, this.store.settings.customCliEngines || [], { engineId });
        const info = detected[engineId];
        if (!info || !info.installed) {
          return {
            ok: false,
            error: `${engineId} CLI not installed`,
            installCmd: info?.installCmd || "",
          };
        }
        if (engineId === "codex") {
          try {
            const health = await this.engines.codex.healthCheck();
            return {
              ok: info.loggedIn,
              latencyMs: health.latencyMs,
              version: health.version || info.version,
              loggedIn: info.loggedIn,
              rateLimits: health.rateLimits,
              error: info.loggedIn ? undefined : "Not logged in — run: codex login",
            };
          } catch (err) {
            return { ok: false, error: err?.message || String(err) };
          }
        }
        if (info.extensible) {
          const engine = ops(this).getEngine(engineId);
          if (engine?.healthCheck) {
            try {
              const health = await engine.healthCheck();
              let loggedIn = Boolean(info.loggedIn);
              if (health.ok && !loggedIn && hasAccountProbe(engineId)) {
                const acct = await probeCliAccountInfo(engineId, info, "", {
                  dataDir: this.store.dataDir,
                  probeAlive: true,
                }).catch(() => null);
                loggedIn = Boolean(acct?.loggedIn);
              }
              return {
                ok: Boolean(health.ok && loggedIn),
                latencyMs: health.latencyMs,
                version: health.version || info.version,
                loggedIn,
                agentInfo: health.agentInfo || null,
                protocol: info.protocol,
                accountScope: engine.currentAccountScope?.() || "",
                profileId: engine.currentProfileId?.() || "",
                error: health.ok
                  ? loggedIn
                    ? undefined
                    : `Not logged in — run: ${info.loginCmd || `${info.command} login`}`
                  : health.error || "CLI handshake failed",
              };
            } catch (err) {
              return { ok: false, error: err?.message || String(err) };
            }
          }
        }
        return {
          ok: info.loggedIn,
          version: info.version,
          loggedIn: info.loggedIn,
          error: info.loggedIn ? undefined : `Not logged in — run: ${info.loginCmd}`,
        };
      },
    },
    public: {
      async fetchProviderModels(input) {
        let connection;
        try {
          connection = ops(this).resolveApiConnection(input);
        } catch (err) {
          return { ok: false, latencyMs: 0, models: [], error: err.message };
        }
        return this.engines["deepseek-harness"].fetchProviderModels(connection);
      },

      async testConnection(input) {
        return clearOnConnectionSuccess(this.store, input, (value) => ops(this).probeConnection(value),
          () => ops(this).emitStateChange("model_cooldown"));
      },
    },
  };
}
