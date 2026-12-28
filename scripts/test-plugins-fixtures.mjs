import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createPluginHttp } from "../src/core/plugins/http-toolbox.mjs";
import { validateManifest } from "../src/core/plugins/manifest.mjs";
import { PluginRegistry } from "../src/core/plugins/registry.mjs";
import { pluginWorkerEnv, runPlugin, createPluginOperations } from "../src/core/plugins/runner.mjs";
import { pluginPaths, readPluginPackage } from "../src/core/plugins/storage.mjs";
import { readPluginZip } from "../src/core/plugins/zip.mjs";
import { parseWorkBuddyDesktop, parseWorkBuddySummary } from "../plugins/workbuddy-quota/index.mjs";
import { parseQoderUsage } from "../plugins/qoder-quota/index.mjs";
import { createHash, createHmac } from "node:crypto";
import { parseCodeArtsUsage, quota as codeArtsQuota } from "../plugins/codearts-quota/index.mjs";

import { fixtureSecret, manifest, RESET, temp, TIMEOUT, waitFor } from "./quota-test-helpers.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const stringFixture = JSON.stringify(fixtureSecret);
// `plain` is not domain-scoped, so the worker may read it; `token` is host-injected only.
const packageCode = `export async function quota(host) {
  const token = await host.credentials.get("plain");
  if (typeof process !== "undefined" || typeof fetch !== "undefined") throw Error("Node global leaked");
  return { plan: token, windows: [{ label: "Requests", used: 1, limit: 4, resetsAt: "${RESET}" }] };
}`;

async function writePackage(root, code = packageCode, meta = manifest) {
  const source = path.join(root, "package");
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, "plugin.json"), JSON.stringify(meta));
  await fs.writeFile(path.join(source, "index.mjs"), code);
  return source;
}

function zip(name, type = 0x8000) {
  const filename = Buffer.from(name);
  const file = Buffer.alloc(30);
  file.writeUInt32LE(0x04034b50);
  file.writeUInt16LE(filename.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(filename.length, 28);
  central.writeUInt32LE((type << 16) >>> 0, 38);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + filename.length, 12);
  eocd.writeUInt32LE(file.length + filename.length, 16);
  return Buffer.concat([file, filename, central, filename, eocd]);
}

test("manifest and ZIP reject traversal and links before writing files", TIMEOUT, () => {
  const valid = validateManifest({ ...manifest, pages: [{ path: "sample" }], marketplace: { channel: "test" } });
  assert.equal(valid.risk, "high");
  assert.equal(valid.hasCode, true);
  assert.equal(valid.pages[0].path, "sample");
  assert.throws(() => validateManifest({ ...manifest, id: "../work" }), /plugin ID/i);
  assert.throws(() => validateManifest({ ...manifest, entry: "../index.mjs" }), /unsafe/i);
  assert.throws(() => validateManifest({ ...manifest, allowedDomains: ["*.example.com"] }), /exact DNS names/i);
  assert.throws(() => validateManifest({ ...manifest, credentials: [{ id: "token", label: "Token", domains: ["another.example.com"] }] }), /scope exceeds/i);
  assert.throws(() => validateManifest({ ...manifest, credentials: [{ id: "host", label: "Host", internal: true }] }), /domain-scoped/i);
  assert.equal(validateManifest({ ...manifest, credentials: [
    { id: "host", label: "Host", internal: true, domains: ["quota.example.com"] },
  ] }).credentials[0].domainScoped, true);
  assert.equal(readPluginZip(zip("folder/readme")).get("folder/readme").length, 0);
  for (const name of ["../escape", "folder/../../escape", "/absolute", "C:/absolute", "folder\\escape"]) {
    assert.throws(() => readPluginZip(zip(name)), /unsafe/i);
  }
  assert.throws(() => readPluginZip(zip("file", 0xa000)), /unsupported|damaged/i);
});

