import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  ANCHORED_SLOT_RE, anchoredSlotKey, codeArtsIdentityHashes, codeBuddyIdentityHashes,
  credentialIdentityHashes, derivePluginCredentialAnchor, parseAnchoredSlot, qoderIdentityHashes,
} from "../src/core/plugins/account-anchors.mjs";
import { PluginCredentials } from "../src/core/plugins/credentials.mjs";
import { createPluginHttp } from "../src/core/plugins/http-toolbox.mjs";
import { validateManifest } from "../src/core/plugins/manifest.mjs";
import { PluginRegistry } from "../src/core/plugins/registry.mjs";
import { createPluginOperations, runPlugin } from "../src/core/plugins/runner.mjs";
import { readPluginPackage, pluginPaths } from "../src/core/plugins/storage.mjs";
import { pluginQuotaBindings, pluginQuotaProjection } from "../src/core/quotas/plugin-bridge.mjs";
import { resolvePluginBinding, unifiedQuotaItems } from "../src/core/quotas/merge.mjs";
import { officialQuotaTargets } from "../src/core/quotas/targets.mjs";
import { codeBuddyLogins, parseCodeBuddyInfo } from "../src/core/quotas/providers/codebuddy.mjs";
import { probeCodebuddyAccount } from "../src/core/cli-profiles/probes/codebuddy.mjs";
import { resolveProfileDir } from "../src/core/cli-profiles.mjs";
import { MINIMAX_TRUSTED_PACKAGE_DIGEST } from "../src/core/plugins/minimax-broker.mjs";
import { isTrustedDoubaoEntry } from "../src/core/plugins/doubao-web-auth.mjs";
import { bundledQuotaDigests } from "../src/core/plugins/bundled.mjs";
import { quotaScope, quotaSnapshot } from "../src/core/quotas/schema.mjs";

const TIMEOUT = { timeout: 30_000 };
const digest = (value) => createHash("sha256").update(value).digest("hex");
const ROOT = path.resolve(import.meta.dirname, "..");

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "astand-multiacct-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function wbCred(uid, token, extra = {}) {
  return JSON.stringify({ accessToken: token, expiresAt: Date.now() + 3_600_000, uid,
    domain: "www.workbuddy.cn", enterpriseId: "ent-shared", ...extra });
}

const httpMock = (respond) => ({
  lookup: async () => [{ address: "8.8.8.8", family: 4 }],
  request: async (url, options) => respond(url, options),
});

test("anchor derivation is deterministic, account-specific, and strict slot syntax", TIMEOUT, () => {
  const a1 = derivePluginCredentialAnchor("workbuddy-quota", "cn_oauth", wbCred("u1", "token-one"));
  const a2 = derivePluginCredentialAnchor("workbuddy-quota", "cn_oauth", wbCred("u1", "token-refreshed"));
  const b = derivePluginCredentialAnchor("workbuddy-quota", "cn_oauth", wbCred("u2", "token-two"));
  assert.match(a1, /^[a-f0-9]{24}$/);
  assert.equal(a1, a2, "token refresh of the same account keeps the same anchor");
  assert.notEqual(a1, b, "second account in the same region gets a different anchor");
  assert.equal(derivePluginCredentialAnchor("workbuddy-quota", "cn_oauth", wbCred("u1", "t", { domain: "www.workbuddy.ai" })) !== a1, true);
  const slot = anchoredSlotKey("cn_oauth", a1);
  assert.equal(slot, `acct:cn_oauth:${a1}`);
  assert.deepEqual(parseAnchoredSlot(slot), { baseSlot: "cn_oauth", anchorHash: a1 });
  assert.equal(ANCHORED_SLOT_RE.test("acct:cn_oauth:ABC"), false);
  assert.equal(parseAnchoredSlot("acct:cn_oauth:short"), null);
  assert.equal(parseAnchoredSlot("acct:CN:abcdef123456"), null);

  const qa = derivePluginCredentialAnchor("qoder-quota", "global_token", "qoder-token-a");
  assert.equal(qa, derivePluginCredentialAnchor("qoder-quota", "global_token", "qoder-token-a"));
  assert.notEqual(qa, derivePluginCredentialAnchor("qoder-quota", "cn_token", "qoder-token-a"), "region separates Qoder anchors");
  assert.notEqual(qa, derivePluginCredentialAnchor("qoder-quota", "global_token", "qoder-token-b"));
  const ca = derivePluginCredentialAnchor("codearts-quota", "sts", JSON.stringify({ accessKey: "AK1", userId: "ca1", station: "cn" }));
  assert.ok(ca);
  assert.notEqual(ca, derivePluginCredentialAnchor("codearts-quota", "sts", JSON.stringify({ accessKey: "AK2", userId: "ca2", station: "cn" })));
  assert.notEqual(ca, derivePluginCredentialAnchor("codearts-quota", "sts", JSON.stringify({ accessKey: "AK1", userId: "ca1", station: "international" })));
  assert.equal(derivePluginCredentialAnchor("sign-fixture", "sts", "not-json"), null, "other plugins never anchor on sts name alone");
});

