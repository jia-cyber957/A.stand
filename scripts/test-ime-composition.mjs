import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

// ---- minimal DOM stubs (no browser, no daemon) ----
function fakeDoc() {
  const listeners = {};
  return {
    activeElement: null,
    listeners,
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    dispatch(type, event = {}) {
      const ev = { type, ...event };
      for (const fn of [...(listeners[type] || [])]) fn(ev);
      return ev;
    },
  };
}

function fakeInput({ focusKey = "field-1", value = "ni", start = 1, end = 2, direction = "forward" } = {}) {
  return {
    dataset: { focusKey },
    value,
    checked: false,
    selectionStart: start,
    selectionEnd: end,
    selectionDirection: direction,
    isConnected: true,
    focusCalls: 0,
    selectionCalls: [],
    focus() { this.focusCalls++; doc.activeElement = this; },
    setSelectionRange(s, e, d) { this.selectionCalls.push([s, e, d]); this.selectionStart = s; this.selectionEnd = e; if (d) this.selectionDirection = d; },
    contains(other) { return other === this; },
  };
}

const doc = fakeDoc();
globalThis.document = doc;

// ui-runtime reads window/location at module eval; install stubs before importing it.
let rafQueue = [];
globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener() {} }),
  location: { protocol: "http:", hostname: "127.0.0.1", href: "http://127.0.0.1:3426/" },
};
globalThis.location = globalThis.window.location;
globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
function flushRaf() { const q = rafQueue; rafQueue = []; for (const cb of q) cb(); }

const domState = await import("../src/desktop-ui/core/dom-state.js");
const { createPartitionRenderer } = await import("../src/desktop-ui/core/partition-render.js");
const uiRuntime = await import("../src/desktop-ui/core/ui-runtime.js");
const uiState = await import("../src/desktop-ui/core/ui-state.js");

function fakeZoneHosts() {
  const hosts = {};
  for (const zone of ["sidebar", "topbar", "page", "modal", "toast"]) {
    hosts[zone] = {
      dataset: {},
      html: "",
      child: null,
      contains(el) { return el != null && (el === this || el === this.child); },
      set innerHTML(v) { this.html = v; if (v !== "keep-child") this.child = null; },
      get innerHTML() { return this.html; },
    };
  }
  const root = {
    dataset: {},
    html: "",
    set innerHTML(v) { this.html = v; },
    get innerHTML() { return this.html; },
    querySelector(sel) {
      const m = /data-zone="([^"]+)"/.exec(sel);
      return m ? hosts[m[1]] : null;
    },
    contains(el) { return Object.values(hosts).some((h) => h.contains(el)); },
  };
  return { root, hosts };
}

test("IME composition tracking: start/update keep composing, end flushes once, detached element cannot stick", { timeout: 5000 }, () => {
  let idleCalls = 0;
  const off = domState.installCompositionTracking(doc, () => { idleCalls++; });
  const input = fakeInput();
  doc.activeElement = input;
  assert.equal(domState.isComposing(), false);
  doc.dispatch("compositionstart", { target: input });
  assert.equal(domState.isComposing(), true);
  doc.dispatch("compositionupdate", { target: input, data: "n" });
  assert.equal(domState.isComposing(), true);
  assert.equal(idleCalls, 0);
  doc.dispatch("compositionend", { target: input, data: "你" });
  assert.equal(domState.isComposing(), false);
  assert.equal(idleCalls, 1, "idle handler fires exactly once on compositionend");
  doc.dispatch("compositionend", { target: input });
  assert.equal(idleCalls, 1, "spurious compositionend does not re-flush");

  // Element ripped out of the DOM without compositionend must not wedge the guard forever.
  const orphan = fakeInput({ focusKey: "orphan" });
  domState.trackCompositionStart(orphan);
  assert.equal(domState.isComposing(), true);
  orphan.isConnected = false;
  assert.equal(domState.isComposing(), false, "disconnected composing element is pruned, not stuck");
  off();
});