test("hosted plugins survive source changes, isolate credentials, and never project cleartext", TIMEOUT, async (t) => {
  const root = await temp(t);
  const source = await writePackage(root);
  const dataDir = path.join(root, "state");
  const registry = new PluginRegistry(dataDir);
  t.after(() => registry.close());
  const preview = await registry.preview(source);
  assert.equal(preview.plugin.risk, "high");
  await assert.rejects(registry.install(preview.previewToken, false), /confirm/i);
  await fs.writeFile(path.join(source, "index.mjs"), "throw Error('changed after review');");
  // The confirmation is bound to the exact reviewed candidate: a source edit after preview must
  // expire that preview instead of installing unreviewed bytes.
  await assert.rejects(registry.install(preview.previewToken, true), /source changed|preview expired/i);
  await fs.writeFile(path.join(source, "index.mjs"), packageCode);
  const reviewedAgain = await registry.preview(source);
  await registry.install(reviewedAgain.previewToken, true);
  const id = manifest.id;
  assert.equal((await registry.list())[0].sourceBound, true);
  assert.equal((await registry.list())[0].enabled, false);
  await assert.rejects(registry.start(id, "quota"), /enable/i);
  await registry.configure(id, "plain", { value: fixtureSecret });
  await registry.setEnabled(id, true);
  assert.equal(await registry.start(id, "quota"), true);
  await waitFor(async () => !(await registry.list())[0].running);
  const [state] = await registry.list();
  assert.equal(state.status, "ok");
  assert.equal(state.lastError, null);
  assert.equal(state.snapshots[0].advisoryOnly, true);
  assert.equal(state.snapshots[0].source, "plugin");
  assert.equal(state.snapshots[0].windows[0].remainingPercent, 75);
  assert.equal(state.snapshots[0].plan, null);
  assert.ok(!JSON.stringify(state).includes(fixtureSecret));
  const files = pluginPaths(dataDir);
  assert.ok(!(await fs.readFile(files.secrets, "utf8")).includes(fixtureSecret));
  assert.notEqual(await registry.credentials.get("unrelated-plugin", "token"), fixtureSecret);
  assert.equal((await fs.stat(files.key)).size, 32);
  if (process.platform !== "win32") assert.equal((await fs.stat(files.key)).mode & 0o777, 0o600);
  await registry.uninstall(id);
  assert.deepEqual(await registry.list(), []);
  assert.equal(await registry.credentials.get(id, "plain"), null);
});

test("worker settles relative module evaluation with top-level await before calling quota", TIMEOUT, async (t) => {
  const directory = await writePackage(await temp(t), `
    import { label } from "./label.mjs";
    export async function quota(host) {
      return { label, digest: await host.crypto.sha256(label) };
    }
  `);
  const dependency = path.join(directory, "label.mjs");
  await fs.writeFile(dependency, `export const label = await Promise.resolve("Fixture plan");`);
  const bundle = await readPluginPackage(directory);
  const result = await runPlugin({ ...bundle, directory }, { timeoutMs: 3000 });
  assert.equal(result.status, "ok");
  assert.deepEqual(result.value, {
    label: "Fixture plan",
    digest: createHash("sha256").update("Fixture plan").digest("hex"),
  });

  await fs.writeFile(dependency, `export const label = await Promise.reject(new Error("Fixture initialization failed"));`);
  const rejected = await runPlugin({ ...await readPluginPackage(directory), directory }, { timeoutMs: 3000 });
  assert.equal(rejected.status, "error");
  assert.equal(rejected.lastError.code, "worker_crash");
});

test("worker blocks Node module imports, survives crashes and applies a process deadline", TIMEOUT, async (t) => {
  const root = await temp(t);
  const credentials = { get: async () => null };
  assert.deepEqual(pluginWorkerEnv({ SystemRoot: "fixture", DEEPSEEK_API_KEY: fixtureSecret, NODE_OPTIONS: "--help" }), {
    SystemRoot: "fixture",
  });
  const code = [
    'import fs from "node:fs"; export function quota() { return fs.readdirSync("."); }',
    "export function quota() { throw Error('plugin crash'); }",
    "export function quota() { while (true) {} }",
  ];
  for (const [i, script] of code.entries()) {
    const directory = await writePackage(root, script);
    const bundle = await readPluginPackage(directory);
    const result = await runPlugin({ ...bundle, directory }, { credentials, timeoutMs: i === 2 ? 600 : 3000 });
    assert.equal(result.status, i === 2 ? "timeout" : "error");
    assert.equal(result.lastError.code, i === 2 ? "timeout" : "worker_crash");
  }
});