test("PluginCredentials anchors writes, keeps distinct accounts, cleans duplicate legacy and removes cleanly", TIMEOUT, async (t) => {
  const root = await tempDir(t);
  const vault = new PluginCredentials(pluginPaths(root));
  const id = "workbuddy-quota";
  // Legacy base slot holds account A; writing account A anchored migrates/cleans duplicate legacy.
  await vault.set(id, "cn_desktop", wbCred("ua", "legacy-a"));
  const credA = wbCred("ua", "anchored-a");
  const credB = wbCred("ub", "anchored-b");
  const slotA = await vault.setAnchored(id, "cn_desktop", credA);
  assert.match(slotA, /^acct:cn_desktop:[a-f0-9]{24}$/);
  assert.equal(await vault.get(id, "cn_desktop"), null, "same-anchor legacy entry cleaned up");
  assert.equal(await vault.get(id, slotA), credA);

  // Different legacy account B stays alongside anchored A; then write B anchored -> two accounts coexist.
  const legacyB = wbCred("ub", "legacy-b");
  await vault.set(id, "cn_desktop", legacyB);
  await vault.setAnchored(id, "cn_desktop", wbCred("ua", "anchored-a-renewed"));
  assert.equal(await vault.get(id, "cn_desktop"), legacyB, "different-account legacy entry kept");
  const slotB = await vault.setAnchored(id, "cn_desktop", credB);
  assert.notEqual(slotA, slotB);
  assert.equal(await vault.get(id, "cn_desktop"), null, "after B anchored, its matching legacy entry is cleaned");

  const slots = await vault.listSlots(id, "acct:cn_desktop:");
  assert.deepEqual(slots, [slotA, slotB].sort());
  assert.ok((await vault.listSlots(id)).every((s) => typeof s === "string" && !s.includes("/")));

  await vault.removeSlot(id, slotA);
  assert.equal(await vault.get(id, slotA), null);
  assert.equal(await vault.get(id, slotB), credB);
  await vault.removeSlot(id, "cn_desktop");
  assert.deepEqual(await vault.listSlots(id), []);
});