test("restoreFocus: element still in DOM is not re-focused and selection is not moved", { timeout: 5000 }, () => {
  const input = fakeInput({ start: 1, end: 3 });
  doc.activeElement = input;
  const root = { contains: (el) => el === input, querySelector: () => input };
  const captured = domState.captureFocus();
  assert.equal(captured.key, "field-1");
  assert.equal(captured.selectionStart, 1);
  assert.equal(captured.selectionEnd, 3);
  const restored = domState.restoreFocus(root, captured);
  assert.equal(restored, false);
  assert.equal(input.focusCalls, 0, "no duplicate focus() on the still-attached element");
  assert.deepEqual(input.selectionCalls, [], "selection range untouched while element survives");
});

test("restoreFocus: replaced element with same key is re-focused once with full selection restored", { timeout: 5000 }, () => {
  const old = fakeInput({ value: "你好", start: 1, end: 2 });
  doc.activeElement = old;
  const captured = domState.captureFocus();
  // Zone re-render replaced the node: a fresh element carries the same focus key.
  const fresh = fakeInput({ value: "你好", start: 0, end: 0 });
  doc.activeElement = null;
  const root = {
    contains: (el) => el === fresh,
    querySelector(sel) { return sel.includes("field-1") ? fresh : null; },
  };
  const restored = domState.restoreFocus(root, captured);
  assert.equal(restored, true);
  assert.equal(fresh.focusCalls, 1);
  assert.deepEqual(fresh.selectionCalls, [[1, 2, "forward"]], "range selection (start/end/direction), not a collapsed caret");
  // Draft value is rendered from the draft model, never resurrected from the dead node:
  assert.equal(fresh.value, "你好");
});

test("restoreFocus: no focus key means no focus steal", { timeout: 5000 }, () => {
  const bare = fakeInput({ focusKey: undefined });
  bare.dataset = {};
  doc.activeElement = bare;
  const captured = domState.captureFocus();
  assert.equal(captured.key, null);
  assert.equal(domState.restoreFocus({ contains: () => true, querySelector: () => bare }, captured), false);
  assert.equal(bare.focusCalls, 0);
});

test("partition render defers the zone holding the composing input and retries after compositionend", { timeout: 5000 }, () => {
  const { root, hosts } = fakeZoneHosts();
  const renderer = createPartitionRenderer();
  const next = (pageHtml) => ({
    shell: "<shell/>",
    shellSignature: "s1",
    zones: { sidebar: "SB1", topbar: "TB", page: pageHtml, modal: "", toast: "" },
  });
  let patched = renderer.patch(root, next("P1"));
  assert.deepEqual(patched.sort(), ["modal", "page", "sidebar", "toast", "topbar"]);

  const input = fakeInput();
  hosts.page.child = input;
  domState.trackCompositionStart(input);
  patched = renderer.patch(root, next("P2-newer"), (zone, host, html) => { host.innerHTML = html; });
  assert.deepEqual(patched, [], "composing zone is skipped entirely while IME is active");
  assert.equal(hosts.page.innerHTML, "P1", "live input node survives the SSE-driven render");

  domState.trackCompositionEnd(input);
  patched = renderer.patch(root, next("P2-newer"), (zone, host, html) => { host.innerHTML = html; });
  assert.deepEqual(patched, ["page"], "deferred zone catches up exactly once after compositionend");
  assert.equal(hosts.page.innerHTML, "P2-newer");

  // Identical snapshot again: zero zones touched.
  patched = renderer.patch(root, next("P2-newer"));
  assert.deepEqual(patched, []);
});

test("partition render defers a shell rebuild while composing (sidebar toggle cannot destroy the input)", { timeout: 5000 }, () => {
  const { root, hosts } = fakeZoneHosts();
  const renderer = createPartitionRenderer();
  const base = { shell: "<shell-1/>", shellSignature: "s1", zones: { sidebar: "SB", topbar: "", page: "P", modal: "", toast: "" } };
  renderer.patch(root, base);
  const input = fakeInput();
  hosts.page.child = input;
  domState.trackCompositionStart(input);
  renderer.patch(root, { ...base, shell: "<shell-2/>", shellSignature: "s2" });
  assert.equal(root.innerHTML, "<shell-1/>", "shell signature change is deferred during composition");
  assert.equal(root.dataset.shellSignature, "s1");
  domState.trackCompositionEnd(input);
  renderer.patch(root, { ...base, shell: "<shell-2/>", shellSignature: "s2" });
  assert.equal(root.innerHTML, "<shell-2/>", "shell rebuild happens after composition ends");
});

