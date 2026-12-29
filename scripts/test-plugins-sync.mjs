import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { PluginRegistry } from "../src/core/plugins/registry.mjs";
import { permissionDelta, validateManifest } from "../src/core/plugins/manifest.mjs";
import { pluginPaths, readPluginPackage } from "../src/core/plugins/storage.mjs";
import { quota as workbuddyQuota } from "../plugins/workbuddy-quota/index.mjs";
import { quota as qoderQuota } from "../plugins/qoder-quota/index.mjs";
import { temp, TIMEOUT, waitFor } from "./quota-test-helpers.mjs";

const crcTable = Uint32Array.from({ length: 256 }, (_, initial) => {
  let n = initial;
  for (let i = 0; i < 8; i++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  return n;
});
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function storedZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, body] of files) {
    const filename = Buffer.from(name);
    const data = Buffer.from(body);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE(offset, 42);
    const localBlock = Buffer.concat([local, filename, data]);
    locals.push(localBlock);
    centrals.push(Buffer.concat([central, filename]));
    offset += localBlock.length;
  }
  const directory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50);
  eocd.writeUInt16LE(files.size, 8);
  eocd.writeUInt16LE(files.size, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, eocd]);
}

const baseManifest = (overrides = {}) => ({
  id: "sync-fixture", name: "Sync fixture", version: "1.0.0", author: "Test", license: "MIT",
  entry: "index.mjs", allowedDomains: ["api.example.com"],
  credentials: [{ id: "plain", label: "Local token" }],
  ...overrides,
});

async function writePackage(root, { manifest = baseManifest(), code, directory = "source" } = {}) {
  const source = path.join(root, directory);
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, "plugin.json"), JSON.stringify(manifest));
  await fs.writeFile(path.join(source, "index.mjs"), code ?? "export async function quota(){ return { windows: [{ label: 'A', used: 1, limit: 2 }] }; }");
  return source;
}

test("directory install persists its source, syncs equal/lower permissions, preserves the switch and survives restart", { timeout: 30_000 }, async (t) => {
  const root = await temp(t);
  const source = await writePackage(root);
  const dataDir = path.join(root, "state");
  const registry = new PluginRegistry(dataDir);
  let installed;
  try {
    const preview = await registry.preview(source);
    assert.equal(preview.requiresSpecialConfirmation, false);
    await registry.install(preview.previewToken, true);
    const [before] = await registry.list();
    assert.equal(before.sourceBound, true);
    assert.equal(before.sourcePath, undefined, "normal projections must not carry local paths");
    assert.equal((await registry.list({ management: true }))[0].sourcePath, await fs.realpath(source));
    assert.equal(before.pendingUpdate, null);
    assert.equal(before.enabled, false);
    await registry.setEnabled("sync-fixture", true);
    const firstCode = "export async function quota(){ return { windows: [{ label: 'A', used: 2, limit: 4 }] }; }";
    await fs.writeFile(path.join(source, "index.mjs"), firstCode);
    const [updated] = await registry.sync("sync-fixture");
    assert.equal(updated.status, "updated");
    installed = pluginPaths(dataDir).installed("sync-fixture");
    assert.equal(await fs.readFile(path.join(installed, "index.mjs"), "utf8"), firstCode);
    assert.equal((await registry.list())[0].enabled, true);

    // A disabled plugin still syncs in place and keeps its disabled switch.
    await registry.setEnabled("sync-fixture", false);
    const secondCode = "export async function quota(){ return { windows: [{ label: 'A', used: 3, limit: 4 }] }; }";
    await fs.writeFile(path.join(source, "index.mjs"), secondCode);
    await registry.sync();
    assert.equal((await registry.list())[0].enabled, false);
    assert.equal(await fs.readFile(path.join(installed, "index.mjs"), "utf8"), secondCode);
  } finally {
    await registry.close();
  }

  const restarted = new PluginRegistry(dataDir);
  try {
    const [row] = await restarted.list();
    assert.equal(row.sourceBound, true);
    assert.equal(row.enabled, false);
    assert.equal(row.pendingUpdate, null);
    assert.equal((await restarted.sync("sync-fixture"))[0].status, "current");
    await restarted.uninstall("sync-fixture");
    assert.deepEqual(await restarted.list(), []);
    await assert.rejects(fs.stat(installed), /ENOENT/);
  } finally {
    await restarted.close();
  }
});