test("anchored slots inherit declared slot domain, domainScoped, localSign and http allowlist checks", TIMEOUT, async (t) => {
  const root = await tempDir(t);
  const vault = new PluginCredentials(pluginPaths(root));
  const manifest = validateManifest({
    id: "workbuddy-quota", name: "WB", version: "1.0.0", author: "Test", license: "MIT", entry: "index.mjs",
    allowedDomains: ["www.workbuddy.cn", "www.workbuddy.ai", "sts.example.com"],
    credentials: [
      { id: "cn_oauth", label: "CN OAuth", domains: ["www.workbuddy.cn"], internal: true },
      { id: "sts", label: "STS", localSign: true },
    ],
  });
  const anchor = "a".repeat(24);
  const slot = `acct:cn_oauth:${anchor}`;
  await vault.set(vault && manifest.id, slot, wbCred("u-cn", "secret-token-cn"));
  const stsSlot = `acct:sts:${anchor}`;
  await vault.set(manifest.id, stsSlot, "sts-json-secret");

  const http = createPluginHttp(manifest, vault, httpMock(async (url, options) => {
    assert.equal(options.headers.authorization, "Bearer secret-token-cn");
    assert.equal(options.headers["x-user-id"], "u-cn");
    return { status: 200, body: "{}" };
  }));
  const ok = await http("https://www.workbuddy.cn/billing/meter/get-user-resource-summary", { credentialSlot: slot, credentialMode: "workbuddy" });
  assert.equal(ok.slot, slot);
  // Hostname outside declaredSlot.domains fails closed before any request.
  await assert.rejects(http("https://www.workbuddy.ai/billing/meter/get-user-resource-summary",
    { credentialSlot: slot, credentialMode: "workbuddy" }), { pluginCode: "domain_not_allowed" });
  // Undeclared or malformed anchored slots fail closed.
  await assert.rejects(http("https://www.workbuddy.cn/x", { credentialSlot: `acct:other_slot:${anchor}` }), /Undeclared/);
  await assert.rejects(http("https://www.workbuddy.cn/x", { credentialSlot: "acct:cn_oauth:nothex" }), /Undeclared/);

  let changed = 0;
  const ops = createPluginOperations({ manifest, credentials: vault, action: "quota",
    signal: AbortSignal.timeout(5000), remember() {}, onCredentialChange: () => { changed++; }, approvedSpecial: false });
  await assert.rejects(ops["credentials.get"](slot), { pluginCode: "domain_not_allowed" });
  await assert.rejects(ops["credentials.get"](stsSlot), { pluginCode: "special_permission_required" });
  const listed = await ops["credentials.list"]();
  assert.deepEqual(listed, [stsSlot, slot].sort());
  assert.ok(!JSON.stringify(listed).includes("secret"));

  const signOps = createPluginOperations({ manifest, credentials: vault, action: "quota",
    signal: AbortSignal.timeout(5000), remember() {}, approvedSpecial: true });
  assert.equal(await signOps["credentials.get"](stsSlot), "sts-json-secret");
  // Worker credentials.set on a base slot auto-anchors instead of overwriting.
  const opsB = createPluginOperations({ manifest, credentials: vault, action: "quota",
    signal: AbortSignal.timeout(5000), remember() {}, onCredentialChange: () => { changed++; } });
  await opsB["credentials.set"]("cn_oauth", wbCred("u-second", "second-oauth-token"));
  assert.equal((await vault.listSlots(manifest.id, "acct:cn_oauth:")).length, 2);
  assert.ok(changed >= 1);
});

test("host.credentials.list works inside an isolated worker and exposes only slot names", TIMEOUT, async (t) => {
  const root = await tempDir(t);
  const source = path.join(root, "pkg");
  await fs.mkdir(source, { recursive: true });
  const meta = { id: "plain-list", name: "List", version: "1.0.0", author: "Test", license: "MIT", entry: "index.mjs",
    allowedDomains: ["api.example.com"], credentials: [{ id: "plain", label: "Plain" }] };
  await fs.writeFile(path.join(source, "plugin.json"), JSON.stringify(meta));
  await fs.writeFile(path.join(source, "index.mjs"),
    "export async function quota(host) { const list = await host.credentials.list(); return { list, tokenValue: await host.credentials.get('plain') }; }");
  const vault = new PluginCredentials(pluginPaths(root));
  const secret = "super-private-value-987654";
  await vault.set("plain-list", "plain", secret);
  const bundle = { ...await readPluginPackage(source), directory: source };
  const result = await runPlugin(bundle, { credentials: vault, timeoutMs: 8000 });
  assert.equal(result.status, "ok", JSON.stringify(result.lastError));
  assert.deepEqual(result.value.list, ["plain"]);
  assert.equal(result.value.tokenValue, secret, "non-scoped slot still readable by its worker");
  assert.ok(!JSON.stringify(result.value.list).includes(secret));
});

