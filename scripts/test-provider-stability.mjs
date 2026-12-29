import assert from "node:assert/strict";
import { test } from "node:test";
import { createQuotaRefresh } from "../src/desktop-ui/core/quota-refresh.js";
import { patchKeyedPage } from "../src/desktop-ui/core/partition-render.js";
import { providerRoster, quotaAuthorities, quotaAuthorityChanged } from "../src/desktop-ui/core/quota-authority.js";

const base = "http://127.0.0.1:3426/";
globalThis.window = { matchMedia: () => ({ matches: false }), addEventListener() {}, location: new URL(base) };
globalThis.document = { addEventListener() {}, querySelector: () => null };
globalThis.location = new URL(base);
globalThis.localStorage = { getItem: () => null, setItem() {} };
const { setState, ui } = await import("../src/desktop-ui/core/ui-state.js");
const { renderProvidersPage } = await import("../src/desktop-ui/pages/providers/providers-view.js");
const { createSseConnection } = await import("../src/desktop-ui/core/sse-connection.js");

const row = (id, mode, profileId = "default") => ({ provider: id, engineId: id, profileId, displayMode: mode,
  windows: mode === "none" ? [] : [mode === "value_only" ? { remaining: 2.5, unit: "USD" } : { remainingPercent: 70 }] });
const baseState = () => ({
  engines: Object.fromEntries(["amp", "qoder", "qoder-cn", "doubao", "opencode"]
    .map((id) => [id, { installed: true, status: "ready" }])),
  cliAccounts: {
    amp: { loggedIn: true, accountFingerprint: "first" },
    "qoder-cn": { loggedIn: true },
    qoder: { loggedIn: true },
    doubao: { loggedIn: true },
    opencode: { loggedIn: false, noAuthRequired: true },
  },
  cliAccountProfiles: {},
  cliDefaultAccountUnbound: {},
  cliSubModels: {
    "qoder-cn": [{ id: "cli:qoder-cn:test", modelName: "test" }],
    qoder: [{ id: "cli:qoder:test", modelName: "test" }],
    doubao: [{ id: "cli:doubao:test", modelName: "test" }],
  },
  settings: { lang: "en", roles: {} },
});
const grid = (html, key) => {
  const match = html.match(new RegExp('data-pv-node="grid:' + key + '">(.*?)</article>\\s*</div>', "s"));
  return match ? [...match[1].matchAll(/data-pv-node="card:([^"]+)"/g)].map((m) => m[1]) : [];
};
const firstRows = [row("amp", "value_only"), row("qoder", "single_ring"), row("qoder-cn", "single_ring"), row("doubao", "none")];

test("existing signed provider card order and bands survive all provider quota misses and model discovery", () => {
  const state = baseState();
  setState(state);
  ui.quotaItems = firstRows;
  let html = renderProvidersPage();
  assert.deepEqual(grid(html, "signed-with-quota"), ["qoder-cn", "qoder", "amp"]);
  assert.deepEqual(grid(html, "signed-without-quota"), ["doubao", "opencode"]);
  state.cliSubModels["qoder-cn"] = [];
  for (const missing of ["amp", "qoder", "qoder-cn"]) {
    ui.quotaItems = firstRows.filter((item) => item.engineId !== missing);
    html = renderProvidersPage();
    assert.deepEqual(grid(html, "signed-with-quota"), ["qoder-cn", "qoder", "amp"], missing);
    assert.deepEqual(grid(html, "signed-without-quota"), ["doubao", "opencode"], missing);
  }
  ui.quotaItems = firstRows;
  html = renderProvidersPage();
  assert.deepEqual(grid(html, "signed-with-quota"), ["qoder-cn", "qoder", "amp"]);
});

