import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDaemonHttpServer } from '../src/daemon/http-server.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createSseWriter, SSE_HEARTBEAT } from '../src/daemon/sse-writer.mjs';
import { createSnapshotCache } from '../src/daemon/state-snapshot.mjs';
import { handleStateAndJobs } from '../src/daemon/routes/state-and-jobs.mjs';
import { readAccountMeta, writeAccountMeta } from '../src/core/cli-profiles/account-fields.mjs';
import { readDshConfigModels } from '../src/core/paths/dsh-config.mjs';
import { createStateHttpCache, versionsApplied } from '../src/desktop-ui/core/state-http-cache.js';
import { pageVersion } from '../src/desktop-ui/core/page-version.js';

await test('fixed state excludes history and telemetry; ETag changes immediately on mutation', { timeout: 10000 }, async () => {
  let enabled = true;
  let pause;
  let entered;
  const server = await createDaemonHttpServer({ port: 0,
    store: { dataDir: process.cwd() }, clientRegistry: { listPublic: () => [] },
    orchestrator: { getDashboardState: async () => {
      const captured = enabled;
      entered?.();
      await pause;
      return ({ settings: { enabled: captured },
      sessions: [{ sessionId: 'session-a' }], recentJobs: [{ jobId: 'job_a', prompt: 'SECRET BODY' }],
      telemetry: { byDay: Array(370).fill({}) },
      extensions: { items: [{ content: 'SECRET BODY' }], counts: { total: 1 } },
      activeJobs: [{ jobId: 'job_active', prompt: 'SECRET BODY', finalText: 'SECRET BODY', activities: [{ detail: 'SECRET BODY' }] }] });
    } },
  });
  const get = (etag) => fetch(`http://127.0.0.1:${server.port}/api/state`, {
    headers: { 'X-Astand-UI-Token': server.uiToken, ...(etag && { 'If-None-Match': etag }) }, signal: AbortSignal.timeout(2000),
  });
  try {
    const first = await get();
    const state = await first.json();
    for (const field of ['sessions', 'recentJobs', 'telemetry']) assert.ok(!(field in state), field);
    assert.ok(!JSON.stringify(state).includes('SECRET BODY'));
    const etag = first.headers.get('etag');
    assert.ok(etag);
    assert.equal((await get(etag)).status, 304);
    const denied = await fetch(`http://127.0.0.1:${server.port}/api/state`, {
      headers: { 'X-Astand-UI-Token': 'wrong', 'If-None-Match': etag }, signal: AbortSignal.timeout(2000),
    });
    assert.equal(denied.status, 401);
    enabled = false;
    server.broadcast('settings_changed');
    const next = await get(etag);
    assert.equal(next.status, 200);
    assert.notEqual(next.headers.get('etag'), etag);
    assert.equal((await next.json()).settings.enabled, false);
    enabled = true; server.broadcast('settings_changed');
    const again = await get(next.headers.get('etag'));
    assert.equal(again.status, 200);
    assert.equal((await again.json()).domainVersions.settings, 2, 'reads split a pending broadcast batch without losing later mutations');
    let release;
    pause = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    const racing = get(again.headers.get('etag'));
    await started;
    enabled = false; server.broadcast('settings_changed');
    release(); entered = null;
    const coherent = await racing;
    assert.equal(coherent.status, 200, 'a concurrent mutation must never produce a stale 304');
    assert.equal((await coherent.json()).settings.enabled, false);
  } finally { await server.close(); }
});