test("WorkBuddy multi-account worker snapshots bind host-verified to exact native CodeBuddy cards", TIMEOUT, async (t) => {
  const home = await tempDir(t);
  const dataDir = path.join(home, "data");
  const env = { HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, "AppData", "Local"), PATH: process.env.PATH };
  const writeInfo = (dir, name, uid, token, extra = {}) => fs.mkdir(dir, { recursive: true }).then(() => fs.writeFile(path.join(dir, name), JSON.stringify({
    account: { uid, enterpriseId: "ent1", nickname: `Nick-${uid}`, email: `${uid}@example.test`, ...extra },
    auth: { accessToken: token, expiresAt: Date.now() + 3_600_000, domain: "www.codebuddy.cn" }, lastLogin: true,
  })));
  const extDir = path.join(home, "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth");
  await writeInfo(extDir, "a.info", "uid-cn-a", "native-token-a");
  await writeInfo(path.join(home, ".codebuddy", "local_storage"), "entry_extra.info", "uid-local-only", "native-token-extra");
  const profileDir = resolveProfileDir(dataDir, "codebuddy", "work");
  await writeInfo(path.join(profileDir, "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth"),
    "work.info", "uid-cn-b", "native-token-b");

  const logins = await codeBuddyLogins(home, env);
  assert.equal(logins.length, 2, "all valid .info files across both auth and local_storage dirs are read");
  assert.ok(logins.every((l) => l.uid && l.accessToken && l.domain && l.region === "cn" && l.nickname && l.email && l.expiresAt > Date.now()));
  assert.equal(probeCodebuddyAccount(home).loggedIn, true);

  const store = { dataDir, settings: { cliAccountProfiles: { codebuddy: [{ id: "default", label: "主" }, { id: "work", label: "备1" }] } },
    getRoleConfig: () => ({ queue: [] }) };
  const targets = await officialQuotaTargets(store, env, home, (row) => row.provider === "codebuddy");
  assert.equal(targets.length, 2);
  const targetA = targets.find((row) => row.profileId === "default");
  const targetB = targets.find((row) => row.profileId === "work");
  assert.equal(targetA.accountRegion, "cn");
  assert.ok(targetA.bindingIdentities.includes(digest("codebuddy:cn:uid-cn-a")));
  assert.ok(targetA.bindingIdentities.includes(digest("codebuddy-uid:uid-cn-a")));
  assert.ok(targetA.bindingIdentities.includes(digest("native-token-a")));
  assert.ok(targetB.bindingIdentities.includes(digest("codebuddy:cn:uid-cn-b")));
  // Native provider can still read each profile's own credential by buddyIdentity.
  assert.equal(parseCodeBuddyInfo(await fs.readFile(path.join(extDir, "a.info"), "utf8")).uid, "uid-cn-a");

  const registry = new PluginRegistry(path.join(home, "plugins-state"), { httpOptions: httpMock(async (url, options) => {
    if (url.hostname !== "www.workbuddy.cn" && url.hostname !== "copilot.tencent.com") return { status: 403, body: "{}" };
    const used = options.headers.authorization;
    if (used === "Bearer oauth-a-token") return { status: 200, body: JSON.stringify({ code: 0, data: { PlanName: "ProA", CreditGroups: [{ Kind: "plan_base", CycleTotalCapacity: 100, CycleUsedCapacity: 10 }] } }) };
    if (used === "Bearer oauth-b-token") return { status: 200, body: JSON.stringify({ code: 0, data: { PlanName: "ProB", CreditGroups: [{ Kind: "plan_base", CycleTotalCapacity: 100, CycleUsedCapacity: 40 }] } }) };
    if (used === "Bearer token-c-only") return { status: 200, body: JSON.stringify({ code: 0, data: { PlanName: "ProC", CreditGroups: [{ Kind: "plan_base", CycleTotalCapacity: 100, CycleUsedCapacity: 70 }] } }) };
    return { status: 401, body: "{}" };
  }) });
  t.after(() => registry.close());
  const dir = path.join(ROOT, "plugins", "workbuddy-quota");
  await registry.install((await registry.preview(dir)).previewToken, true);
  await registry.setEnabled("workbuddy-quota", true);
  const id = "workbuddy-quota";
  // Account A has BOTH OAuth and desktop anchored under the same account anchor.
  const credA = JSON.stringify({ accessToken: "oauth-a-token", expiresAt: Date.now() + 3_600_000, uid: "uid-cn-a", enterpriseId: "ent1", domain: "www.codebuddy.cn", email: "uid-cn-a@example.test" });
  const desktopA = JSON.stringify({ auth: { accessToken: "desktop-a-token", expiresAt: Date.now() + 3_600_000, domain: "www.workbuddy.cn" }, account: { uid: "uid-cn-a", enterpriseId: "ent1", email: "uid-cn-a@example.test" } });
  const credB = JSON.stringify({ accessToken: "oauth-b-token", expiresAt: Date.now() + 3_600_000, uid: "uid-cn-b", enterpriseId: "ent1", domain: "www.workbuddy.cn" });
  const credC = JSON.stringify({ accessToken: "token-c-only", expiresAt: Date.now() + 3_600_000, uid: "uid-unmatched", enterpriseId: "ent1", domain: "www.workbuddy.cn" });
  const slotOA = await registry.credentials.setAnchored(id, "cn_oauth", credA);
  const slotDA = await registry.credentials.setAnchored(id, "cn_desktop", desktopA);
  assert.equal(slotOA.split(":").pop(), slotDA.split(":").pop(), "same account OAuth and desktop share anchor hash");
  await registry.credentials.setAnchored(id, "cn_oauth", credB);
  await registry.credentials.set(id, "cn_desktop", credC); // legacy slot for account C
  assert.equal((await registry.automaticQuotaTargets()).includes(id), true);
  const listedBefore = (await registry.list()).find((row) => row.id === id);
  assert.ok(listedBefore.configuredSlots.includes("cn_oauth") && listedBefore.configuredSlots.includes("cn_desktop"));

  await registry.start(id, "quota");
  await registry.activity.get(id)?.task;
  const row = (await registry.list()).find((item) => item.id === id);
  assert.equal(row.status, "ok", JSON.stringify(row.lastError));
  assert.equal(row.snapshots.length, 3, "OAuth+desktop of A fuse into one slot group; B and C stay distinct");
  assert.equal(new Set(row.snapshots.map((s) => s.accountScope)).size, 3);
  assert.ok(!JSON.stringify(row).includes("oauth-a-token") && !JSON.stringify(row).includes("oauth-b-token"));

  const official = targets.map((target) => ({ ...target, refreshing: false,
    snapshot: quotaSnapshot(target, { status: "not_subscribed" }) }));
  const items = unifiedQuotaItems(official, [{ id, enabled: true, running: null, status: row.status, snapshots: row.snapshots }],
    store, { bindings: registry.quotaBindings(), officialTargets: targets });
  const fusedA = items.find((item) => item.profileId === "default" && item.accountScope === targetA.accountScope);
  const fusedB = items.find((item) => item.profileId === "work" && item.accountScope === targetB.accountScope);
  assert.ok(fusedA && fusedB, "each WorkBuddy account fused onto its exact native card");
  assert.equal(fusedA.accountLabel, "主");
  assert.equal(fusedB.accountLabel, "备1");
  assert.equal(fusedA.windows[0]?.used, 10);
  assert.equal(fusedB.windows[0]?.used, 40);
  assert.equal(items.filter((item) => item.accountScope === targetA.accountScope).length, 1, "no duplicate default card");
  assert.equal(items.filter((item) => item.accountScope === targetB.accountScope).length, 1, "no duplicate work card");
  assert.equal(items.length, 3, "unmatched account C remains its own independent plugin reading");
});