test("a real login, unbind or role queue update changes group; quota alone cannot fake membership", () => {
  const state = baseState();
  setState(state);
  state.cliDefaultAccountUnbound.doubao = true;
  ui.quotaItems = firstRows.map((item) => ({ ...item, inQueue: true }));
  state.settings.roles.oracle = { queue: ["cli:doubao:test", "cli:qoder:test"] };
  let html = renderProvidersPage();
  assert.deepEqual(grid(html, "signed-out"), ["doubao"]);
  assert.deepEqual(grid(html, "queue"), ["qoder"]);
  state.cliDefaultAccountUnbound.doubao = false;
  html = renderProvidersPage();
  assert.deepEqual(grid(html, "queue"), ["doubao", "qoder"]);
  delete state.settings.roles.oracle;
  html = renderProvidersPage();
  assert.deepEqual(grid(html, "queue"), []);
  assert.ok(grid(html, "signed-without-quota").includes("opencode"));
});

test("a queued DSH channel needs no official login, counts each enabled model once and shows its own balance", () => {
  const state = baseState();
  const id = "deepseek-harness";
  state.engines[id] = { installed: true };
  state.settings.channels = [
    { id: "api", enabled: true, models: [{ id: "custom-a" }, { id: "custom-b" }] },
    { id: "disabled", enabled: false, models: [{ id: "custom-c" }] },
  ];
  state.dshModels = [
    { id: "dsh:p:m", channelId: "dsh:p", isDefault: true },
    { id: "dsh:a:m", channelId: "dsh:a", authType: "account" },
  ];
  state.dshChannels = [{ id: "dsh:p", models: [{ id: "dsh:p:m" }] }];
  state.settings.roles.oracle = { queue: ["slot:default:-:custom-a", "custom-c"] };
  state.settings.roles.hephaestus = { queue: ["custom-a", "dsh:p:m"] };
  setState(state);
  ui.quotaItems = [{ engineId: id, channelId: "api", profileId: "api", displayMode: "value_only",
    accountLabel: "vault@example.com", valueText: "¥42.8", windows: [{ remaining: 42.8, unit: "CNY" }] }];
  const html = renderProvidersPage();
  assert.deepEqual(grid(html, "queue"), [id]);
  const card = html.split('data-pv-node="card:deepseek-harness"')[1].split("</article>")[0];
  assert.match(card, /4 models/);
  assert.match(card, /2 queued via API/);
  assert.match(card, /¥42.8/);
  assert.doesNotMatch(card, /qw-circle|qw-track|data-pv-drag/);
  state.settings.roles = { oracle: { queue: ["custom-c", "via:codex:custom-a"] } };
  state.cliAccounts[id] = { loggedIn: true };
  assert.deepEqual(grid(renderProvidersPage(), "queue"), []);
});

test("signed providers without readings have one clean row, including in the queue", () => {
  const state = baseState();
  state.settings.roles.oracle = { queue: ["cli:opencode:test"] };
  state.cliAccountProfiles.doubao = [{ id: "default" }, { id: "backup", loggedIn: true }];
  setState(state);
  ui.quotaItems = [{ engineId: "amp", displayMode: "value_only", valueText: "$2.50" }];
  const html = renderProvidersPage();
  assert.match(html, /Signed in · No Quota API/);
  assert.match(html, /2 accounts/);
  for (const id of ["opencode", "doubao"]) {
    const card = html.split(`data-pv-node="card:${id}"`)[1].split("</article>")[0];
    assert.match(card, /data-quota="no"/);
    assert.doesNotMatch(card, /qw-circle|qw-initial|pv-account-row|pv-source-badge/);
  }
});