await test('lazy endpoints paginate summaries, retain full detail, enforce auth and expose 370 days', { timeout: 10000 }, async () => {
  const rows = Array.from({ length: 7 }, (_, i) => ({ sessionId: `session-${i}`, role: 'oracle', turns: 3,
    contextPct: 80, prompt: 'BODY', title: `row ${i}`, jobId: `job_${i}`, activities: [{ detail: 'BODY' }] }));
  const server = await createDaemonHttpServer({ port: 0,
    store: { dataDir: process.cwd(), listSessions: () => rows }, clientRegistry: { listPublic: () => [] },
    telemetry: { getSummary: limit => ({ byDay: Array.from({ length: 370 }, (_, i) => ({ date: i })), recent: rows.slice(0, limit) }) },
    orchestrator: { getDashboardState: async () => ({ settings: { enabled: true }, activeJobs: rows }),
      listRecentJobs: async limit => rows.slice(0, limit), getJobDetail: id => ({ ok: true, job: { jobId: id, prompt: 'BODY' } }),
      getPerfSummary: () => ({ total: 7, recent: rows }) },
  });
  const request = (resource, auth = true) => fetch(`http://127.0.0.1:${server.port}/api/${resource}`, {
    headers: auth ? { 'X-Astand-UI-Token': server.uiToken } : {}, signal: AbortSignal.timeout(2000),
  });
  try {
    for (const resource of ['sessions', 'jobs', 'telemetry', 'tray-summary']) assert.equal((await request(resource, false)).status, 401);
    for (const resource of ['sessions', 'jobs']) {
      const page = await (await request(`${resource}?limit=2&offset=3`)).json();
      assert.equal(page.limit, 2);
      assert.equal(page.offset, 3);
      assert.equal(page.hasMore, true);
      assert.equal(page.items.length, 2);
      assert.equal(page.items[0].title, 'row 3');
      assert.ok(!JSON.stringify(page).includes('BODY'));
      assert.equal((await (await request(`${resource}?limit=2&offset=6`)).json()).hasMore, false);
      assert.deepEqual((await (await request(`${resource}?offset=99`)).json()).items, []);
      const fallback = await (await request(`${resource}?limit=-1&offset=NaN`)).json();
      assert.equal(fallback.limit, 120); assert.equal(fallback.offset, 0);
    }
    assert.equal((await (await request('sessions?role=hephaestus&contextControls=1')).json()).total, 0);
    assert.equal((await (await request('jobs/job_3')).json()).job.prompt, 'BODY');
    const telemetry = await (await request('telemetry?limit=2')).json();
    assert.equal(telemetry.byDay.length, 370); assert.equal(telemetry.recent.length, 2);
    assert.equal(telemetry.perf.total, 7);
    const tray = await (await request('tray-summary')).json();
    assert.equal(tray.activeCount, 7); assert.equal(tray.activeJobs.length, 3);
    assert.equal(tray.settings.enabled, true); assert.deepEqual(tray.quotaItems, []);
    for (const key of ['telemetry', 'sessions', 'recentJobs', 'engines', 'clients']) assert.ok(!(key in tray));
    assert.ok(!JSON.stringify(tray).includes('BODY'));
  } finally { await server.close(); }
});

class ResponseStream extends EventEmitter {
  writes = [];
  writable = false;
  destroyed = false;
  write(frame) { this.writes.push(frame); return this.writable; }
  writeHead() {}
  destroy() { this.destroyed = true; this.emit('close'); }
}

await test('SSE route emits named heartbeat and cleans interval on close', { timeout: 2000 }, async () => {
  const originalSet = globalThis.setInterval;
  const originalClear = globalThis.clearInterval;
  let heartbeat;
  let cleared = 0;
  const response = new ResponseStream(); response.writable = true;
  const request = new EventEmitter(); request.method = 'GET';
  const clients = new Set();
  try {
    globalThis.setInterval = callback => { heartbeat = callback; return { unref() {} }; };
    globalThis.clearInterval = () => { cleared++; };
    await handleStateAndJobs({ sseClients: clients }, request, response, new URL('http://localhost/api/events'), ['', 'events']);
    heartbeat(); heartbeat();
    assert.equal(response.writes[1], 'event: ping\ndata: {}\n\n');
    assert.equal(response.writes[2], SSE_HEARTBEAT);
    response.emit('close');
    assert.equal(clients.size, 0); assert.ok(cleared > 0);
  } finally { globalThis.setInterval = originalSet; globalThis.clearInterval = originalClear; response.destroy(); }
});

await test('SSE backpressure coalesces vectors until drain, bounds bytes, and disconnects stalled peers', { timeout: 3000 }, async () => {
  const response = new ResponseStream();
  const writer = createSseWriter(response, { timeoutMs: 1000 });
  const frame = (versions) => `event: state_changed\ndata: ${JSON.stringify({ domains: Object.keys(versions), domainVersions: versions })}\n\n`;
  try {
    writer.send(frame({ jobs: 1 }));
    for (let i = 2; i < 100; i++) writer.send(frame({ jobs: i }));
    writer.send(frame({ clients: 3 })); writer.send(SSE_HEARTBEAT);
    assert.equal(response.writes.length, 1);
    response.writable = true; response.emit('drain');
    assert.equal(response.writes.length, 2);
    const merged = JSON.parse(/^data: (.+)$/m.exec(response.writes[1])[1]);
    assert.deepEqual(merged.domainVersions, { jobs: 99, clients: 3 });
    assert.ok(response.writes[1].includes(SSE_HEARTBEAT));
  } finally { response.destroy(); }
  const blocked = new ResponseStream();
  let closed = 0;
  const stalled = createSseWriter(blocked, { timeoutMs: 25, onClose: () => closed++ });
  try {
    stalled.send(SSE_HEARTBEAT);
    await delay(60);
    assert.equal(blocked.destroyed, true); assert.equal(closed, 1);
    assert.equal(blocked.listenerCount('drain'), 0);
  } finally { blocked.destroy(); }
  const large = new ResponseStream();
  const limited = createSseWriter(large, { maxBytes: 80 });
  try { limited.send(SSE_HEARTBEAT); limited.send(frame({ ['x'.repeat(100)]: 1 })); assert.equal(large.destroyed, true); }
  finally { large.destroy(); }
});

