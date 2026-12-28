import { z } from "zod";

import { collectPricingModels } from "../../core/store/models.mjs";
import { failureResult, okResult } from "./shared.mjs";

const pricingRow = z.object({
  modelId: z.string().min(1).max(200),
  inputPer1M: z.number().min(0).optional(),
  outputPer1M: z.number().min(0).optional(),
  cacheReadPer1M: z.number().min(0).optional(),
  cacheMultiplier: z.number().min(0).max(100).nullable().optional(),
});
const pricingModels = z.array(pricingRow).max(500);
const defaultMultiplier = z.number().min(0).max(100);

function getPricingUpdate(args) {
  if (args.update == null && args.pricingModelsJson == null && args.pricingDefaultCacheMultiplier == null) return null;
  let models = args.update?.models;
  if (args.pricingModelsJson != null) {
    let raw;
    try { raw = JSON.parse(args.pricingModelsJson); } catch { throw new Error("pricingModelsJson must be valid JSON."); }
    const result = pricingModels.safeParse(raw);
    if (!result.success) throw new Error(`pricingModelsJson has invalid entries: ${result.error.issues[0].message}`);
    models = result.data;
  }
  return { models, defaultCacheMultiplier: args.pricingDefaultCacheMultiplier ?? args.update?.defaultCacheMultiplier };
}

export function registerPricingTool(server, deps) {
  const { store, orchestrator, broadcast, recordCall } = deps;

  server.registerTool(
    "agent_relay_pricing",
    {
      title: "Read or batch-update pricing and cache multipliers for ALL discovered models",
      description:
        "Lists every discovered model (including models the user has NOT enabled) with its current input/output/cacheRead price per 1M tokens and cache multiplier. Pass `update` to batch-write the default cache multiplier and per-model prices; the write is atomic and returns the refreshed inventory.",
      inputSchema: {
        update: z
          .object({
            defaultCacheMultiplier: defaultMultiplier.optional(),
            models: pricingModels.optional(),
          })
          .optional()
          .describe("Optional batch write. Omitted fields keep their previous value."),
        pricingModelsJson: z.string().optional().describe("JSON array of model pricing updates. Use null to inherit the default cache multiplier."),
        pricingDefaultCacheMultiplier: z.number().optional().describe("New default cache multiplier from 0 to 100."),
      },
    },
    async (args) => {
      try {
        const update = getPricingUpdate(args);
        recordCall("agent_relay_pricing", { updated: Boolean(update) });
        if (update) {
          if (update.defaultCacheMultiplier !== undefined && !defaultMultiplier.safeParse(update.defaultCacheMultiplier).success) {
            throw new Error("pricingDefaultCacheMultiplier must be between 0 and 100.");
          }
          store.updatePricing(update);
          broadcast?.("settings_updated");
        }
        return okResult({
          ok: true,
          defaultCacheMultiplier: store.settings.pricing.defaultCacheMultiplier,
          models: collectPricingModels(store, orchestrator),
        });
      } catch (error) {
        return failureResult("Pricing error", error);
      }
    }
  );
}
