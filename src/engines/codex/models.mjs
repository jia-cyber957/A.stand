import { readModelCatalog } from "../../core/downstream/catalog.mjs";

/**
 * Discover the models the local Codex app-server exposes. The 5-minute cache is
 * only refreshed when upstream actually returned at least one model.
 */
export async function listCodexModels(engine, ctx, force = false, options) {
  if (!force && engine.latestModels.length > 0 && Date.now() - engine.modelsFetchedAt < 300_000) {
    return engine.latestModels;
  }
  return readModelCatalog(engine, async () => {
    await engine.ensureConnected();
    const res = await ctx.request("model/list", { includeHidden: false }, 10_000);
    const list = Array.isArray(res?.data) ? res.data : [];
    return list
      .filter((m) => m && !m.hidden && m.model)
      .map((m) => ({
        id: `cli:codex:${m.model}`,
        modelName: m.model,
        displayName: m.displayName || m.model,
        description: m.description || "",
        isDefault: Boolean(m.isDefault),
        engine: "codex",
      }));
  }, options);
}