test("ui-runtime renders unrelated zones during composition and flushes the composing zone once on compositionend", { timeout: 5000 }, () => {
  const { root, hosts } = fakeZoneHosts();
  const renderer = createPartitionRenderer();
  let renders = 0;
  let writes = [];
  let pageHtml = "P1";
  let sidebarHtml = "SB1";
  uiRuntime.configureRuntime({
    render: () => {
      renders++;
      renderer.patch(root, {
        shell: "<shell/>", shellSignature: "s1",
        zones: { sidebar: sidebarHtml, topbar: "TB", page: pageHtml, modal: "", toast: "" },
      }, (zone, host, html) => { writes.push(zone); host.innerHTML = html; });
    },
    onActivityState: () => {},
    resetExtensions: () => {},
    onQuotasUpdated: () => {},
    onDomainsChanged: () => {},
  });
  uiRuntime.scheduleRender();
  flushRaf();
  assert.equal(hosts.page.innerHTML, "P1");
  assert.equal(hosts.sidebar.innerHTML, "SB1");
  writes = [];

  const input = fakeInput({ focusKey: "runtime-field", value: "ni", start: 1, end: 2, direction: "forward" });
  hosts.page.child = input;
  doc.activeElement = input;
  doc.dispatch("compositionstart", { target: input });
  try {
    // SSE/state refresh lands mid-composition: sidebar moves on, page would be
    // structurally replaced. Unrelated zones must update NOW; the composing
    // zone (node, value, selection, focus) must survive untouched.
    sidebarHtml = "SB2-live";
    pageHtml = "P2-deferred";
    uiRuntime.scheduleRender();
    uiRuntime.scheduleRender();
    uiRuntime.scheduleRender();
    flushRaf();
    assert.equal(renders, 2, "render reaches the DOM during composition (no global freeze)");
    assert.equal(hosts.sidebar.innerHTML, "SB2-live", "unrelated sidebar zone updates live during composition");
    assert.equal(hosts.page.innerHTML, "P1", "composing page zone is not replaced during composition");
    assert.equal(hosts.page.child, input, "composing node identity preserved");
    assert.equal(input.value, "ni");
    assert.equal(input.selectionStart, 1);
    assert.equal(input.selectionEnd, 2);
    assert.equal(input.selectionDirection, "forward");
    assert.equal(input.focusCalls, 0, "surviving element is never re-focused");
    assert.equal(writes.filter((z) => z === "page").length, 0, "page zone write suppressed while composing");

    // A second live update still flows to unrelated zones; page keeps the
    // latest pending HTML instead of the intermediate one.
    sidebarHtml = "SB3-live";
    pageHtml = "P3-latest";
    doc.dispatch("compositionupdate", { target: input, data: "n" });
    uiRuntime.scheduleRender();
    flushRaf();
    assert.equal(hosts.sidebar.innerHTML, "SB3-live", "unrelated zone keeps updating during composition");
    assert.equal(hosts.page.innerHTML, "P1", "composing zone still untouched after compositionupdate");
  } finally {
    doc.dispatch("compositionend", { target: input, data: "你" });
  }
  flushRaf();
  assert.equal(hosts.page.innerHTML, "P3-latest", "composing zone catches up exactly once after compositionend, with the latest HTML");
  assert.equal(writes.filter((z) => z === "page").length, 1, "structural replacement happens once, after composition ends");
  assert.equal(input.focusCalls, 0);
  // Normal typing afterwards renders immediately again.
  const rendersAfterEnd = renders;
  uiRuntime.scheduleRender();
  flushRaf();
  assert.equal(renders, rendersAfterEnd + 1, "post-composition renders are immediate again");
});