await test('disk caches hit and invalidate after equal-size rewrites, rolled-back mtime, deletion and cold errors', { timeout: 4000 }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'astand-54-cache-'));
  const oldDsh = process.env.DSH_HOME;
  const originalRead = fs.readFileSync;
  let reads = 0;
  try {
    process.env.DSH_HOME = root;
    assert.deepEqual(readDshConfigModels(), []);
    assert.equal(readAccountMeta(root, 'codex', 'default').note, '');
    assert.equal(writeAccountMeta(root, 'codex', 'default', { note: 'first' }), true);
    const config = path.join(root, 'settings.json');
    const save = name => fs.writeFileSync(config, JSON.stringify({ providers: { deepseek: { models: [name] } } }));
    save('model-a');
    assert.equal(readAccountMeta(root, 'codex', 'default').note, 'first');
    assert.equal(readDshConfigModels()[0].modelName, 'model-a');
    fs.readFileSync = function(file, ...args) { if (String(file).startsWith(root)) reads++; return originalRead.call(this, file, ...args); };
    for (let i = 0; i < 10; i++) {
      assert.equal(readAccountMeta(root, 'codex', 'default').note, 'first');
      assert.equal(readDshConfigModels()[0].modelName, 'model-a');
    }
    assert.equal(reads, 0, 'warm paths must not read file contents');
    save('model-b'); fs.utimesSync(config, 10, 10);
    assert.equal(readDshConfigModels()[0].modelName, 'model-b');
    assert.equal(writeAccountMeta(root, 'codex', 'default', { note: 'other' }), true);
    const meta = path.join(root, 'cli-account-meta.json'); fs.utimesSync(meta, 10, 10);
    assert.equal(readAccountMeta(root, 'codex', 'default').note, 'other');
    fs.rmSync(config); fs.rmSync(meta);
    assert.deepEqual(readDshConfigModels(), []); assert.equal(readAccountMeta(root, 'codex', 'default').note, '');
    fs.writeFileSync(config, '{invalid'); assert.deepEqual(readDshConfigModels(), []);
    save('model-c'); assert.equal(readDshConfigModels()[0].modelName, 'model-c');
  } finally {
    fs.readFileSync = originalRead;
    if (oldDsh === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldDsh;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await test('immutable snapshot bytes and authentication-scoped 304 cache', { timeout: 2000 }, () => {
  const cache = createSnapshotCache();
  const input = { settings: { enabled: true }, domainVersions: { settings: 0 } };
  const first = cache.encode(input);
  assert.equal(cache.encode(input).bytes, first.bytes);
  assert.ok(Object.isFrozen(first.value.settings));
  input.settings.enabled = false;
  assert.equal(first.value.settings.enabled, true);
  assert.notEqual(cache.encode(input).etag, first.etag);
  const httpCache = createStateHttpCache();
  assert.throws(() => httpCache.reuse('a'), /304/);
  httpCache.remember('a', '"one"', input);
  assert.equal(httpCache.validator('b'), ''); assert.throws(() => httpCache.reuse('b'), /304/);
  const reused = httpCache.reuse('a'); reused.settings.enabled = true;
  assert.equal(httpCache.reuse('a').settings.enabled, false);
  httpCache.clear(); assert.throws(() => httpCache.reuse('a'), /304/);
  assert.equal(versionsApplied({ jobs: 3 }, { jobs: 3 }), true);
  assert.equal(versionsApplied({ jobs: 3 }, { jobs: 4 }), false);
});

await test('actual frontend runtime reuses 304, skips render and write SSE replay, clears token cache', { timeout: 4000 }, async () => {
  const source = fs.readFileSync(new URL('../src/desktop-ui/core/ui-runtime.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '').replace(/export (?=(async )?function|const)/g, '');
  const replies = [];
  const requests = [];
  const timers = [];
  const frames = [];
  let renders = 0;
  let domainCalls = 0;
  class Source {
    static latest;
    listeners = {};
    constructor() { Source.latest = this; }
    addEventListener(type, callback) { this.listeners[type] = callback; }
    close() {}
  }
  const context = vm.createContext({ URL, URLSearchParams, Date, JSON, Object, Number, Math, Error, Boolean,
    createStateHttpCache, versionsApplied, clearPanels() {}, mergePanels: next => next, loadVisiblePanel() {}, configurePanels() {},
    installCompositionTracking() {}, isComposing: () => false,
    state: null, ui: { page: 'roles', authError: false, offline: false }, t: key => key,
    window: { matchMedia: () => ({}), location: { href: 'http://localhost/?uiToken=token-a' } },
    location: { protocol: 'http:', hostname: 'localhost' }, document: {}, history: { replaceState() {} },
    sessionStorage: { setItem() {}, getItem: () => '' },
    requestAnimationFrame: fn => frames.push(fn), setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout() {},
    setInterval() {}, clearInterval() {}, EventSource: Source,
    fetch: async (url, options) => {
      requests.push({ url, options });
      const reply = replies.shift(); assert.ok(reply, `unexpected fetch ${url}`);
      return { status: reply.status, ok: reply.status === 200, headers: { get: () => reply.etag || null }, json: async () => reply.data };
    },
  });
  context.setState = next => { context.state = next; };
  // #55 — ui-runtime now delegates to default-endpoint + sse-connection; eval those
  // sources into the same context (imports/exports stripped, same as ui-runtime above).
  const stripModule = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '').replace(/export (?=(async )?function|const)/g, '');
  const prelude = stripModule('../src/desktop-ui/core/default-endpoint.js') + '\n'
    + stripModule('../src/desktop-ui/core/sse-connection.js') + '\n';
  vm.runInContext(prelude + source + '\nglobalThis.subject = { api, refreshState, initializeUiToken, configureRuntime, connectEvents };', context);
  const runtime = context.subject;
  runtime.configureRuntime({ render: () => renders++, onDomainsChanged: () => domainCalls++, onActivityState() {} });
  runtime.initializeUiToken(); runtime.connectEvents();
  const state = { settings: { enabled: true }, domainVersions: { settings: 0 } };
  replies.push({ status: 200, etag: '"a"', data: state });
  await runtime.refreshState(); while (frames.length) frames.shift()();
  const initialRenders = renders;
  replies.push({ status: 304 }); await runtime.refreshState();
  assert.equal(requests.at(-1).options.headers['If-None-Match'], '"a"');
  assert.equal(context.state.settings.enabled, true); assert.equal(context.ui.offline, false);
  assert.equal(frames.length, 0); assert.equal(renders, initialRenders);
  replies.push({ status: 200, data: { ok: true, state: { settings: { enabled: false }, domainVersions: { settings: 1 } } } });
  await runtime.api('/api/settings', { method: 'POST', body: { enabled: false } });
  assert.equal(context.state.settings.enabled, false);
  const scheduled = timers.length; const callbacks = domainCalls;
  Source.latest.listeners.state_changed({ data: JSON.stringify({ domains: ['settings'], domainVersions: { settings: 1 } }) });
  assert.equal(timers.length, scheduled); assert.equal(domainCalls, callbacks, 'write replay must not trigger another domain refresh');
  Source.latest.listeners.state_changed({ data: JSON.stringify({ domains: ['settings'], domainVersions: { settings: 2 } }) });
  assert.equal(timers.length, scheduled + 1);
  let releaseLate;
  const latePayload = new Promise(resolve => { releaseLate = resolve; });
  replies.push({ status: 200, etag: '"stale"', data: latePayload });
  const lateRead = runtime.refreshState();
  await new Promise(setImmediate);
  replies.push({ status: 200, data: { state: { settings: { enabled: false, marker: 'new write' }, domainVersions: { settings: 3 } } } });
  await runtime.api('/api/settings', { method: 'POST', body: {} });
  releaseLate(state); await lateRead;
  assert.equal(context.state.settings.marker, 'new write', 'late state response cannot overwrite a write');
  context.ui.trayMode = true;
  const beforeTray = frames.length;
  replies.push({ status: 200, data: { state: { settings: { enabled: true }, domainVersions: { settings: 4 } } } });
  await runtime.api('/api/settings', { method: 'POST', body: {} });
  assert.equal(context.state.settings.marker, 'new write');
  assert.equal(frames.length, beforeTray, 'tray writes must not invoke the main console renderer');
  context.ui.trayMode = false;
  context.window.location.href = 'http://localhost/?uiToken=token-b'; runtime.initializeUiToken();
  replies.push({ status: 304 });
  await assert.rejects(runtime.api('/api/state'), /304 without authenticated/);
  assert.equal(requests.at(-1).options.headers['If-None-Match'], undefined);
  assert.equal(requests.at(-1).options.headers['X-Astand-UI-Token'], 'token-b');
});

await test('page fingerprint short-circuits unrelated domains before HTML construction', { timeout: 1000 }, () => {
  const state = { settings: { enabled: true }, clients: [], domainVersions: { clients: 1 } };
  const before = pageVersion('roles', state, 1);
  assert.equal(pageVersion('roles', { ...state, clients: [{ id: 'new' }], domainVersions: { clients: 2 } }, 1), before);
  assert.notEqual(pageVersion('roles', { ...state, settings: { enabled: false } }, 1), before);
  assert.notEqual(pageVersion('roles', state, 2), before, 'local interactions invalidate render cache');
  assert.notEqual(pageVersion('roles', { ...state, dshModels: [{ id: 'dsh:new' }] }, 1), before, 'forced catalog discovery invalidates the picker before rendering');
  const app = fs.readFileSync(new URL('../src/desktop-ui/app.js', import.meta.url), 'utf8');
  assert.ok(app.includes('const { body, flush, roles } = cachedPageBody()'));
  assert.ok(app.includes('patchRolePage(host, html, roles)'));
  assert.ok(app.includes('if (pageCache?.key !== key)'));
});

await test('lazy panels dedupe versions, preserve four states, retry errors and suppress unchanged bodies', { timeout: 3000 }, async () => {
  const source = fs.readFileSync(new URL('../src/desktop-ui/core/lazy-panels.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '').replace(/export (?=(async )?function|const)/g, '');
  let calls = 0;
  let renders = 0;
  let fail = false;
  let pending;
  const context = vm.createContext({
    state: { daemon: { startedAt: 'epoch-a' }, domainVersions: { jobs: 0 } },
    api: async url => {
      calls++;
      if (pending) await pending;
      if (fail) throw new Error('offline');
      return { items: [{ sessionId: url.includes('oracle') ? 'a' : 'b' }] };
    }, scheduleRender: () => renders++,
  });
  vm.runInContext(source + '\nglobalThis.subject = { panels, loadVisiblePanel, clearPanels, configurePanels };', context);
  context.subject.configurePanels({ api: context.api, scheduleRender: context.scheduleRender });
  const { panels, loadVisiblePanel, clearPanels } = context.subject;
  let release;
  pending = new Promise(resolve => { release = resolve; });
  await loadVisiblePanel('roles');
  assert.equal(calls, 0, 'the roles page must not ask for old sessions');
  assert.equal(panels.sessions.data,null);
  const initial = loadVisiblePanel('observability');
  assert.equal(panels.telemetry.loading, true); assert.equal(panels.telemetry.data, null);
  await loadVisiblePanel('observability'); assert.equal(calls, 2, 'in-flight load is shared');
  release(); pending = null; await initial;
  assert.equal(panels.telemetry.data.jobs.length, 1); assert.equal(panels.telemetry.loading, false);
  await loadVisiblePanel('observability'); assert.equal(calls, 2, 'same version does not fetch again');
  const before = renders;
  context.state.domainVersions.jobs++;
  await loadVisiblePanel('observability'); assert.equal(renders, before, 'same panel body does not rebuild HTML');
  fail = true; context.state.domainVersions.jobs++;
  await loadVisiblePanel('observability'); assert.equal(panels.telemetry.error, 'offline'); assert.equal(panels.telemetry.loading, false);
  await loadVisiblePanel('observability'); assert.equal(calls, 6, 'failed loads wait for explicit retry');
  fail = false; await loadVisiblePanel('observability', true); assert.equal(panels.telemetry.error, '');
  pending = new Promise(resolve => { release = resolve; });
  context.state.domainVersions.jobs++;
  const stale = loadVisiblePanel('observability'); clearPanels(); release(); pending = null; await stale;
  assert.equal(panels.telemetry.data, null, 'old authentication epoch cannot repopulate a cleared panel');
});