test("HTTP toolkit pins DNS, applies credential domains, and blocks private and redirected targets", TIMEOUT, async () => {
  const validated = validateManifest(manifest);
  const credentials = { get: async (_id, slot) => { assert.equal(slot, "token"); return fixtureSecret; } };
  const calls = [];
  const lookup = async (name) => {
    if (name === "other.example.com") return [{ address: [192, 168, 5, 3].join("."), family: 4 }];
    return [{ address: "8.8.8.8", family: 4 }];
  };
  const http = createPluginHttp(validated, credentials, { lookup, request: async (url, options) => {
    calls.push(url.pathname);
    assert.equal(options.redirect, "manual");
    assert.equal(options.addresses[0].address, "8.8.8.8");
    assert.equal(options.headers.authorization, `Bearer ${fixtureSecret}`);
    if (url.pathname === "/move") return { status: 302, location: "/ok" };
    if (url.pathname === "/cross") return { status: 307, location: "https://other.example.com/blocked" };
    return { status: 200, body: "{}" };
  } });
  assert.equal((await http("https://quota.example.com/move", { credentialSlot: "token" })).status, 200);
  assert.deepEqual(calls, ["/move", "/ok"]);
  await assert.rejects(http("https://quota.example.com/cross", { credentialSlot: "token" }), /cross-domain/i);
  await assert.rejects(http("https://other.example.com/no"), /forbidden network/i);
  await assert.rejects(http("https://other.example.com/no", { credentialSlot: "token" }), /credential/i);
  for (const url of ["https://127.0.0.1/", "http://quota.example.com", "https://[::1]/", "https://outside.example.com/"]) {
    await assert.rejects(http(url), /permissions/i);
  }
  await assert.rejects(http("https://quota.example.com/ok", { headers: { Cookie: "synthetic=1" } }), /header/i);
});

test("three MIT plugin packages load and normalize their primary fixtures", TIMEOUT, async () => {
  for (const id of ["workbuddy-quota", "qoder-quota", "codearts-quota"]) {
    const pkg = await readPluginPackage(path.join(ROOT, "plugins", id));
    assert.equal(pkg.manifest.id, id);
    assert.equal(pkg.manifest.license, "MIT");
    assert.equal(pkg.manifest.entry, "index.mjs");
    assert.ok(pkg.files.get("LICENSE").toString().includes("MIT License"));
  }
  const workbuddy = parseWorkBuddySummary({ data: { IsPaidUser: true, CreditGroups: [
    { Kind: "plan_base", CycleTotalCapacity: 500, CycleUsedCapacity: 50 },
    { Kind: "addon", CycleTotalCapacity: 1500, CycleUsedCapacity: 450 },
  ] } });
  assert.deepEqual(workbuddy.windows.map(({ label, used, limit }) => [label, used, limit]), [
    ["Base credits", 50, 500], ["Extra credits", 450, 1500], ["Total credits", 500, 2000],
  ]);
  assert.equal(parseWorkBuddyDesktop(`{"auth":{"accessToken":${stringFixture}},"account":{"uid":"fixture"}}`).accessToken, fixtureSecret);
  assert.equal(parseWorkBuddyDesktop('{"auth":{"accessToken":{"$wbEncrypted":1}},"account":{"uid":"fixture"}}'), null);
  const qoder = parseQoderUsage({ displayMode: "qoder", qoderUsage: {
    userType: "pro", userQuota: { total: 20, used: 11 }, add_on_quota: { cap: 10, remaining: 4 },
    orgResourcePackage: { total: 75, used: 25 },
  } });
  assert.deepEqual(qoder.windows.map(({ used }) => used), [11, 6, 25]);
  assert.equal(parseQoderUsage({ displayMode: "qwenwork" }).status, "unknown");
  const codearts = parseCodeArtsUsage({ code: 0, data: { package: { package_name_cn: "专业版" }, end_date: RESET,
    metrics: [{ name: "usageTotalPackageCredit", package_credit_amount: 80, package_credit_remain: 30 }] } },
  { result: { daily_token_limit: 1000, daily_tokens_used: 77 } });
  assert.equal(codearts.plan, "专业版");
  assert.deepEqual(codearts.windows.map(({ used }) => used), [50, 77]);
});