test("permission additions stay pending until both confirmations, and a changed candidate expires its preview", { timeout: 30_000 }, async (t) => {
  const root = await temp(t);
  const source = await writePackage(root);
  const dataDir = path.join(root, "state");
  const registry = new PluginRegistry(dataDir);
  const installed = pluginPaths(dataDir).installed("sync-fixture");
  try {
    await registry.install((await registry.preview(source)).previewToken, true);
    await registry.setEnabled("sync-fixture", true);
    const oldCode = await fs.readFile(path.join(installed, "index.mjs"), "utf8");

    const v2 = baseManifest({ version: "1.1.0", allowedDomains: ["api.example.com", "billing.example.com"],
      credentials: [{ id: "plain", label: "Local token" }, { id: "bill", label: "Billing", domains: ["billing.example.com"] }] });
    await fs.writeFile(path.join(source, "plugin.json"), JSON.stringify(v2));
    await fs.writeFile(path.join(source, "index.mjs"), "export async function quota(){ return { windows: [{ label: 'B', used: 1, limit: 2 }] }; }");
    const [pending] = await registry.sync("sync-fixture");
    assert.equal(pending.status, "pending");
    const [row] = await registry.list();
    assert.equal(row.version, "1.0.0", "the approved version must not move before review");
    assert.deepEqual(row.pendingUpdate.addedDomains, ["billing.example.com"]);
    assert.ok(row.pendingUpdate.addedPermissions.includes("credential:bill"));
    assert.equal(await fs.readFile(path.join(installed, "index.mjs"), "utf8"), oldCode, "the old installed copy must stay");

    const preview = await registry.preview({ pluginId: "sync-fixture" });
    assert.equal(preview.isUpdate, true);
    assert.equal(preview.requiresSpecialConfirmation, true);
    await assert.rejects(registry.install(preview.previewToken, true), /Confirm the plugin special permissions/);
    await assert.rejects(registry.install(preview.previewToken, true, false), /Confirm the plugin special permissions/);
    assert.equal((await registry.list())[0].version, "1.0.0");
    assert.equal(await fs.readFile(path.join(installed, "index.mjs"), "utf8"), oldCode);

    // The reviewed bytes change before install: the preview must expire instead of applying them.
    const changedCode = "export async function quota(){ return { windows: [{ label: 'B', used: 5, limit: 5 }] }; }";
    await fs.writeFile(path.join(source, "index.mjs"), changedCode);
    await assert.rejects(registry.install(preview.previewToken, true, true), /source changed|preview expired/i);
    assert.equal((await registry.list())[0].version, "1.0.0");

    const rePreview = await registry.preview({ pluginId: "sync-fixture" });
    await registry.install(rePreview.previewToken, true, true);
    const [applied] = await registry.list();
    assert.equal(applied.version, "1.1.0");
    assert.equal(applied.pendingUpdate, null);
    assert.equal(applied.enabled, true);
    assert.equal(await fs.readFile(path.join(installed, "index.mjs"), "utf8"), changedCode);
  } finally {
    await registry.close();
  }
});