test("Qoder multi-account tokens never overwrite and bind to native qoder / qoder-cn targets", TIMEOUT, async (t) => {
  const home = await tempDir(t);
  await fs.mkdir(path.join(home, ".qoder", ".auth"), { recursive: true });
  await fs.writeFile(path.join(home, ".qoder", ".auth", "user"), "qoder-native-global-token\n");
  await fs.mkdir(path.join(home, ".qoder-cn", ".auth"), { recursive: true });
  await fs.writeFile(path.join(home, ".qoder-cn", ".auth", "user"), "qoder-native-cn-token");
  const store = { dataDir: path.join(home, "data"), settings: {}, getRoleConfig: () => ({ queue: [] }) };
  const env = { HOME: home, USERPROFILE: home };
  const targets = (await officialQuotaTargets(store, env, home, (row) => row.provider === "qoder" || row.provider === "qoder-cn"))
    .filter((row) => row.profileId === "default");
  const tGlobal = targets.find((row) => row.provider === "qoder");
  const tCn = targets.find((row) => row.provider === "qoder-cn");
  assert.ok(tGlobal.bindingIdentities.length && tCn.bindingIdentities.length);

  const registry = new PluginRegistry(path.join(home, "plugins-state"), { httpOptions: httpMock(async (url, options) => {
    const token = options.headers.authorization.replace("Bearer ", "");
    const used = token === "qoder-native-global-token" ? 3 : token === "qoder-extra-global" ? 7 : 11;
    return { status: 200, body: JSON.stringify({ displayMode: "qoder", qoderUsage: { userType: "pro",
      userQuota: { total: 20, used } } }) };
  }) });
  t.after(() => registry.close());
  const dir = path.join(ROOT, "plugins", "qoder-quota");
  await registry.install((await registry.preview(dir)).previewToken, true);
  await registry.setEnabled("qoder-quota", true);
  await registry.configure("qoder-quota", "global_token", { value: "qoder-native-global-token" });
  await registry.configure("qoder-quota", "global_token", { value: "qoder-extra-global" });
  await registry.configure("qoder-quota", "cn_token", { value: "qoder-native-cn-token" });
  assert.equal((await registry.credentials.listSlots("qoder-quota", "acct:global_token:")).length, 2, "two global tokens coexist");
  await registry.start("qoder-quota", "quota");
  await registry.activity.get("qoder-quota")?.task;
  const row = (await registry.list()).find((item) => item.id === "qoder-quota");
  assert.equal(row.snapshots.length, 3, "2 global accounts + 1 cn account");
  const items = unifiedQuotaItems([], [{ id: "qoder-quota", enabled: true, running: null, snapshots: row.snapshots }],
    store, { bindings: registry.quotaBindings(), officialTargets: targets });
  const globalFused = items.filter((item) => item.accountScope === tGlobal.accountScope);
  const cnFused = items.filter((item) => item.accountScope === tCn.accountScope);
  assert.equal(globalFused.length, 1, "global token bound to qoder target");
  assert.equal(globalFused[0].windows[0].used, 3);
  assert.equal(cnFused.length, 1, "cn token bound to qoder-cn target");
  assert.equal(cnFused[0].windows[0].used, 11);
  assert.ok(items.some((item) => item.source === "plugin" && item.accountScope !== tGlobal.accountScope), "extra account stays separate");
});