test("WorkBuddy OAuth and quota run through the worker, host IPC and regional allowlist", TIMEOUT, async () => {
  const directory = path.join(ROOT, "plugins", "workbuddy-quota");
  const bundle = { ...await readPluginPackage(directory), directory };
  const saved = new Map();
  const credentials = {
    get: async (_id, slot) => saved.get(slot) ?? null,
    has: async (_id, slot) => Boolean(saved.get(slot)),
    set: async (_id, slot, value) => saved.set(slot, value),
  };
  const requests = [];
  let opened = "";
  const httpOptions = {
    lookup: async () => [{ address: "8.8.8.8", family: 4 }],
    request: async (url, { method, headers }) => {
      assert.equal(url.hostname, "www.workbuddy.ai");
      requests.push([method, url.pathname]);
      const data = url.pathname.endsWith("/state") ? { state: "fixture-state", authUrl: "https://www.workbuddy.ai/login" } :
        url.pathname.endsWith("/token") ? { accessToken: fixtureSecret } :
          url.pathname.endsWith("/account") ? { uid: "fixture-uid" } :
            { CreditGroups: [{ Kind: "plan_base", CycleTotalCapacity: 20, CycleUsedCapacity: 5 }] };
      if (url.pathname.includes("/account") || url.pathname.includes("/billing/")) {
        assert.equal(headers.authorization, `Bearer ${fixtureSecret}`);
      }
      if (url.pathname.includes("/billing/")) {
        // The host, not the worker, supplied the identity headers from the vaulted token.
        assert.equal(headers["x-user-id"], "fixture-uid");
        assert.equal(headers["x-domain"], "www.workbuddy.ai");
      }
      return { status: 200, body: JSON.stringify({ code: 0, data }) };
    },
  };
  const result = await runPlugin(bundle, { credentials, httpOptions, action: "authorize", option: "global",
    timeoutMs: 3000, openBrowser: async (url) => { opened = url; return { ok: true }; } });
  assert.equal(result.value?.authorized, true);
  assert.equal(new URL(opened).hostname, "www.workbuddy.ai");
  assert.equal(saved.has("cn_oauth"), false);
  assert.equal(JSON.parse(saved.get("global_oauth")).accessToken, fixtureSecret);
  const quota = await runPlugin(bundle, { credentials, httpOptions, timeoutMs: 3000 });
  assert.equal(quota.value?.snapshots[0].windows[0].used, 5);
  assert.deepEqual(requests, [["POST", "/v2/plugin/auth/state"], ["GET", "/v2/plugin/auth/token"],
    ["GET", "/v2/plugin/login/account"], ["POST", "/billing/meter/get-user-resource-summary"]]);
});