test("ui-runtime: a render queued just before compositionstart still defers the composing zone and flushes on end", { timeout: 5000 }, () => {
  const { root, hosts } = fakeZoneHosts();
  const renderer = createPartitionRenderer();
  let pageHtml = "P1";
  let sidebarHtml = "SB1";
  uiRuntime.configureRuntime({
    render: () => {
      renderer.patch(root, {
        shell: "<shell/>", shellSignature: "s1",
        zones: { sidebar: sidebarHtml, topbar: "TB", page: pageHtml, modal: "", toast: "" },
      }, (zone, host, html) => { host.innerHTML = html; });
    },
    onActivityState: () => {},
    resetExtensions: () => {},
    onQuotasUpdated: () => {},
    onDomainsChanged: () => {},
  });
  uiRuntime.scheduleRender();
  flushRaf();
  const input = fakeInput({ focusKey: "race-field", value: "a", start: 1, end: 1 });
  hosts.page.child = input;
  doc.activeElement = input;
  // Queue the render first, THEN composition begins before the frame fires.
  sidebarHtml = "SB-race";
  pageHtml = "P-race";
  uiRuntime.scheduleRender();
  doc.dispatch("compositionstart", { target: input });
  try {
    flushRaf();
    assert.equal(hosts.sidebar.innerHTML, "SB-race", "queued frame still updates unrelated zones");
    assert.equal(hosts.page.innerHTML, "P1", "queued frame must not replace the now-composing zone");
    assert.equal(hosts.page.child, input);
  } finally {
    doc.dispatch("compositionend", { target: input, data: "好" });
  }
  flushRaf();
  assert.equal(hosts.page.innerHTML, "P-race", "deferred zone flushes after compositionend even when queued before it started");
});

test("ui-runtime always applies refresh payloads: same-version different data and forced probes enter state", { timeout: 5000 }, async () => {
  let renders = 0;
  uiRuntime.configureRuntime({
    render: () => { renders++; },
    onActivityState: () => {},
    resetExtensions: () => {},
    onQuotasUpdated: () => {},
    onDomainsChanged: () => {},
  });
  const v1 = { jobs: 3, quotas: 1, settings: 0, clients: 0, extensions: 0, cli_install: 0, plugins: 0 };
  const payload = (versions, title) => ({ settings: { lang: "zh" }, domainVersions: versions, clients: [{ id: "c1", title }] });
  const first = payload(v1, "first");
  uiRuntime.applyPayload(first);
  flushRaf();
  assert.equal(renders, 1);
  assert.equal(uiState.state, first);

  // Same versions, different content (time-varying quota/task/telemetry,
  // forced detect / fetchRateLimits probes): domainVersions alone cannot
  // prove the payload identical, so the refresh MUST enter state. Identical
  // DOM output is suppressed downstream by the partition signatures.
  globalThis.fetch = async (url) => {
    const forced = String(url).includes("forceDetect=1") || String(url).includes("fetchRateLimits=1");
    return { ok: true, status: 200, headers:new Headers(), json: async () => payload({ ...v1 }, forced ? "forced-probe" : "same-version-newer") };
  };
  await uiRuntime.refreshState({ silent: true });
  flushRaf();
  assert.equal(renders, 2, "same-version refresh with new content still applies and renders");
  assert.equal(uiState.state.clients[0].title, "same-version-newer");

  await uiRuntime.refreshState({ silent: true, forceDetect: true });
  flushRaf();
  assert.equal(renders, 3, "forceDetect refresh applies");
  assert.equal(uiState.state.clients[0].title, "forced-probe", "forced detect result is not discarded by version dedupe");

  await uiRuntime.refreshState({ silent: true, fetchRateLimits: true });
  flushRaf();
  assert.equal(renders, 4, "fetchRateLimits refresh applies");
  assert.equal(uiState.state.clients[0].title, "forced-probe");

  // Mutation responses always apply immediately, even at the same versions:
  // their embedded state is snapshotted before the broadcast throttle bumps.
  uiRuntime.applyPayload(payload({ ...v1 }, "mutation-response"));
  flushRaf();
  assert.equal(renders, 5, "applyPayload (mutation response) is never deduped");
  assert.equal(uiState.state.clients[0].title, "mutation-response");
  const appliedAfterMutation = uiState.state;

  // A bumped version via refresh is a real change and must render.
  globalThis.fetch = async () => ({ ok: true, status: 200, headers:new Headers(), json: async () => payload({ ...v1, jobs: 4 }, "second") });
  await uiRuntime.refreshState({ silent: true });
  flushRaf();
  assert.equal(renders, 6);
  assert.notEqual(uiState.state, appliedAfterMutation);

  // Legacy payloads without domainVersions always apply (existing mocks/tests rely on this).
  uiRuntime.applyPayload({ settings: { lang: "en" } });
  flushRaf();
  assert.equal(renders, 7);
  console.log("snapshot renders: first=1 sameVersionRefresh=+1 forceDetect=+1 fetchRateLimits=+1 mutation=+1 bumped=+1 legacy=+1 (DOM patch suppression is by partition signature)");
});