test("a source sync write failure rolls the installed copy back to the approved version", { timeout: 30_000 }, async (t) => {
  const root = await temp(t);
  const source = await writePackage(root);
  const dataDir = path.join(root, "state");
  const registry = new PluginRegistry(dataDir);
  const installed = pluginPaths(dataDir).installed("sync-fixture");
  try {
    await registry.install((await registry.preview(source)).previewToken, true);
    await registry.setEnabled("sync-fixture", true);
    const approved = await fs.readFile(path.join(installed, "index.mjs"), "utf8");
    const next = "export async function quota(){ return { windows: [{ label: 'A', used: 9, limit: 10 }] }; }";
    await fs.writeFile(path.join(source, "index.mjs"), next);
    const originalPersist = registry.persist.bind(registry);
    registry.persist = async () => { throw new Error("fixture disk full"); };
    try {
      const [failed] = await registry.sync("sync-fixture");
      assert.equal(failed.status, "error");
      assert.equal(await fs.readFile(path.join(installed, "index.mjs"), "utf8"), approved);
      assert.equal((await registry.list())[0].version, "1.0.0");
    } finally {
      registry.persist = originalPersist;
    }
    const [recovered] = await registry.sync("sync-fixture");
    assert.equal(recovered.status, "updated");
    assert.equal(await fs.readFile(path.join(installed, "index.mjs"), "utf8"), next);
  } finally {
    await registry.close();
  }
});

test("lower-permission source updates sync silently, while ZIP imports remain unbound", { timeout: 30_000 }, async (t) => {
  const root = await temp(t);
  const v1 = baseManifest({ allowedDomains: ["api.example.com", "billing.example.com"],
    credentials: [{ id: "plain", label: "Local token" }, { id: "bill", label: "Billing", domains: ["billing.example.com"] }] });
  const source = await writePackage(root, { manifest: v1 });
  const dataDir = path.join(root, "state");
  const registry = new PluginRegistry(dataDir);
  try {
    await registry.install((await registry.preview(source)).previewToken, true);
    await registry.setEnabled("sync-fixture", true);
    const narrower = baseManifest({ version: "1.0.1" });
    const newer = "export async function quota(){ return { windows: [{ label: 'Narrow', used: 1, limit: 2 }] }; }";
    await fs.writeFile(path.join(source, "plugin.json"), JSON.stringify(narrower));
    await fs.writeFile(path.join(source, "index.mjs"), newer);
    const [updated] = await registry.sync("sync-fixture");
    assert.equal(updated.status, "updated");
    const [row] = await registry.list();
    assert.equal(row.version, "1.0.1");
    assert.equal(row.pendingUpdate, null);
    assert.equal(row.enabled, true);
    assert.equal(await fs.readFile(path.join(pluginPaths(dataDir).installed("sync-fixture"), "index.mjs"), "utf8"), newer);

    const zipSource = await writePackage(root, { directory: "zip-source", manifest: baseManifest({ id: "zip-fixture" }) });
    const zip = path.join(root, "zip-fixture.zip");
    const files = new Map();
    for (const name of ["plugin.json", "index.mjs"]) {
      files.set(name, await fs.readFile(path.join(zipSource, name)));
    }
    await fs.writeFile(zip, storedZip(files));
    const zipPreview = await registry.preview(zip);
    assert.equal(zipPreview.requiresSpecialConfirmation, false);
    await registry.install(zipPreview.previewToken, true);
    const zipRow = (await registry.list()).find((plugin) => plugin.id === "zip-fixture");
    assert.equal(zipRow.sourceBound, false);
    assert.deepEqual(await registry.sync("zip-fixture"),
      [{ id: "zip-fixture", sourceBound: false, status: "unbound" }]);
  } finally {
    await registry.close();
  }
});

test("source scanning is explicit or timer-bound, never on the listing/SSE hot path", { timeout: 30_000 }, async (t) => {
  const root = await temp(t);
  const source = await writePackage(root);
  const dataDir = path.join(root, "state");
  const reads = [];
  const registry = new PluginRegistry(dataDir, { readPackage: async (value) => {
    reads.push(value);
    return readPluginPackage(value);
  } });
  try {
    await registry.install((await registry.preview(source)).previewToken, true);
    assert.equal(reads.length, 2, "once for preview and once for exact-byte confirmation");
    await assert.rejects(registry.preview("relative/plugin"), /absolute/);
    const baseline = reads.length;
    for (let i = 0; i < 5; i++) await registry.list();
    assert.equal(reads.length, baseline, "listing must not read a source file");
    await registry.sync("sync-fixture");
    assert.equal(reads.length, baseline + 1, "one explicit sync performs exactly one package scan");
  } finally {
    await registry.close();
  }
});

