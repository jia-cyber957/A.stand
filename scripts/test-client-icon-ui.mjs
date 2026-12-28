import assert from "node:assert/strict";
import { test } from "node:test";

import { normalizeClient } from "../src/desktop-ui/pages/upstreams/client-data.js";
import {
  clientAvatarMarkup,
  handleClientIconError,
  resetClientIconCacheForTests,
  setClientIconRefresh,
} from "../src/desktop-ui/pages/upstreams/client-icons.js";
import { renderObservabilityPage } from "../src/desktop-ui/pages/observability/observability-view.js";
import { setState, ui } from "../src/desktop-ui/core/ui-state.js";

const TIMEOUT = 20_000;
const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
const PNG_BASE64 = Buffer.from(PNG_BYTES).toString("base64");
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

globalThis.sessionStorage = {
  getItem: (key) => (key === "astand_ui_token" ? "ui-test-token" : null),
};
globalThis.location = { protocol: "http:", hostname: "127.0.0.1" };
// `upstreams-view` pulls in the polling runtime, whose module scope reads `window.matchMedia`.
globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};

const originalFetch = globalThis.fetch;
const restoreFetch = () => {
  globalThis.fetch = originalFetch;
};

function mockImageFetch(record) {
  globalThis.fetch = async (url, options = {}) => {
    record.push({ url: String(url), options, headers: options.headers || {} });
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "image/png" : null) },
      blob: async () => new Blob([PNG_BYTES], { type: "image/png" }),
    };
  };
}

const client = (overrides = {}) =>
  normalizeClient({
    id: "cli_icon_test",
    label: "Acme Cursor",
    iconKey: "cursor",
    connected: true,
    hasClientIcon: true,
    ...overrides,
  });

test("normalizeClient forwards the icon availability flag and never a filesystem path", TIMEOUT, () => {
  assert.equal(normalizeClient({ id: "c1", iconKey: "cursor" }).hasClientIcon, false);
  assert.equal(client().hasClientIcon, true);
  assert.equal("clientIconPath" in client(), false);

  // A hand-picked icon keeps winning over the upstream's self-registered raster icon.
  const overridden = client({ customIconKey: "codex" });
  assert.equal(overridden.iconKey, "codex");
  assert.equal(overridden.hasClientIcon, false);
});

test("registered icon is fetched once with the UI token, cached and rendered as a data URL", TIMEOUT, async () => {
  resetClientIconCacheForTests();
  let refreshes = 0;
  setClientIconRefresh(() => {
    refreshes += 1;
  });
  const calls = [];
  mockImageFetch(calls);
  try {
    const target = client();
    // First paint keeps the bundled SVG while the one-shot fetch is in flight.
    assert.doesNotMatch(clientAvatarMarkup(target, 24), /<img/);
    await tick();
    assert.equal(refreshes, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/clients/cli_icon_test/icon");
    assert.equal(calls[0].headers["X-Astand-UI-Token"], "ui-test-token");
    assert.equal(calls[0].options.credentials, "same-origin");
    assert.equal(calls[0].options.cache, "no-store");

    const html = clientAvatarMarkup(target, 24);
    assert.match(html, /<img class="client-avatar-img"/);
    assert.match(html, new RegExp(`src="data:image/png;base64,${PNG_BASE64.replace(/\+/g, "\\+")}"`));
    assert.match(html, /width="24"/);
    assert.match(html, /height="24"/);
    assert.match(html, /data-client-icon="cli_icon_test"/);
    assert.match(html, /data-icon-key="cursor"/);

    // Second paint is served from the cache; no repeated disk read over HTTP.
    clientAvatarMarkup(target, 24);
    await tick();
    assert.equal(calls.length, 1);
  } finally {
    restoreFetch();
  }
});

test("route failure and <img> decode failure both fall back to clientIconSvg(iconKey)", TIMEOUT, async () => {
  resetClientIconCacheForTests();
  setClientIconRefresh(() => {});
  globalThis.fetch = async () => ({ ok: false, status: 404, headers: { get: () => null } });
  try {
    const target = client();
    assert.doesNotMatch(clientAvatarMarkup(target), /<img/);
    await tick();
    const fallback = clientAvatarMarkup(target);
    assert.doesNotMatch(fallback, /<img/);
    assert.match(fallback, /<svg/);
    assert.match(fallback, /<polygon|data-icon="astand-ui"/);
  } finally {
    restoreFetch();
  }

  // Ready data URL, then the browser reports that the image itself cannot be decoded.
  resetClientIconCacheForTests();
  setClientIconRefresh(() => {});
  mockImageFetch([]);
  try {
    const target = client();
    clientAvatarMarkup(target);
    await tick();
    assert.match(clientAvatarMarkup(target), /<img class="client-avatar-img"/);

    let replaced = null;
    const holder = {
      innerHTML: "",
      firstElementChild: { nodeName: "svg", kind: "fallback" },
    };
    const img = {
      dataset: { clientIcon: target.id, iconKey: target.iconKey, iconSize: "24" },
      ownerDocument: { createElement: () => holder },
      replaceWith: (node) => {
        replaced = node;
      },
    };
    assert.equal(handleClientIconError(img), true);
    assert.equal(replaced?.kind, "fallback");
    assert.match(holder.innerHTML, /<svg/);
    assert.doesNotMatch(clientAvatarMarkup(target), /<img/);
    assert.equal(handleClientIconError({ dataset: {} }), false);
  } finally {
    restoreFetch();
  }
});

const BASE_SETTINGS = {
  usageMode: "effective",
  models: [],
  channels: [],
  pricing: { defaultCacheMultiplier: 0.1, models: {} },
  roles: { oracle: { queue: [] }, hephaestus: { queue: [] } },
  smartStrategies: [],
  activeStrategyId: "",
};

const baseState = () => ({
  clients: [{
    id: "cli_icon_test",
    label: "Acme Cursor",
    iconKey: "cursor",
    connected: true,
    customName: "",
    lastSeenAt: new Date().toISOString(),
    totalCalls: 3,
    hasClientIcon: true,
  }],
  engines: {},
  cliSubModels: {},
  dshModels: [],
  codexModels: [],
  settings: BASE_SETTINGS,
  telemetry: { recent: [], byDay: [] },
  perf: { recent: [] },
  recentJobs: [],
});

test("both consumers render the fetched avatar (upstreams row + observability chain)", TIMEOUT, async () => {
  globalThis.window = {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  const { renderClientsPage } = await import("../src/desktop-ui/pages/upstreams/upstreams-view.js");
  resetClientIconCacheForTests();
  setClientIconRefresh(() => {});
  mockImageFetch([]);
  try {
    ui.obsRange = "today";
    ui.obsCustom = { from: "", to: "" };
    ui.obsHeatMode = "tokens";
    ui.clientSearch = "";
    ui.creatingClient = false;
    ui.showDisabled = true;
    setState(baseState());

    // First render starts the fetch and keeps the SVG brand mark.
    assert.doesNotMatch(renderClientsPage(), /<img class="client-avatar-img"/);
    await tick();
    const upstreams = renderClientsPage();
    assert.match(upstreams, /<span class="client-avatar"><img class="client-avatar-img"/);
    assert.doesNotMatch(upstreams, /<span class="client-avatar"><svg/);

    const observability = renderObservabilityPage();
    assert.match(observability, /<span class="obs-flow-avatar"><img class="client-avatar-img"/);
  } finally {
    restoreFetch();
  }
});