test("account authority ignores labels/order; new backup preserves old default; switch and unbind change authority", () => {
  const state = baseState();
  const previous = quotaAuthorities(state);
  state.cliAccountProfiles.amp = [
    { id: "profile-fixture", loggedIn: false, label: "Backup" },
    { id: "default", loggedIn: true, note: "Custom display" },
  ];
  const withBackup = quotaAuthorities(state);
  assert.equal(quotaAuthorityChanged(previous, withBackup, "amp", "default"), false);
  assert.equal(quotaAuthorityChanged(previous, withBackup, "amp", "profile-fixture"), true);
  const roster = providerRoster(withBackup, "amp");
  state.cliAccountProfiles.amp.reverse();
  state.cliAccountProfiles.amp[0].note = "New name";
  assert.equal(providerRoster(quotaAuthorities(state), "amp"), roster);
  state.cliAccounts.amp.accountFingerprint = "second";
  assert.equal(quotaAuthorityChanged(withBackup, quotaAuthorities(state), "amp", "default"), true);
  state.cliDefaultAccountUnbound.amp = true;
  assert.equal(quotaAuthorities(state).get("amp").has("default"), false);
});

const tick = () => new Promise((resolve) => setImmediate(resolve));
const quotaFixture = () => {
  const requests = [];
  const accepted = [];
  const errors = [];
  let epoch = 0;
  const cycle = createQuotaRefresh({
    read: () => new Promise((resolve, reject) => requests.push({ resolve, reject })),
    epoch: () => epoch,
    apply: (items) => accepted.push(items),
    onError: (error) => errors.push(error.message),
    onLoading: () => {},
  });
  return { requests, accepted, errors, cycle, bumpEpoch() { epoch++; } };
};

test("SSE during a quota read raises its version floor and fires one trailing read", async () => {
  const { requests, accepted, cycle } = quotaFixture();
  const start = cycle.request(3);
  await tick();
  assert.equal(cycle.request(4), start);
  cycle.request(5);
  cycle.request(5);
  assert.equal(requests.length, 1);
  requests[0].resolve({ quotaVersion: 3, items: [] });
  await tick();
  assert.equal(accepted.length, 0);
  assert.equal(requests.length, 2);
  requests[1].resolve({ quotaVersion: 5, items: firstRows });
  await start;
  assert.deepEqual(accepted, [firstRows]);
});

test("invalid payloads, failed requests and old epochs cannot replace a good quota snapshot", async () => {
  const { requests, accepted, errors, cycle, bumpEpoch } = quotaFixture();
  let run = cycle.request();
  await tick();
  requests[0].resolve({ quotaVersion: 12, items: firstRows });
  await run;
  run = cycle.request();
  await tick();
  requests[1].resolve({ quotaVersion: 11, items: [] });
  await run;
  run = cycle.request();
  await tick();
  requests[2].resolve({ quotaVersion: 13 });
  await run;
  run = cycle.request();
  await tick();
  requests[3].reject(new Error("offline"));
  await run;
  assert.deepEqual(accepted, [firstRows]);
  assert.deepEqual(errors, ["Invalid quota snapshot", "offline"]);
  const old = cycle.request();
  await tick();
  bumpEpoch();
  const current = cycle.request();
  await tick();
  requests[5].resolve({ quotaVersion: 0, items: [] });
  await current;
  requests[4].resolve({ quotaVersion: 99, items: firstRows });
  await old;
  assert.deepEqual(accepted, [firstRows, []]);
});

test("a bound account change discards an old response even at a newer daemon revision", async () => {
  const { requests, accepted, cycle } = quotaFixture();
  const old = cycle.request();
  await tick();
  cycle.invalidate();
  cycle.request();
  requests[0].resolve({ quotaVersion: 100, items: firstRows });
  await tick();
  assert.deepEqual(accepted, []);
  requests[1].resolve({ quotaVersion: 100, items: [] });
  await old;
  assert.deepEqual(accepted, [[]]);
});