test("preinstalled signing grants are tied to the installed bytes and never create source bindings", TIMEOUT, async t => {
  const root = await temp(t);
  const registry = new PluginRegistry(root, { bundledDir: path.resolve("plugins") });
  t.after(() => registry.close());
  const pluginId = "codearts-quota";
  const view = async () => (await registry.list({ management: true })).find(p => p.id === pluginId);
  assert.equal((await view()).needsLocalSigning, true);
  const first = await registry.preview({ pluginId });
  assert.equal(first.installedOnly, true);
  assert.equal(first.requiresSpecialConfirmation, true);
  await assert.rejects(registry.install(first.previewToken, true), /special permissions/);
  const file = path.join(pluginPaths(root).installed(pluginId), "index.mjs");
  const original = await fs.readFile(file);
  await fs.appendFile(file, "\n// changed after preview");
  await assert.rejects(registry.install(first.previewToken, true, true), /changed/);
  await assert.rejects(registry.preview({ pluginId }), /changed/);
  await fs.writeFile(file, original);
  const second = await registry.preview({ pluginId });
  await registry.install(second.previewToken, true, true);
  const row = await view();
  assert.equal(row.sourceBound, false);
  assert.equal(row.needsLocalSigning, false);
  assert.equal(row.enabled, false);
  assert.equal(row.nameZh, "华为云 CodeArts 额度");
  await assert.rejects(registry.preview({ pluginId }), /not bound/);
  await registry.uninstall(pluginId);
  const local = await registry.preview(path.resolve("plugins", pluginId));
  await registry.install(local.previewToken, true, true);
  assert.equal((await view()).bundled, false);
  assert.equal((await view()).sourceBound, true);
});

test("local-signing packages require the second confirmation and keep legacy registries readable", { timeout: 30_000 }, async (t) => {
  const root = await temp(t);
  const special = baseManifest({ id: "sign-fixture",
    credentials: [{ id: "sts", label: "STS JSON", localSign: true }] });
  const source = await writePackage(root, { manifest: special,
    code: "export async function quota(host) { const sts = await host.credentials.get('sts'); return { plan: sts.length ? 'signing-ok' : 'empty', windows: [{ label: 'A', used: 1, limit: 2 }] }; }" });
  const dataDir = path.join(root, "state");
  const registry = new PluginRegistry(dataDir);
  try {
    const preview = await registry.preview(source);
    assert.equal(preview.requiresSpecialConfirmation, true);
    await assert.rejects(registry.install(preview.previewToken, true), /special permissions/);
    await registry.install(preview.previewToken, true, true);
    await registry.configure("sign-fixture", "sts", { value: "fixture-signing-secret" });
    await registry.setEnabled("sign-fixture", true);
    await registry.start("sign-fixture", "quota");
    await waitFor(async () => !(await registry.list())[0].running);
    const [row] = await registry.list();
    assert.equal(row.status, "ok");
    assert.equal(row.snapshots?.[0]?.plan, "signing-ok");
  } finally {
    await registry.close();
  }

  const legacyDir = path.join(root, "legacy");
  const legacyManifest = baseManifest({ id: "legacy-fixture" });
  await fs.mkdir(path.join(legacyDir, "extensions"), { recursive: true });
  await fs.writeFile(path.join(legacyDir, "extensions", "plugins-registry.json"), JSON.stringify({ version: 1, items: [{
    manifest: legacyManifest, digest: "a".repeat(64), enabled: true,
  }] }));
  const legacy = new PluginRegistry(legacyDir);
  try {
    const [row] = await legacy.list();
    assert.equal(row.sourceBound, false);
    assert.equal(row.pendingUpdate, null);
    assert.equal(row.enabled, true);
    assert.equal(legacyManifest.credentials[0].localSign, undefined);
    assert.equal(validateManifest(legacyManifest).credentials[0].localSign, undefined);
  } finally {
    await legacy.close();
  }
});

