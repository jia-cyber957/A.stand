import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { RelayStore } from "../src/core/store.mjs";
import { handleSettingsAndChannels } from "../src/daemon/routes/settings-and-channels.mjs";
import { isChannelEnabled } from "../src/core/store/channels.mjs";
import { isModelChannelEnabled } from "../src/core/store/models.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { setState, ui } from "../src/desktop-ui/core/ui-state.js";

/**
 * P1-2 — API channel enable switch must be a real, persisted control.
 *
 *  1. Old settings without `enabled` stay enabled (no migration rewrite required).
 *  2. POST /api/channels/:id/enable flips and persists it; re-enable restores dispatch.
 *  3. A disabled channel's model is reported through the existing MODEL_UNAVAILABLE path and
 *     never silently replaced by another queue model.
 *  4. The provider row renders a clickable switch with the real aria-checked state.
 */

const TIMEOUT = 20_000;
const KEY = "sk-qa-channel-key";

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-channel-toggle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, maxRetries: 3 }));
  return dir;
}

function seedStore(dir) {
  const store = new RelayStore(dir);
  const channel = store.upsertChannel({
    name: "QA API 渠道",
    providerId: "openai",
    baseUrl: "https://api.fixture.local/v1",
    apiKey: KEY,
    modelNames: ["qa-channel-model"],
  });
  store.updateTopSettings({ enabled: true, roles: { oracle: { queue: [channel.models[0].id] } } });
  return { store, channel, modelId: channel.models[0].id };
}

function fakeResponse() {
  return {
    status: 0,
    body: null,
    headersSent: false,
    writableEnded: false,
    writeHead(status) { this.status = status; this.headersSent = true; },
    end(body) { this.body = body; this.writableEnded = true; },
  };
}

async function callChannelRoute(store, id, payload, method = "POST") {
  const url = new URL(`http://127.0.0.1:1/api/channels/${encodeURIComponent(id)}/enable`);
  const req = Readable.from([Buffer.from(JSON.stringify(payload), "utf8")]);
  req.method = method;
  const res = fakeResponse();
  const handled = await handleSettingsAndChannels({
    store,
    orchestrator: null,
    broadcast: () => {},
    buildStatePayload: async () => ({ settings: store.getPublicState() }),
  }, req, res, url, ["api", "channels", id, "enable"]);
  assert.equal(handled, true);
  return { status: res.status, body: JSON.parse(res.body) };
}

function writeLegacySettings(dir) {
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
    version: 3,
    enabled: true,
    channels: [{
      id: "channel-legacy",
      name: "Legacy API",
      providerId: "openai",
      baseUrl: "https://legacy.fixture.local/v1",
      models: [{ id: "api-legacy-model", modelName: "legacy-model" }],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }],
  }, null, 2));
  fs.writeFileSync(path.join(dir, "secrets.json"), JSON.stringify({
    apiKeys: { "channel-legacy": KEY },
  }, null, 2));
}

test("legacy settings without enabled load as enabled and stay dispatchable", { timeout: TIMEOUT }, (t) => {
  const dir = temporary(t);
  writeLegacySettings(dir);
  const store = new RelayStore(dir);
  const rawChannel = store.settings.channels[0];
  assert.equal(rawChannel.id, "channel-legacy");
  assert.equal(rawChannel.enabled, undefined, "old config must not be forced to gain a field");
  const publicChannel = store.getPublicState().channels[0];
  assert.equal(publicChannel.enabled, true);
  assert.equal(isChannelEnabled(rawChannel), true);
  assert.equal(isModelChannelEnabled(store, store.getModelById("api-legacy-model")), true);
});

test("POST /api/channels/:id/enable persists the switch across reloads", { timeout: TIMEOUT }, async (t) => {
  const dir = temporary(t);
  const { store, channel, modelId } = seedStore(dir);

  const disabled = await callChannelRoute(store, channel.id, { enabled: false });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  assert.equal(disabled.body.ok, true);
  assert.equal(disabled.body.channel.enabled, false);
  assert.equal(disabled.body.channel.id, channel.id);
  assert.equal(disabled.body.settings.channels[0].enabled, false);

  const reloaded = new RelayStore(dir);
  assert.equal(reloaded.settings.channels[0].enabled, false, "the switch must be on disk");
  assert.equal(isModelChannelEnabled(reloaded, reloaded.getModelById(modelId)), false);

  const enabled = await callChannelRoute(reloaded, channel.id, { enabled: true });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  assert.equal(enabled.body.channel.enabled, true);
  const again = new RelayStore(dir);
  assert.equal(again.settings.channels[0].enabled, true);
  assert.equal(isModelChannelEnabled(again, again.getModelById(modelId)), true);
});

test("the enable route rejects a non-boolean payload and unknown channel ids", { timeout: TIMEOUT }, async (t) => {
  const dir = temporary(t);
  const { store, channel } = seedStore(dir);
  const invalid = await callChannelRoute(store, channel.id, { enabled: "false" });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error, /boolean/);
  const missing = await callChannelRoute(store, "channel-missing", { enabled: false });
  assert.equal(missing.status, 404);
});