test("ui-runtime dedupes repeated SSE ticks and repeated /api/state fetches (counted)", { timeout: 15000 }, async () => {
  let renders = 0;
  let fetches = 0;
  let domainCalls = 0;
  uiRuntime.configureRuntime({
    render: () => { renders++; },
    onActivityState: () => {},
    resetExtensions: () => {},
    onQuotasUpdated: () => {},
    onDomainsChanged: () => { domainCalls++; },
  });
  globalThis.sessionStorage = { getItem: () => "test-token", setItem() {} };
  uiRuntime.initializeUiToken();
  assert.equal(uiRuntime.hasUiToken(), true);
  const versions = { jobs: 9, quotas: 2, settings: 0, clients: 0, extensions: 0, cli_install: 0, plugins: 0 };
  globalThis.fetch = async () => {
    fetches++;
    return { ok: true, status: 200, headers:new Headers(), json: async () => ({ settings: { lang: "zh" }, domainVersions: { ...versions } }) };
  };

  class FakeEventSource {
    static instances = [];
    constructor(url) { this.url = url; this.readyState = 1; this.listeners = {}; FakeEventSource.instances.push(this); }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    close() {}
    emit(type, data = {}) { this.listeners[type]?.({ data: JSON.stringify(data) }); }
  }
  globalThis.EventSource = FakeEventSource;
  uiRuntime.connectEvents();
  const source = FakeEventSource.instances.at(-1);
  assert.ok(source, "EventSource opened with the ui token");

  // First tick (jobs@9) -> one debounced /api/state fetch -> one render.
  source.emit("state_changed", { domains: ["jobs"], domainVersions: { jobs: 9 }, reasons: ["job_status"] });
  await delay(320);
  flushRaf();
  assert.equal(fetches, 1, "first SSE tick fetches /api/state once");
  assert.equal(renders, 1);

  // Replayed tick with the same version: since #54, no duplicate domain notifications, fetch or render.
  const domainCallsAfterFirst = domainCalls;
  source.emit("state_changed", { domains: ["jobs"], domainVersions: { jobs: 9 }, reasons: ["job_status"] });
  await delay(320);
  flushRaf();
  assert.equal(domainCalls, domainCallsAfterFirst, "a duplicate version must not re-run quota or domain handlers");
  assert.equal(fetches, 1, "duplicate-version SSE tick causes zero extra /api/state fetches");
  assert.equal(renders, 1, "duplicate-version SSE tick causes zero renders");

  // A genuinely newer version fetches and renders again.
  versions.jobs = 10;
  source.emit("state_changed", { domains: ["jobs"], domainVersions: { jobs: 10 }, reasons: ["job_status"] });
  await delay(320);
  flushRaf();
  assert.equal(fetches, 2);
  assert.equal(renders, 2);

  // Explicit refresh (reconnect resync / visibility regain) always fetches
  // and always applies — a same-version payload may still carry newer
  // time-varying data. The partition signature suppresses the DOM patch if
  // the rendered output is truly identical (covered by the partition tests).
  await uiRuntime.refreshState({ silent: true });
  flushRaf();
  assert.equal(fetches, 3, "explicit refresh still fetches /api/state (reconnect safety)");
  assert.equal(renders, 3, "explicit refresh applies its payload");
  console.log(`SSE+refresh metrics: fetches=${fetches} renders=${renders} duplicateTickFetches=0 duplicateTickRenders=0 explicitRefreshRenders=+1`);
});