test("WorkBuddy region credentials and fallback hosts never cross; Qoder keeps its two regions", TIMEOUT, async () => {
  const workbuddyCalls = [];
  const workbuddy = await workbuddyQuota({
    credentials: { has: async () => true },
    http: { fetch: async (url, options) => {
      const host = new URL(url).hostname;
      workbuddyCalls.push([host, (options.credentialSlot || []).join(",")]);
      if (host === "www.workbuddy.cn") return { status: 503, ok: false, json: async () => null };
      if (host === "www.workbuddy.ai") return { status: 401, ok: false, json: async () => ({}) };
      return { status: 200, ok: true, json: async () => ({ code: 0, data: {
        CreditGroups: [{ Kind: "plan_base", CycleTotalCapacity: 20, CycleUsedCapacity: 5 }],
      } }) };
    } },
  });
  assert.deepEqual(workbuddyCalls.sort(), [
    ["www.workbuddy.cn", "cn_oauth,cn_desktop"],
    ["copilot.tencent.com", "cn_oauth,cn_desktop"],
    ["www.workbuddy.ai", "global_oauth,global_desktop"],
  ].sort());
  assert.deepEqual(workbuddy.snapshots.map(({ region }) => region), ["cn", "global"]);
  assert.equal(workbuddy.snapshots[0].windows[0].used, 5);
  assert.equal(workbuddy.snapshots[1].status, "unauthenticated");

  const qoderCalls = [];
  const qoder = await qoderQuota({
    credentials: { has: async () => true },
    http: { fetch: async (url, options) => {
      qoderCalls.push([new URL(url).hostname, options.credentialSlot]);
      return { status: 200, ok: true, json: async () => ({ displayMode: "qoder",
        qoderUsage: { userType: "pro", userQuota: { total: 20, used: 5 } } }) };
    } },
  });
  assert.deepEqual(qoderCalls, [["openapi.qoder.com", "global_token"], ["openapi.qoder.com.cn", "cn_token"]]);
  assert.deepEqual(qoder.snapshots.map(({ engineId, region }) => [engineId, region]),
    [["qoder", "global"], ["qoder-cn", "cn"]]);
});

test("manifest permission diff treats added slots, scopes and local signing as reviewable", () => {
  const before = validateManifest(baseManifest({ credentials: [{ id: "plain", label: "Local token" }] }));
  const after = validateManifest(baseManifest({ allowedDomains: ["api.example.com", "billing.example.com"],
    crossCli: true, credentials: [{ id: "plain", label: "Local token", localSign: true },
      { id: "bill", label: "Billing", domains: ["billing.example.com"] }] }));
  const delta = permissionDelta(before, after);
  assert.deepEqual(delta.addedDomains, ["billing.example.com"]);
  assert.ok(delta.addedPermissions.includes("cross-cli"));
  assert.ok(delta.addedPermissions.includes("credential:bill"));
  assert.ok(delta.addedPermissions.includes("credential:plain:local-sign"));
  const narrowed = permissionDelta(after, before);
  assert.deepEqual(narrowed.addedDomains, []);
  assert.deepEqual(narrowed.addedPermissions, []);
});