test("host RPC blocks raw reads of domain-scoped credentials and mismatched targets", TIMEOUT, async () => {
  const validated = validateManifest(manifest);
  const saved = new Map([["token", fixtureSecret], ["plain", fixtureSecret]]);
  const credentials = {
    get: async (_id, slot) => saved.get(slot) ?? null,
    has: async (_id, slot) => Boolean(saved.get(slot)),
    set: async (_id, slot, value) => saved.set(slot, value),
    delete: async (_id, slot) => saved.delete(slot),
  };
  const http = [];
  const operations = createPluginOperations({
    manifest: validated, credentials, action: "quota", signal: new AbortController().signal, remember: () => {},
    httpOptions: {
      lookup: async () => [{ address: "8.8.8.8", family: 4 }],
      request: async (url, options) => { http.push([url.hostname, options.headers.authorization]); return { status: 200, body: "{}" }; },
    },
  });
  // 1) A domain-scoped slot can never be read by the worker — even though the vault holds it.
  await assert.rejects(() => operations["credentials.get"]("token"), /Domain-scoped credentials cannot be read directly/);
  // 2) `has` only reveals configuration, never the secret.
  assert.equal(await operations["credentials.has"]("token"), true);
  await credentials.delete("quota-fixture", "token");
  assert.equal(await operations["credentials.has"]("token"), false);
  await credentials.set("quota-fixture", "token", fixtureSecret);
  // 3) A non-scoped slot keeps the legacy direct read.
  assert.equal(await operations["credentials.get"]("plain"), fixtureSecret);
  await assert.rejects(() => operations["credentials.get"]("undeclared"), /Undeclared/);
  // 4) A domain-scoped slot aimed at a different allowed domain is rejected before any request.
  await assert.rejects(
    () => operations["http.fetch"]("https://other.example.com/exfiltrate", { credentialSlot: "token" }),
    /Credential cannot be used with this domain/
  );
  assert.deepEqual(http, []);
  // 5) The matched domain is injected by the host, not sent by the worker.
  const response = await operations["http.fetch"]("https://quota.example.com/usage", { credentialSlot: "token" });
  assert.equal(response.status, 200);
  assert.deepEqual(http, [["quota.example.com", `Bearer ${fixtureSecret}`]]);
  // 6) An expired local WorkBuddy credential is rejected before any request.
  const workbuddy = validateManifest({
    ...manifest, id: "workbuddy-fixture", allowedDomains: ["www.workbuddy.ai"],
    credentials: [{ id: "cn_oauth", label: "OAuth", domains: ["www.workbuddy.ai"] }],
  });
  saved.set("cn_oauth", JSON.stringify({ accessToken: "stale", expiresAt: 1, uid: "u" }));
  const expiredOps = createPluginOperations({
    manifest: workbuddy, credentials, action: "quota", signal: new AbortController().signal, remember: () => {},
    httpOptions: { lookup: async () => [{ address: "8.8.8.8", family: 4 }],
      request: async () => assert.fail("expired credentials must not reach the network") },
  });
  await assert.rejects(
    () => expiredOps["http.fetch"]("https://www.workbuddy.ai/x", { credentialSlot: "cn_oauth", credentialMode: "workbuddy" }),
    { pluginCode: "credential_expired", slot: "cn_oauth", host: "www.workbuddy.ai" }
  );
});

test("host binding evidence comes from the injection boundary, not the worker payload", TIMEOUT, async (t) => {
  const root = await temp(t);
  const code = `export async function quota(host) {
    await host.http.fetch("https://quota.example.com/usage", { credentialSlot: "token" });
    return { windows: [{ label: "Requests", used: 1, limit: 4 }], credentialHashes: { token: ["forged"] } };
  }`;
  const directory = await writePackage(root, code);
  const bundle = await readPluginPackage(directory);
  const result = await runPlugin({ ...bundle, directory }, {
    credentials: { get: async () => fixtureSecret, has: async () => true, set: async () => true, delete: async () => true },
    httpOptions: {
      lookup: async () => [{ address: "8.8.8.8", family: 4 }],
      request: async () => ({ status: 200, body: "{}" }),
    },
    timeoutMs: 5000,
  });
  const expected = createHash("sha256").update(fixtureSecret).digest("hex");
  assert.equal(result.status, "ok");
  assert.deepEqual(result.credentialHashes.token, [expected]);
  assert.deepEqual(result.value.credentialHashes, { token: ["forged"] });
  assert.notDeepEqual(result.value.credentialHashes.token, result.credentialHashes.token);
});

test("worker cannot read a domain-scoped credential directly", TIMEOUT, async (t) => {
  const root = await temp(t);
  const code = `export async function quota(host) {
    try {
      const leaked = await host.credentials.get("token");
      return { plan: "LEAKED:" + leaked, windows: [{ label: "Requests", used: 1, limit: 4 }] };
    } catch (error) {
      return { plan: String(error?.message || error), windows: [{ label: "Blocked", used: 1, limit: 1 }] };
    }
  }`;
  const directory = await writePackage(root, code);
  const bundle = await readPluginPackage(directory);
  // The host vault does hold the secret; only the worker-side raw read must be refused.
  const credentials = { get: async () => fixtureSecret, has: async () => true, set: async () => true, delete: async () => true };
  const result = await runPlugin({ ...bundle, directory }, { credentials, timeoutMs: 5000 });
  assert.equal(result.status, "ok");
  assert.doesNotMatch(String(result.value.plan), /LEAKED/);
  assert.ok(!JSON.stringify(result.value).includes(fixtureSecret));
  assert.match(String(result.value.plan), /failed|domain-scoped/i);
});