test("daemon restart/reconnect: colliding versions apply the new epoch and a late in-flight response cannot win", { timeout: 15000 }, async () => {
  let renders = 0;
  let fetches = 0;
  uiRuntime.configureRuntime({
    render: () => { renders++; },
    onActivityState: () => {},
    resetExtensions: () => {},
    onQuotasUpdated: () => {},
    onDomainsChanged: () => {},
  });
  const zero = { jobs: 0, quotas: 0, settings: 0, clients: 0, extensions: 0, cli_install: 0, plugins: 0 };
  const payloadFor = (startedAt, title) => ({
    settings: { lang: "zh" },
    domainVersions: { ...zero },
    daemon: { startedAt },
    clients: [{ id: "c1", title }],
  });
  let mode = "epochA";
  let resolveStale = null;
  globalThis.fetch = async () => {
    fetches++;
    if (mode === "stale-pending") {
      return new Promise((resolve) => {
        resolveStale = () => resolve({ ok: true, status: 200, headers:new Headers(), json: async () => payloadFor("epoch-A", "stale-in-flight") });
      });
    }
    return { ok: true, status: 200, headers:new Headers(), json: async () => payloadFor("epoch-B", "epoch-B-fresh") };
  };

  class FakeEventSource2 {
    static instances = [];
    constructor() { this.readyState = 1; this.listeners = {}; FakeEventSource2.instances.push(this); }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    close() {}
    emit(type, data = {}) { this.listeners[type]?.({ data: JSON.stringify(data) }); }
  }
  globalThis.EventSource = FakeEventSource2;

  // Epoch A state with all-zero versions is applied and becomes the SSE anchor.
  uiRuntime.applyPayload(payloadFor("epoch-A", "epoch-A"));
  flushRaf();
  const rendersAfterA = renders;

  // A refresh starts on the old connection and stays in flight...
  mode = "stale-pending";
  const staleRefresh = uiRuntime.refreshState({ silent: true });
  await delay(10);
  assert.ok(resolveStale, "stale fetch is in flight");

  // ...the daemon restarts: a NEW connection is opened. Its open handler
  // resyncs (reconnect path) and fetches epoch-B state whose versions
  // collide with the epoch-A anchor (all zero).
  mode = "epochB";
  uiRuntime.connectEvents();
  const sourceB = FakeEventSource2.instances.at(-1);
  sourceB.emit("open");
  await delay(20);
  flushRaf();
  assert.equal(uiState.state.clients[0].title, "epoch-B-fresh", "colliding all-zero versions from the new epoch still apply");

  // The late epoch-A response now resolves: it must NOT overwrite epoch-B.
  const rendersBeforeStale = renders;
  resolveStale();
  await staleRefresh;
  flushRaf();
  assert.equal(uiState.state.clients[0].title, "epoch-B-fresh", "late in-flight response from the previous connection is discarded");
  assert.equal(renders, rendersBeforeStale, "discarded stale response causes no render");
  assert.ok(renders > rendersAfterA, "epoch-B resync rendered");

  // On the new connection the duplicate tick is suppressible again: the
  // anchor now belongs to epoch B, so a replayed all-zero tick fetches 0.
  const fetchesBeforeTick = fetches;
  sourceB.emit("state_changed", { domains: ["jobs"], domainVersions: { jobs: 0 }, reasons: ["job_status"] });
  await delay(320);
  assert.equal(fetches, fetchesBeforeTick, "duplicate tick on the new connection is still suppressed pre-fetch");
  console.log(`epoch metrics: fetches=${fetches} renders=${renders} staleDiscarded=1 collidingApply=1 duplicateTickFetches=0`);
});
