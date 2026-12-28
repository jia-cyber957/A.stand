import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseMiniMaxUsage, readMiniMaxQuota, resolveMiniMaxCredential } from "../src/core/quotas/providers/minimax.mjs";
import { quotaStatusText } from "../src/desktop-ui/modals/quota-bars.js";
import { quotaSnapshot } from "../src/core/quotas/schema.mjs";

const TIMEOUT = 20_000;
const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-minimax-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const json = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};
const readJson = async (file) => {
  try { return JSON.parse(await fs.promises.readFile(file, "utf8")); } catch { return null; }
};
const authFile = (home, region) => path.join(home, ".minimax", "auth", "prod", region, "mcode-public", "auth.json");
const mmxFile = (home) => path.join(home, ".mmx", "config.json");
const record = (accessToken, expiresAtMs, accountId) => ({
  accessToken, refreshToken: "refresh-fixture", tokenType: "Bearer", clientId: "mcode-public",
  scopes: ["agent.default"], audience: "agent-backend", expiresAtMs, generation: 1, loginEpoch: "epoch-fixture",
  ...(accountId ? { accountId } : {}),
});
const live = () => Date.now() + 60_000;
const dead = () => Date.now() - 60_000;
const CN_URL = "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode";
const EN_URL = "https://platform.minimax.io/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode";
const ok = (json) => ({ response: { status: 200, ok: true }, json });

/**
 * LIVE-VERIFIED contract of the Open Platform coding-plan endpoint.
 *
 * Proven by a read-only probe of the real endpoint with the local `mcode` session on 2026-12-10
 * (GET only — no token refresh, no write to any external CLI config). The local account had no
 * coding-plan subscription, so the upstream answered HTTP 200 with this exact shape:
 *
 *   { "model_remains": null,
 *     "base_resp": { "status_code": 2062, "status_msg": "no active token plan subscription" } }
 *
 * Field names and types only — no values, no credentials. Two facts are therefore CONFIRMED:
 *   1. the endpoint's quota list is the top-level `model_remains` key (nullable);
 *   2. "no subscription" is the numeric code `base_resp.status_code === 2062`.
 * The per-model field names of a SUBSCRIBED response are NOT confirmed (no local account has a
 * plan), so an unreadable 200 must fail loudly instead of guessing — see the reverse cases.
 */
const LIVE_UNSUBSCRIBED_200 = {
  model_remains: null,
  base_resp: { status_code: 2062, status_msg: "no active token plan subscription" },
};