test("worker cannot aim a domain-scoped credential at another allowed domain", TIMEOUT, async (t) => {
  const root = await temp(t);
  const code = `export async function quota(host) {
    try {
      await host.http.fetch("https://other.example.com/exfiltrate", { credentialSlot: "token" });
      return { plan: "SENT", windows: [{ label: "Requests", used: 1, limit: 4 }] };
    } catch (error) {
      return { plan: "blocked:" + String(error?.message || error), windows: [{ label: "Blocked", used: 1, limit: 1 }] };
    }
  }`;
  const directory = await writePackage(root, code);
  const bundle = await readPluginPackage(directory);
  let calls = 0;
  const httpOptions = {
    lookup: async () => [{ address: "8.8.8.8", family: 4 }],
    request: async () => { calls += 1; return { status: 200, body: "{}" }; },
  };
  const credentials = { get: async () => fixtureSecret, has: async () => true, set: async () => true, delete: async () => true };
  const result = await runPlugin({ ...bundle, directory }, { credentials, httpOptions, timeoutMs: 5000 });
  assert.equal(result.status, "ok");
  assert.equal(calls, 0, "no request may leave the host for a mismatched credential domain");
  assert.match(String(result.value.plan), /^blocked:/);
  assert.doesNotMatch(String(result.value.plan), /SENT/);
});

test("Qoder quota reads run through host-injected bearer tokens only", TIMEOUT, async () => {
  const directory = path.join(ROOT, "plugins", "qoder-quota");
  const bundle = { ...await readPluginPackage(directory), directory };
  const saved = new Map([["global_token", fixtureSecret]]);
  const credentials = {
    get: async (_id, slot) => saved.get(slot) ?? null,
    has: async (_id, slot) => Boolean(saved.get(slot)),
    set: async (_id, slot, value) => saved.set(slot, value),
    delete: async (_id, slot) => saved.delete(slot),
  };
  const hosts = [];
  const httpOptions = {
    lookup: async () => [{ address: "8.8.8.8", family: 4 }],
    request: async (url, { headers }) => {
      hosts.push(url.hostname);
      assert.equal(headers.authorization, `Bearer ${fixtureSecret}`);
      assert.equal(headers["cosy-clienttype"], "10");
      return { status: 200, body: JSON.stringify({ displayMode: "qoder", qoderUsage: {
        userType: "pro", userQuota: { total: 20, used: 11 },
      } }) };
    },
  };
  const result = await runPlugin(bundle, { credentials, httpOptions, timeoutMs: 5000 });
  assert.deepEqual(hosts, ["openapi.qoder.com"]);
  assert.equal(result.value?.snapshots[0].windows[0].used, 11);
  assert.ok(!JSON.stringify(result.value).includes(fixtureSecret));
});