test("a disabled API channel fails with MODEL_UNAVAILABLE; re-enabling restores dispatch", { timeout: TIMEOUT }, async (t) => {
  const dir = temporary(t);
  const { store, channel, modelId } = seedStore(dir);
  const relay = new RelayOrchestrator(store, { record() {}, getSummary() { return {}; } });
  t.after(async () => { await relay.shutdown(); });

  const calls = [];
  relay.engines["deepseek-harness"] = {
    id: "deepseek-harness",
    async readRateLimits() { return null; },
    async runTurn(input) {
      calls.push(input.model.id);
      input.onSessionReady?.("qa-api-session");
      return {
        sessionId: "qa-api-session",
        text: "channel ok",
        elapsedMs: 1,
        resolvedModel: input.model.modelName,
        usage: { cacheReported: false },
      };
    },
  };
  relay.attachQuotaRegistry({
    context: { env: { HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir } },
    get: () => ({ snapshot: { status: "ok", stale: false, windows: [] } }),
  });

  assert.equal(store.setChannelEnabled(channel.id, false).enabled, false);
  const blocked = await relay.ask({ cwd: dir, prompt: "QA channel dispatch", waitSec: 3 });
  assert.equal(blocked.status, "model_unavailable", blocked.text);
  assert.match(blocked.text, /\[MODEL_UNAVAILABLE\]/);
  assert.match(blocked.text, /QA API 渠道/);
  assert.match(blocked.text, /disabled/);
  assert.equal(calls.length, 0, "a disabled channel must never start a turn");

  assert.equal(store.setChannelEnabled(channel.id, true).enabled, true);
  const resumed = await relay.ask({ cwd: dir, prompt: "QA channel dispatch", waitSec: 3 });
  assert.equal(resumed.status, "completed", resumed.text);
  assert.deepEqual(calls, [modelId]);
});

let renderProvidersPage = null;

/**
 * providers-view → provider-engines → view-bridges → ui-runtime touches `window` at module load.
 * Install the minimal browser globals before the first dynamic import so the renderer itself runs
 * unmodified (no forked copy of the template under test).
 */
async function loadProvidersView() {
  if (renderProvidersPage) return renderProvidersPage;
  globalThis.window ??= {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    location: { href: "http://127.0.0.1:1/" },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.requestAnimationFrame ??= () => 0;
  globalThis.document ??= {
    documentElement: { dataset: {} },
    body: { appendChild() {} },
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    createElement: () => ({ style: {}, setAttribute() {}, select() {} }),
    execCommand: () => true,
  };
  ({ renderProvidersPage } = await import("../src/desktop-ui/pages/providers/providers-view.js"));
  return renderProvidersPage;
}

function renderChannels(channels, extra = {}) {
  setState({
    engines: {},
    settings: {
      lang: "zh",
      roles: { oracle: { queue: [] }, hephaestus: { queue: [] } },
      channels,
    },
    dshChannels: [],
    ...extra,
  });
  return renderProvidersPage();
}

test("provider row renders a clickable switch whose aria-checked is the real state", { timeout: TIMEOUT }, async () => {
  await loadProvidersView();
  const base = {
    id: "channel-qa",
    name: "QA API 渠道",
    providerId: "openai",
    baseUrl: "https://api.fixture.local/v1",
    models: [{ id: "api-qa-model", modelName: "qa-model" }],
    source: "custom",
    hasApiKey: true,
    maskedApiKey: "sk-...key",
  };

  const on = renderChannels([{ ...base, enabled: true }]);
  assert.match(on, /data-action="toggle-channel-enabled" data-channel="channel-qa"/);
  assert.match(on, /role="switch" aria-checked="true"/);
  assert.doesNotMatch(on, /aria-checked="true"[^>]*disabled/);

  const off = renderChannels([{ ...base, enabled: false }]);
  assert.match(off, /data-action="toggle-channel-enabled" data-channel="channel-qa"/);
  assert.match(off, /aria-checked="false"/);
  assert.doesNotMatch(off, /class="switch sm on" role="switch" aria-checked="false"/);
  assert.doesNotMatch(off, /aria-checked="false"[^>]*disabled/);

  // A read-only DSH channel still shows a switch, but it is honest about being non-toggleable.
  const readOnly = renderChannels([{ ...base, id: "dsh-readonly", source: "dsh", enabled: true }]);
  assert.match(readOnly, /aria-checked="true" aria-disabled="true" disabled/);
  assert.doesNotMatch(readOnly, /data-action="toggle-channel-enabled"/);
});

test("clicking the switch posts the next enabled state to the channel route", { timeout: TIMEOUT }, async () => {
  await loadProvidersView();
  const { handleProviderAction } = await import("../src/desktop-ui/pages/providers/provider-actions.js");
  const base = {
    id: "channel-qa",
    name: "QA API 渠道",
    providerId: "openai",
    baseUrl: "https://api.fixture.local/v1",
    models: [{ id: "api-qa-model", modelName: "qa-model" }],
    source: "custom",
    enabled: false,
  };
  setState({ settings: { lang: "zh", channels: [base] }, engines: {}, dshChannels: [] });

  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), method: options.method, body: JSON.parse(options.body || "{}") });
    return {
      status: 200,
      ok: true,
      json: async () => ({ ok: true, state: { settings: { channels: [{ ...base, enabled: true }] } } }),
    };
  };
  try {
    await handleProviderAction("toggle-channel-enabled", { dataset: { channel: "channel-qa" } });
  } finally {
    globalThis.fetch = originalFetch;
    if (ui.toastTimer) {
      clearTimeout(ui.toastTimer);
      ui.toastTimer = null;
    }
  }

  assert.equal(requests.length, 1, "one click must issue exactly one request");
  assert.match(requests[0].url, /\/api\/channels\/channel-qa\/enable$/);
  assert.equal(requests[0].method, "POST");
  assert.deepEqual(requests[0].body, { enabled: true }, "an off switch toggles ON");
});