test("CodeArts multiple STS accounts sign independently without overwrite and fail closed on ambiguity", TIMEOUT, async (t) => {
  const dir = path.join(ROOT, "plugins", "codearts-quota");
  const bundle = { ...await readPluginPackage(dir), directory: dir };
  const root = await tempDir(t);
  const vault = new PluginCredentials(pluginPaths(root));
  const manifest = bundle.manifest;
  const s1 = JSON.stringify({ accessKey: "STS-AK-ONE", secretKey: "sts-secret-one", securityToken: "tok1", station: "international" });
  const s2 = JSON.stringify({ accessKey: "STS-AK-TWO", secretKey: "sts-secret-two", securityToken: "tok2", station: "international" });
  await vault.setAnchored("codearts-quota", "sts", s1);
  await vault.setAnchored("codearts-quota", "sts", s2);
  assert.equal((await vault.listSlots("codearts-quota", "acct:sts:")).length, 2);

  const seen = new Set();
  const httpOptions = {
    lookup: async () => [{ address: "8.8.8.8", family: 4 }],
    request: async (url, { headers }) => {
      const access = /Access=([^,]+)/.exec(headers.authorization)[1];
      seen.add(access);
      return { status: 200, body: JSON.stringify({ code: 0, data: { package: { package_name_en: access },
        metrics: [{ name: "usageTotalPackageCredit", package_credit_amount: 10, package_credit_remain: 8 }] } }) };
    },
  };
  const result = await runPlugin(bundle, { credentials: vault, approvedSpecial: true, httpOptions, timeoutMs: 8000 });
  assert.equal(result.status, "ok", JSON.stringify(result.lastError));
  assert.deepEqual([...seen].sort(), ["STS-AK-ONE", "STS-AK-TWO"]);
  const projected = pluginQuotaProjection(manifest, result);
  assert.equal(projected.length, 2);
  const bindings = pluginQuotaBindings(manifest, result, projected);
  assert.equal(bindings.length, 2);

  const mkTarget = (id, raw) => ({ provider: "codearts", source: "official_api", profileId: id, region: "default",
    accountScope: quotaScope(id), accountLabel: id, accountVerified: true, bindingIdentities: codeArtsIdentityHashes(raw) });
  const target1 = mkTarget("main", s1);
  const target2 = mkTarget("backup", s2);
  const resolved = bindings.map((entry) => resolvePluginBinding(entry, [target1, target2])).filter(Boolean);
  assert.equal(resolved.length, 2);
  assert.notEqual(resolved[0].accountScope, resolved[1].accountScope);
  // Ambiguity (two native profiles sharing one anchor) or zero match never guesses.
  const ambiguous = mkTarget("clone", s1);
  assert.equal(resolvePluginBinding(bindings[0], [target1, ambiguous]), null);
  assert.equal(resolvePluginBinding(bindings[0], [mkTarget("other", s2)]), null);
});