// Tiny DOM contract fixture: all moves, attributes, and content writes use the same API as the browser.
class FixtureNode {
  constructor(key, html, children = []) {
    this.localName = "div";
    this.children = [];
    this.attrs = new Map(key ? [["data-pv-node", key]] : []);
    this.moves = 0;
    this.html = html;
    for (const child of children) this.insertBefore(child, null);
  }
  get firstElementChild() { return this.children[0] || null; }
  get nextElementSibling() { return this.parent?.children[this.parent.children.indexOf(this) + 1] || null; }
  get attributes() { return [...this.attrs.entries()].map(([name, value]) => ({ name, value })); }
  get innerHTML() { return this.html; }
  set innerHTML(html) { for (const child of [...this.children]) child.remove(); this.html = html; }
  hasAttribute(key) { return this.attrs.has(key); }
  getAttribute(key) { return this.attrs.get(key) || null; }
  setAttribute(key, value) { this.attrs.set(key, value); }
  removeAttribute(key) { this.attrs.delete(key); }
  querySelectorAll() { return this.children.flatMap((node) => [node, ...node.querySelectorAll()]); }
  cloneNode() { const clone = new FixtureNode(null, ""); clone.attrs = new Map(this.attrs); return clone; }
  insertBefore(node, cursor) {
    if (node.parent) { node.moves++; node.remove(); }
    const index = cursor ? this.children.indexOf(cursor) : this.children.length;
    assert.ok(index >= 0);
    node.parent = this;
    this.children.splice(index, 0, node);
  }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
}

test("provider DOM reconciliation preserves grids, cards, order and siblings while patching one reading", () => {
  const construct = (balance, move = false) => {
    const amp = new FixtureNode("card:amp", balance);
    const qoder = new FixtureNode("card:qoder", "credits");
    const cn = new FixtureNode("card:qoder-cn", "plan");
    const first = new FixtureNode("grid:signed-with-quota", "", move ? [qoder, cn] : [amp, qoder, cn]);
    const second = new FixtureNode("grid:signed-out", "", move ? [amp] : []);
    return new FixtureNode("providers", "", [first, second]);
  };
  const root = construct("balance");
  const host = new FixtureNode(null, "", [root]);
  const [signed, signedOut] = root.children;
  const [amp, qoder, cn] = signed.children;
  let pending;
  host.ownerDocument = { createElement: () => ({ content: { firstElementChild: pending } }) };
  for (const balance of ["unavailable", "balance"]) {
    pending = construct(balance);
    patchKeyedPage(host, "unused parsed markup fixture", "providers");
    assert.deepEqual(root.children, [signed, signedOut]);
    assert.deepEqual(signed.children, [amp, qoder, cn]);
    assert.deepEqual([amp.moves, qoder.moves, cn.moves], [0, 0, 0]);
    assert.equal(amp.innerHTML, balance);
  }
  pending = construct("logged out", true);
  patchKeyedPage(host, "unused parsed markup fixture", "providers");
  assert.deepEqual(signed.children, [qoder, cn]);
  assert.equal(signedOut.firstElementChild, amp);
  assert.equal(amp.innerHTML, "logged out");
});

test("an old EventSource cannot raise current quota version or reset its epoch", () => {
  const sources = [];
  class Source {
    handlers = new Map();
    constructor() { sources.push(this); }
    addEventListener(name, fn) { this.handlers.set(name, fn); }
    close() {}
    emit(name, version) { this.handlers.get(name)?.({ data: JSON.stringify({ domainVersions: { quotas: version } }) }); }
  }
  const prev = globalThis.EventSource;
  globalThis.EventSource = Source;
  try {
    const updates = [];
    let epoch = 0;
    const wire = createSseConnection({
      apiBase: base, getUiToken: () => "fixture", resetConnectionAnchor: () => epoch++,
      getRuntime: () => ({ onQuotasUpdated: (v) => updates.push(v) }),
    });
    wire.connectEvents();
    wire.connectEvents();
    sources[0].emit("quotas_updated", 99);
    sources[0].emit("error", 99);
    sources[1].emit("quotas_updated", 3);
    assert.deepEqual(updates, [3]);
    assert.equal(epoch, 2);
  } finally {
    globalThis.EventSource = prev;
  }
});