test("MiniMax: cn+en 双文件 + mmx config 时以 mcode 会话为准并打到 coding plan 端点", TIMEOUT, async (t) => {
  const home = temp(t);
  // 一个既没有 refresh token、access token 也已过期的 mmx 配置不能遮住仍然有效的 mcode 会话。
  json(mmxFile(home), { oauth: { access_token: "dead-mmx", expires_at: "2020-01-01T00:00:00Z" }, region: "cn" });
  json(authFile(home, "cn"), { records: { "mcode.cn": record("cn-live", live()) } });
  json(authFile(home, "en"), { records: { "mcode.en": record("en-dead", dead()) } });

  const resolved = await resolveMiniMaxCredential({ home, env: {}, readJson });
  assert.equal(resolved.source, "mcode");
  assert.equal(resolved.apiRegion, "cn");
  assert.equal(resolved.token, "cn-live");

  const calls = [];
  const snapshot = await readMiniMaxQuota({
    home, env: {}, readJson,
    run: async () => { throw Object.assign(new Error("missing"), { quotaCode: "unavailable" }); },
    // The `model_remains` KEY is confirmed by the live probe; the subscribed per-model field
    // names are not (see LIVE_UNSUBSCRIBED_200), so this stays the historical array shape.
    fetchJson: async (url, options) => { calls.push({ url, options }); return ok({ model_remains: [
      { model_name: "MiniMax-M2.5", current_interval_remaining_percent: 88, current_weekly_remaining_percent: 61 },
    ] }); },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, CN_URL);
  assert.equal(calls[0].options.headers.Authorization, "Bearer cn-live");
  assert.deepEqual(snapshot.windows.map((window) => window.remainingPercent), [88, 61]);
  assert.equal(quotaSnapshot({ provider: "minimax", source: "official_cli" }, snapshot).status, "ok");
});

test("MiniMax: 仅单文件（en）时按 en 区主机与凭据解析", TIMEOUT, async (t) => {
  const home = temp(t);
  json(authFile(home, "en"), { records: { "mcode.en": record("en-live", live()) } });

  const resolved = await resolveMiniMaxCredential({ home, env: {}, readJson });
  assert.equal(resolved.source, "mcode");
  assert.equal(resolved.apiRegion, "en");
  assert.equal(resolved.token, "en-live");

  const calls = [];
  await readMiniMaxQuota({
    home, env: {}, readJson,
    fetchJson: async (url, options) => { calls.push({ url, options }); return ok({ model_remains: [] }); },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, EN_URL);
  assert.equal(calls[0].options.headers.Authorization, "Bearer en-live");
});

test("MiniMax: 过期 token 判 unauthenticated 且不发任何请求", TIMEOUT, async (t) => {
  const home = temp(t);
  json(authFile(home, "cn"), { records: { "mcode.cn": record("cn-dead", dead()) } });

  const resolved = await resolveMiniMaxCredential({ home, env: {}, readJson });
  assert.equal(resolved.source, "mcode");
  assert.equal(resolved.expiresAt <= Date.now(), true);

  let requested = false;
  const snapshot = await readMiniMaxQuota({
    home, env: {}, readJson,
    fetchJson: async () => { requested = true; return ok({}); },
  });
  assert.equal(requested, false, "过期凭据绝不能向上游发请求");
  // 本机已存在凭据但 token 过期，必须报「已过期」，不能糊成「未配置」。
  assert.deepEqual(snapshot, { status: "unauthenticated", error: "mmx_token_expired" });
});

test("MiniMax: 可刷新的 mmx 会话仍优先，CLI 不可用时回落到 mcode 记录", TIMEOUT, async (t) => {
  const home = temp(t);
  json(mmxFile(home), { oauth: { access_token: "mmx-token", refresh_token: "mmx-refresh",
    expires_at: "2020-01-01T00:00:00Z" }, region: "en" });
  json(authFile(home, "cn"), { records: { "mcode.cn": record("cn-live", live()) } });
  json(authFile(home, "en"), { records: { "mcode.en": record("en-dead", dead()) } });

  const resolved = await resolveMiniMaxCredential({ home, env: {}, readJson });
  assert.equal(resolved.source, "mmx");
  assert.equal(resolved.apiRegion, "en");

  const calls = [];
  const snapshot = await readMiniMaxQuota({
    home, env: {}, readJson,
    run: async () => { throw Object.assign(new Error("missing"), { quotaCode: "unavailable" }); },
    fetchJson: async (url, options) => { calls.push({ url, options }); return ok({ model_remains: [
      { model_name: "MiniMax-M2.5", current_interval_remaining_percent: 42 },
    ] }); },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, CN_URL);
  assert.equal(calls[0].options.headers.Authorization, "Bearer cn-live");
  assert.equal(snapshot.windows[0].remainingPercent, 42);
});

test("MiniMax: mmx CLI 自身登录失效时回落到 mcode 会话", TIMEOUT, async (t) => {
  const home = temp(t);
  json(authFile(home, "cn"), { records: { "mcode.cn": record("cn-live", live()) } });
  const calls = [];
  const snapshot = await readMiniMaxQuota({
    home, env: {}, readJson,
    run: async () => JSON.stringify({ error: { code: 3, message: "OAuth session expired and could not be refreshed." } }),
    fetchJson: async (url, options) => { calls.push({ url, options }); return ok({ model_remains: [
      { model_name: "MiniMax-M2.5", current_interval_remaining_percent: 77 },
    ] }); },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, CN_URL);
  assert.equal(snapshot.windows[0].remainingPercent, 77);
});

test("MiniMax: 主号与副号各读各的会话（双区双号布局回归）", TIMEOUT, async (t) => {
  const main = temp(t);
  const backup = temp(t);
  json(mmxFile(main), { oauth: { access_token: "dead-mmx", expires_at: "2020-01-01T00:00:00Z" }, region: "cn" });
  json(authFile(main, "cn"), { records: { "mcode.cn": record("main-cn", live(), "acct-main") } });
  json(authFile(main, "en"), { records: { "mcode.en": record("main-en", live(), "acct-main") } });
  json(authFile(backup, "cn"), { records: { "mcode.cn": record("backup-cn", live(), "acct-backup") } });

  const mainResolved = await resolveMiniMaxCredential({ home: main, env: {}, readJson });
  const backupResolved = await resolveMiniMaxCredential({ home: backup, env: {}, readJson });
  assert.equal(mainResolved.token, "main-cn");
  assert.equal(mainResolved.apiRegion, "cn");
  assert.equal(backupResolved.token, "backup-cn");
  assert.notEqual(mainResolved.token, backupResolved.token);
  // 主号与副号必须落在不同的账号额度域，避免两账号互相串号。
  assert.notEqual(mainResolved.accountIdentity, backupResolved.accountIdentity);
  assert.ok(mainResolved.accountIdentity);
});

test("MiniMax: 真机确认的 coding plan 200 形状（model_remains=null + base_resp 2062）判未订阅", TIMEOUT, async (t) => {
  // The live payload is the only verified evidence of this endpoint's contract.
  assert.deepEqual(parseMiniMaxUsage(LIVE_UNSUBSCRIBED_200), { status: "not_subscribed" });
  // The numeric code alone must be enough — the prose message is not part of the contract.
  assert.deepEqual(parseMiniMaxUsage({ model_remains: null, base_resp: { status_code: 2062 } }),
    { status: "not_subscribed" });

  const home = temp(t);
  json(authFile(home, "cn"), { records: { "mcode.cn": record("cn-live", live()) } });
  const snapshot = await readMiniMaxQuota({
    home, env: {}, readJson,
    fetchJson: async () => ok(LIVE_UNSUBSCRIBED_200),
  });
  assert.equal(snapshot.status, "not_subscribed");
});

test("MiniMax: coding plan 的 model_remains 列表按上游语义解析（旧形状）", TIMEOUT, () => {
  // 上游明确拒绝该会话（token 失效/过期）时也必须是可区分的过期态。
  assert.deepEqual(parseMiniMaxUsage({ base_resp: { status_msg: "login fail: Please carry the API secret key" } }),
    { status: "unauthenticated", error: "mmx_token_expired" });
  // 真·没有凭据才报未配置。
  assert.deepEqual(parseMiniMaxUsage({ error: { code: 3, message: "No credentials found." } }),
    { status: "unauthenticated", error: "mmx_not_configured" });
  const plan = parseMiniMaxUsage({ model_remains: [{ model_name: "MiniMax-M2.5",
    current_interval_remaining_percent: 70, current_weekly_remaining_percent: 40 }] });
  assert.deepEqual(plan.windows.map((window) => window.remainingPercent), [70, 40]);
});

test("MiniMax: 200 但字段不认识 → unrecognized_response，绝不静默 unknown/无额度", TIMEOUT, async (t) => {
  const home = temp(t);
  json(authFile(home, "cn"), { records: { "mcode.cn": record("cn-live", live()) } });
  const snapshot = await readMiniMaxQuota({
    home, env: {}, readJson,
    // A subscribed-looking 200 whose quota list we cannot read must surface as an error.
    fetchJson: async () => ok({ base_resp: { status_code: 0, status_msg: "success" },
      some_new_quota_field: { entries: [{ percent_left: 42 }] } }),
  });
  assert.equal(snapshot.status, "error");
  assert.equal(snapshot.error, "unrecognized_response");
  const normalized = quotaSnapshot({ provider: "minimax", source: "official_cli" }, snapshot);
  assert.equal(normalized.usageKnown, false);
  assert.equal(normalized.displayMode, "none");
  assert.equal(normalized.status, "error");
  // A quota list without any percentage is equally unreadable.
  const empty = await readMiniMaxQuota({
    home, env: {}, readJson,
    fetchJson: async () => ok({ model_remains: null, base_resp: { status_code: 0 } }),
  });
  assert.equal(empty.status, "error");
  assert.equal(empty.error, "unrecognized_response");
});

test("MiniMax: 404 归 request_failed，不再被当成未订阅", TIMEOUT, async (t) => {
  const home = temp(t);
  json(authFile(home, "cn"), { records: { "mcode.cn": record("cn-live", live()) } });
  const drifted = await readMiniMaxQuota({
    home, env: {}, readJson,
    fetchJson: async () => ({ response: { status: 404, ok: false }, json: null }),
  });
  assert.equal(drifted.status, "error");
  assert.equal(drifted.error, "request_failed");
  // 402 stays the upstream's "no coding-plan subscription" answer.
  const unpaid = await readMiniMaxQuota({
    home, env: {}, readJson,
    fetchJson: async () => ({ response: { status: 402, ok: false }, json: null }),
  });
  assert.equal(unpaid.status, "not_subscribed");
});

test("[#43] MiniMax: 过期 / 无登录记录 / auth 拒绝 / 已登录无订阅四态文案互不混淆", TIMEOUT, () => {
  // Backend keeps the states apart; the presenter must surface each one in its own words.
  assert.match(quotaStatusText("unauthenticated", "mmx_token_expired"), /登录已过期.*重新登录/);
  assert.match(quotaStatusText("unauthenticated", "mmx_not_configured"), /尚未登录/);
  assert.equal(quotaStatusText("not_subscribed", ""), "未订阅");
  assert.equal(quotaStatusText("unauthenticated", ""), "需要登录或配置凭据");
  // An upstream auth refusal is an expired/rejected session, never "never configured".
  assert.deepEqual(parseMiniMaxUsage({ error: { message: "unauthorized: token rejected" } }),
    { status: "unauthenticated", error: "mmx_token_expired" });
  assert.deepEqual(parseMiniMaxUsage({ error: { message: "No credentials found." } }),
    { status: "unauthenticated", error: "mmx_not_configured" });
});

test("MiniMax: coding plan 端点返回 401 时判未登录", TIMEOUT, async (t) => {
  const home = temp(t);
  json(authFile(home, "cn"), { records: { "mcode.cn": record("cn-live", live()) } });
  const snapshot = await readMiniMaxQuota({
    home, env: {}, readJson,
    fetchJson: async () => ({ response: { status: 401, ok: false }, json: null }),
  });
  assert.equal(snapshot.status, "unauthenticated");
});
