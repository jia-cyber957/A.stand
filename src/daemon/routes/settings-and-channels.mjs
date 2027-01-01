import { collectPricingModels } from "../../core/store/models.mjs";
import { recommendMaxConcurrency } from "../../core/system-budget.mjs";
import { readJsonBody, sendJson } from "../http-util.mjs";

/** Global settings, model library, pricing and API channel CRUD. */
export async function handleSettingsAndChannels(ctx, req, res, url, segments) {
  const { store, orchestrator, broadcast, buildStatePayload } = ctx;
  const [, resource, id, action] = segments;

  if (resource === "pricing" && !id) {
    if (req.method === "GET") {
      const pricing = store.settings.pricing;
      sendJson(res, 200, {
        ok: true,
        defaultCacheMultiplier: pricing.defaultCacheMultiplier,
        models: collectPricingModels(store, orchestrator),
      });
      return true;
    }
    if (req.method === "PUT" || req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const pricing = store.updatePricing(body.value || {});
      broadcast("settings_updated");
      sendJson(res, 200, { ok: true, pricing });
      return true;
    }
    return false;
  }

  if (resource === "settings" && req.method === "GET" && !id) {
    sendJson(res, 200, {
      ok: true,
      settings: store.getSettingsForUi(),
      hardwareConcurrency: recommendMaxConcurrency(),
    });
    return true;
  }

  if (resource === "roles" && id === "sync-queue" && !action && req.method === "POST") {
    const body = await readJsonBody(req);
    if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
    const result = store.syncRoleQueue(body.value?.fromRole);
    broadcast("settings_changed");
    sendJson(res, 200, { ok: true, ...result, state: await buildStatePayload(false, false) });
    return true;
  }

  if (req.method === "POST" && resource === "settings" && !id) {
    const body = await readJsonBody(req);
    if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
    const settings = store.updateTopSettings(body.value || {});
    // Raising/lowering maxConcurrency or toggling memory protection takes effect on the live pool now.
    orchestrator.syncProcessBudget?.();
    orchestrator.syncMemoryProtection?.();
    const patch = body.value || {};
    if (patch.maxConcurrency !== undefined || patch.defaultEntryConcurrency !== undefined ||
        patch.cliConcurrencyLimits !== undefined || patch.redetectConcurrency === true) {
      void orchestrator.drainQueuedJobs?.();
    }
    broadcast("settings_changed");
    sendJson(res, 200, {
      ok: true,
      settings,
      hardwareConcurrency: recommendMaxConcurrency(),
      state: await buildStatePayload(false, false),
    });
    return true;
  }

  if (resource === "models") {
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const input = body.value || {};
      let lastSavedModelId = "";
      let savedIds = [];
      if (Array.isArray(input.modelNames) && input.modelNames.length > 0) {
        const batch = store.upsertModelsBatch(input);
        savedIds = batch.savedIds;
        lastSavedModelId = batch.firstId;
      } else {
        const saved = store.upsertModel(input);
        lastSavedModelId = saved.id;
        savedIds = [saved.id];
      }
      if (input.setAsInspector && lastSavedModelId) {
        store.updateTopSettings({ inspectorModelId: lastSavedModelId });
      }
      broadcast("settings_changed");
      sendJson(res, 200, {
        ok: true,
        lastSavedModelId,
        savedIds,
        settings: store.getPublicState(),
        state: await buildStatePayload(false, false),
      });
      return true;
    }
    if (req.method === "DELETE" && id) {
      const deleted = store.deleteModel(id);
      if (!deleted) { sendJson(res, 404, { ok: false, error: "Model not found or builtin" }); return true; }
      broadcast("settings_changed");
      sendJson(res, 200, {
        ok: true,
        settings: store.getPublicState(),
        state: await buildStatePayload(false, false),
      });
      return true;
    }
    return false;
  }

  if (resource === "channels") {
    if (req.method === "POST" && segments.length === 2) {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const channel = store.upsertChannel(body.value || {});
      broadcast("settings_changed");
      sendJson(res, 200, {
        ok: true,
        channel,
        lastSavedChannelId: channel.id,
        settings: store.getPublicState(),
        state: await buildStatePayload(false, false),
      });
      return true;
    }
    if (req.method === "DELETE" && id && !action) {
      const deleted = store.deleteChannel(id);
      if (!deleted) { sendJson(res, 404, { ok: false, error: "Channel not found" }); return true; }
      broadcast("settings_changed");
      sendJson(res, 200, {
        ok: true,
        settings: store.getPublicState(),
        state: await buildStatePayload(false, false),
      });
      return true;
    }
    if (req.method === "POST" && id && action === "enable") {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const enabled = body.value?.enabled;
      if (typeof enabled !== "boolean") {
        sendJson(res, 400, { ok: false, error: "`enabled` must be a boolean." });
        return true;
      }
      const channel = store.setChannelEnabled(id, enabled);
      if (!channel) { sendJson(res, 404, { ok: false, error: "Channel not found" }); return true; }
      broadcast("settings_changed");
      sendJson(res, 200, {
        ok: true,
        channel,
        settings: store.getPublicState(),
        state: await buildStatePayload(false, false),
      });
      return true;
    }
    if (req.method === "POST" && id && action === "remove-model") {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const { modelId, modelName } = body.value || {};
      if (!modelId && !modelName?.trim()) {
        sendJson(res, 400, { ok: false, error: "Provide a model ID or model name." });
        return true;
      }
      const removed = store.removeChannelModel(id, modelName, modelId);
      if (!removed) { sendJson(res, 404, { ok: false, error: "Channel or model not found" }); return true; }
      broadcast("settings_changed");
      sendJson(res, 200, {
        ok: true,
        settings: store.getPublicState(),
        state: await buildStatePayload(false, false),
      });
      return true;
    }
    return false;
  }

  return false;
}