test("an expired WorkBuddy slot falls back to the desktop snapshot or reports unauthenticated", TIMEOUT, async () => {
  const directory = path.join(ROOT, "plugins", "workbuddy-quota");
  const bundle = { ...await readPluginPackage(directory), directory };
  const saved = new Map([
    ["global_oauth", JSON.stringify({ accessToken: "expired-token", expiresAt: 1, uid: "stale" })],
    ["global_desktop", JSON.stringify({ auth: { accessToken: fixtureSecret, expiresAt: Date.now() + 3_600_000 },
      account: { uid: "desktop-uid", enterpriseId: "ent-1" } })],
  ]);
  const credentials = {
    get: async (_id, slot) => saved.get(slot) ?? null,
    has: async (_id, slot) => Boolean(saved.get(slot)),
    set: async (_id, slot, value) => saved.set(slot, value),
    delete: async (_id, slot) => saved.delete(slot),
  };
  const httpOptions = {
    lookup: async () => [{ address: "8.8.8.8", family: 4 }],
    request: async (url, { headers }) => {
      assert.equal(url.hostname, "www.workbuddy.ai");
      assert.equal(headers.authorization, `Bearer ${fixtureSecret}`);
      assert.equal(headers["x-user-id"], "desktop-uid");
      assert.equal(headers["x-enterprise-id"], "ent-1");
      return { status: 200, body: JSON.stringify({ code: 0, data: {
        CreditGroups: [{ Kind: "plan_base", CycleTotalCapacity: 10, CycleUsedCapacity: 2 }],
      } }) };
    },
  };
  const result = await runPlugin(bundle, { credentials, httpOptions, timeoutMs: 5000 });
  assert.equal(result.value?.snapshots[0].windows[0].used, 2);
  saved.delete("global_desktop");
  saved.set("global_oauth", JSON.stringify({ accessToken: "expired-token", expiresAt: 1, uid: "stale" }));
  const expired = await runPlugin(bundle, { credentials, httpOptions, timeoutMs: 5000 });
  assert.equal(expired.value?.snapshots[0].status, "unauthenticated");
  assert.equal(expired.lastError.code, "credential_expired");
  assert.equal(expired.lastError.slot, "global_oauth");
  assert.equal(expired.lastError.httpStatus, null);
  assert.ok(!JSON.stringify(expired.value).includes("expired-token"));
});


test("CodeArts signs the exact requested resource with no trailing slash", TIMEOUT, async () => {
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const requests = [];
  await codeArtsQuota({
    credentials: { get: async () => JSON.stringify({ accessKey: "fixture-access", secretKey: fixtureSecret, securityToken: "fixture-token" }) },
    crypto: { sha256: hash, hmacSha256: (key, value) => createHmac("sha256", key).update(value).digest("hex") },
    http: { fetch: async (url, { headers }) => {
      const { hostname, pathname } = new URL(url);
      const access = headers.Authorization.match(/SignedHeaders=([^,]+),Signature=(.+)$/);
      const values = { ...headers, host: hostname };
      const canonical = ["GET", pathname, "", access[1].split(";").map((key) => key + ":" + values[key]).join("\n"),
        "", access[1], hash("")].join("\n");
      const signature = createHmac("sha256", fixtureSecret)
        .update(["SDK-HMAC-SHA256", headers["x-sdk-date"], hash(canonical)].join("\n")).digest("hex");
      assert.equal(access[2], signature);
      requests.push(pathname);
      return { status: 200, ok: true, json: async () => ({ code: 0 }) };
    } },
  });
  assert.equal(requests.length, 2);
});

test("plugin diagnostics expose closed-set details through registry.list", TIMEOUT, async (t) => {
  const root = await temp(t);
  const source = await writePackage(root, 'export async function quota(host) { return (await host.http.fetch("https://quota.example.com/", { credentialSlot: "token" })).json(); }');
  let status = 200;
  const registry = new PluginRegistry(path.join(root, "state"), { httpOptions: {
    lookup: async () => [{ address: "8.8.8.8", family: 4 }],
    request: async () => ({ status, body: fixtureSecret }),
  } });
  t.after(() => registry.close());
  const id = manifest.id;
  await registry.install((await registry.preview(source)).previewToken, true);
  await registry.setEnabled(id, true);
  await registry.configure(id, "token", { value: fixtureSecret });
  for (const [httpStatus, code] of [[200, "response_not_json"], [403, "http_403"]]) {
    status = httpStatus;
    await registry.start(id, "quota");
    await waitFor(async () => !(await registry.list())[0].running);
    const { lastError } = (await registry.list())[0];
    assert.deepEqual([lastError.code, lastError.slot, lastError.host, lastError.httpStatus],
      [code, "token", "quota.example.com", httpStatus]);
    assert.ok(lastError.messageZh && lastError.messageEn);
    assert.ok(!JSON.stringify(lastError).includes(fixtureSecret));
  }
});