test("host bindings ignore forged worker hashes and bundled/minimax/doubao digests stay valid", TIMEOUT, async () => {
  // Worker output claims an official hash, but host never injected that credential.
  const manifest = validateManifest({ id: "minimax-credits", name: "M", version: "1.0.0", author: "T", license: "MIT",
    entry: "index.mjs", allowedDomains: ["agent.minimax.cn"],
    credentials: [{ id: "cn_token", label: "T", domains: ["agent.minimax.cn"] }],
    quotaBinding: { engineId: "minimax", region: "default", credentialSlot: "cn_token" } });
  const forged = digest("real-official-token");
  assert.deepEqual(pluginQuotaBindings(manifest, { status: "ok", credentialHashes: {},
    value: { credentialHashes: { cn_token: [forged] } } }, [{ accountScope: "s", region: "default" }]), []);

  // Multi-account bridge without host-injected hashes never emits binding even with forged worker fields.
  const wbManifest = validateManifest(JSON.parse(await fs.readFile(path.join(ROOT, "plugins/workbuddy-quota/plugin.json"), "utf8")));
  assert.deepEqual(pluginQuotaBindings(wbManifest, { status: "ok", credentialHashes: {}, credentialAnchorHashes: {},
    value: {} }, [{ accountScope: "s", region: "cn", slot: "acct:cn_oauth:" + "b".repeat(24) }]), []);

  for (const id of ["minimax-credits", "doubao-quota", "workbuddy-quota", "qoder-quota", "codearts-quota"]) {
    const pkg = await readPluginPackage(path.join(ROOT, "plugins", id));
    assert.equal(bundledQuotaDigests[id], pkg.digest, `${id} bundled digest matches repository package`);
    if (id === "minimax-credits") assert.equal(pkg.digest, MINIMAX_TRUSTED_PACKAGE_DIGEST);
    if (id === "doubao-quota") assert.equal(isTrustedDoubaoEntry({ manifest: pkg.manifest, digest: pkg.digest }), true);
  }
  assert.ok(codeBuddyIdentityHashes({ uid: "u", region: "cn" }).length && qoderIdentityHashes("tok", "global").length &&
    credentialIdentityHashes("qoder-quota", "global_token", "tok").length);
});