test("permission diff compares effective access: host-injected to worker-readable on the same domains is an expansion", () => {
  // Same domain set, but the slot stops being host-managed/internal and stops being
  // domain-scoped: the worker could suddenly read the plaintext itself.
  const before = validateManifest(baseManifest({
    credentials: [{ id: "host", label: "Host", domains: ["api.example.com"], internal: true }],
  }));
  const after = validateManifest(baseManifest({ version: "1.0.1",
    credentials: [{ id: "host", label: "Host" }] }));
  const delta = permissionDelta(before, after);
  assert.deepEqual(delta.addedDomains, [], "no domain was added");
  assert.ok(delta.addedPermissions.some((entry) => /worker-readable|plaintext|internal/.test(entry)),
    `expected an access-expansion marker, got ${JSON.stringify(delta.addedPermissions)}`);

  // Explicit full-domain scope -> inherited scope: normalized domains identical, access widens.
  const scopedFull = validateManifest(baseManifest({ allowedDomains: ["api.example.com", "billing.example.com"],
    credentials: [{ id: "host", label: "Host", domains: ["api.example.com", "billing.example.com"], internal: true }] }));
  const inheritedFull = validateManifest(baseManifest({ version: "1.0.1",
    allowedDomains: ["api.example.com", "billing.example.com"],
    credentials: [{ id: "host", label: "Host" }] }));
  assert.ok(permissionDelta(scopedFull, inheritedFull).addedPermissions.length > 0,
    "dropping an explicit scope over the same domains widens worker access");

  // internal -> user-configurable while staying domain-scoped is also an expansion.
  const scopedInternal = validateManifest(baseManifest({ allowedDomains: ["api.example.com", "billing.example.com"],
    credentials: [{ id: "host", label: "Host", domains: ["api.example.com"], internal: true }] }));
  const scopedPublic = validateManifest(baseManifest({ version: "1.0.1",
    allowedDomains: ["api.example.com", "billing.example.com"],
    credentials: [{ id: "host", label: "Host", domains: ["api.example.com"] }] }));
  assert.ok(permissionDelta(scopedInternal, scopedPublic).addedPermissions.length > 0,
    "losing host-managed/internal status widens capability");

  // quotaBinding rebinding to another slot is an expansion of claimed account scope.
  const boundA = validateManifest(baseManifest({
    credentials: [{ id: "plain", label: "Local token" }, { id: "other", label: "Other" }],
    quotaBinding: { engineId: "minimax", region: "default", credentialSlot: "plain" } }));
  const boundB = validateManifest(baseManifest({ version: "1.0.1",
    credentials: [{ id: "plain", label: "Local token" }, { id: "other", label: "Other" }],
    quotaBinding: { engineId: "minimax", region: "default", credentialSlot: "other" } }));
  assert.ok(permissionDelta(boundA, boundB).addedPermissions.length > 0);

  // The reverse (worker-readable -> host-injected) is a narrowing and stays silent.
  const narrowed = permissionDelta(after, before);
  assert.deepEqual(narrowed.addedDomains, []);
  assert.deepEqual(narrowed.addedPermissions, []);
});

test("same-domain update from host-injected to worker-readable stays pending until both confirmations", { timeout: 30_000 }, async (t) => {
  const root = await temp(t);
  const v1 = baseManifest({ credentials: [{ id: "host", label: "Host", domains: ["api.example.com"], internal: true }] });
  const source = await writePackage(root, { manifest: v1 });
  const dataDir = path.join(root, "state");
  const registry = new PluginRegistry(dataDir);
  const installed = pluginPaths(dataDir).installed("sync-fixture");
  try {
    await registry.install((await registry.preview(source)).previewToken, true);
    await registry.setEnabled("sync-fixture", true);
    const oldCode = await fs.readFile(path.join(installed, "index.mjs"), "utf8");

    const v2 = baseManifest({ version: "1.0.1", credentials: [{ id: "host", label: "Host" }] });
    await fs.writeFile(path.join(source, "plugin.json"), JSON.stringify(v2));
    await fs.writeFile(path.join(source, "index.mjs"),
      "export async function quota(){ return { windows: [{ label: 'V2', used: 1, limit: 2 }] }; }");
    const [pending] = await registry.sync("sync-fixture");
    assert.equal(pending.status, "pending", "same-domain access widening must not auto-sync");
    const [row] = await registry.list();
    assert.equal(row.version, "1.0.0", "the approved version must not move before review");
    assert.ok(row.pendingUpdate.addedPermissions.length > 0);
    assert.equal(await fs.readFile(path.join(installed, "index.mjs"), "utf8"), oldCode);

    const preview = await registry.preview({ pluginId: "sync-fixture" });
    assert.equal(preview.requiresSpecialConfirmation, true);
    await assert.rejects(registry.install(preview.previewToken, true), /special permissions/);
    await registry.install(preview.previewToken, true, true);
    assert.equal((await registry.list())[0].version, "1.0.1");
  } finally {
    await registry.close();
  }
});
