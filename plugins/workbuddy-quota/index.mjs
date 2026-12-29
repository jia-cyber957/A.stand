// Portions adapted from magpie-community/plugins under MIT. See LICENSE.
const SITE = {
  cn: { hosts: ["www.workbuddy.cn", "copilot.tencent.com"], platform: "workbuddy" },
  global: { hosts: ["www.workbuddy.ai"], platform: "workbuddy-ai" },
};
const APP = "5.9.3";
const SUMMARY = "/billing/meter/get-user-resource-summary";
const BASE_CODES = new Set(["002", "005", "003", "023", "026", "027", "043", "035", "039", "040"]);
const NUMERIC = /^\d+(?:\.\d+)?$/;

function count(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !NUMERIC.test(value.trim()))) return null;
  const result = Number(value);
  return Number.isFinite(result) && result >= 0 ? result : null;
}

function date(value) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) {
    return value.replace(" ", "T") + "+08:00";
  }
  return value;
}

function baseOf(item, summary, region) {
  const code = item.PackageCode;
  const packageNumber = /^TCACA_code_(\d{3})_/.exec(code)?.[1];
  return item.Kind === "plan_base" || Boolean(code && code === summary.SubscriptionPackageCode) ||
    BASE_CODES.has(packageNumber) || (region === "cn" && packageNumber === "008");
}

export function parseWorkBuddySummary(response, region = "cn", now = Date.now()) {
  if ((response?.code !== undefined && Number(response.code) !== 0) || !response || typeof response !== "object") {
    return { region, status: "unknown" };
  }
  const summary = response.data ?? response;
  const groups = Array.isArray(summary.CreditGroups) ? summary.CreditGroups : [];
  const packages = Array.isArray(summary.Packages) ? summary.Packages : [];
  const pools = { base: { used: 0, limit: 0, known: false }, extra: { used: 0, limit: 0, known: false } };
  const isBase = groups.length ? (item) => item.Kind === "plan_base" : (item) => baseOf(item, summary, region);
  for (const item of groups.length ? groups : packages) {
    if (!item || typeof item !== "object") continue;
    const limit = count(item.CycleTotalCapacity);
    const used = count(item.CycleUsedCapacity);
    const remaining = count(item.CycleRemainCapacity);
    if (limit === null || (used === null && remaining === null)) continue;
    const pool = isBase(item) ? pools.base : pools.extra;
    pool.limit += limit;
    pool.used += used ?? Math.max(0, limit - remaining);
    pool.known = true;
  }
  const resetsAt = packages.filter((item) => item && baseOf(item, summary, region))
    .map((item) => Date.parse(date(item.CycleEndTime))).filter((end) => end > now).sort((a, b) => a - b)[0];
  const { base, extra } = pools;
  const windows = [];
  if (base.known) windows.push({ label: "Base credits", used: base.used, limit: base.limit, unit: "credits", resetsAt });
  if (extra.known) windows.push({ label: "Extra credits", used: extra.used, limit: extra.limit, unit: "credits" });
  if (base.known || extra.known) windows.push({
    label: "Total credits", used: base.used + extra.used, limit: base.limit + extra.limit, unit: "credits", resetsAt,
  });
  const wallets = packages.filter((item) => item && count(item.CycleTotalCapacity) === null)
    .map((item) => count(item.CycleRemainCapacity)).filter((value) => value !== null);
  if (wallets.length) windows.push({ label: "Prepaid balance", remaining: wallets.reduce((sum, value) => sum + value, 0), unit: "credits" });
  return { region, plan: summary.PlanName || (summary.IsPaidUser === true ? "Paid" : summary.IsPaidUser === false ? "Free" : null), windows };
}

function expiry(value) {
  const numeric = count(value);
  if (numeric !== null) return numeric && (numeric < 1e11 ? numeric * 1000 : numeric);
  return Date.parse(value) || 0;
}

export function parseWorkBuddyDesktop(value) {
  try {
    const { auth, account } = JSON.parse(value);
    if (typeof auth?.accessToken !== "string" || !auth.accessToken || !account?.uid) return null;
    return { accessToken: auth.accessToken, expiresAt: expiry(auth.expiresAt), uid: String(account.uid),
      domain: auth.domain, enterpriseId: account.enterpriseId };
  } catch {
    return null;
  }
}

function stored(token, account) {
  if (typeof token?.accessToken !== "string" || !token.accessToken || !account?.uid) return null;
  const domain = typeof token.domain === "string" ? token.domain.replace(/^https?:\/\//i, "").split("/")[0] : undefined;
  return { accessToken: token.accessToken, expiresAt: expiry(token.expiresAt) || (count(token.expiresIn)
    ? Date.now() + Number(token.expiresIn) * 1000 : 0), uid: String(account.uid), domain,
    enterpriseId: account.enterpriseId, ...(typeof token.refreshToken === "string" && token.refreshToken ? { refreshToken: token.refreshToken } : {}) };
}

async function call(host, siteHost, route, { method = "GET", headers = {}, body, credentialSlot, credentialMode } = {}) {
  const result = await host.http.fetch(`https://${siteHost}${route}`, {
    method,
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": `WorkBuddy/${APP}`, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(credentialSlot === undefined ? {} : { credentialSlot }),
    ...(credentialMode === undefined ? {} : { credentialMode }),
  });
  const json = result.ok ? await result.json() : await result.json().catch(() => null);
  return { status: result.status, ok: result.ok && json && !Number(json.code), code: Number(json?.code), data: json?.data, json };
}

async function awaitGrant(host, siteHost, route, waitCode, headers, deadline) {
  let failures = 0;
  while (Date.now() < deadline) {
    let response;
    try { response = await call(host, siteHost, route, { headers }); } catch {
      if (++failures === 3) return null;
    }
    if (response) {
      failures = 0;
      if (response.ok && response.data && Object.keys(response.data).length) return response.data;
      if (!response.ok && response.code !== waitCode && ![408, 429].includes(response.status)) return null;
    }
    await host.sleep(1500);
  }
  return null;
}

export async function authorize(host, { option = "cn" } = {}) {
  if (!Object.hasOwn(SITE, option)) return { authorized: false };
  const site = SITE[option];
  const base = site.hosts[0];
  const started = await call(host, base, `/v2/plugin/auth/state?platform=${site.platform}`, {
    method: "POST", body: {}, headers: {
      "X-No-Authorization": "true", "X-No-User-Id": "true", "X-No-Enterprise-Id": "true", "X-No-Department-Info": "true",
    },
  });
  const { state, authUrl } = started.data || {};
  if (!started.ok || typeof state !== "string" || !state || typeof authUrl !== "string") return { authorized: false };
  const url = authUrl.split("#", 1)[0];
  const browserUrl = `${url}${url.includes("?") ? "&" : "?"}version=${APP}&loginSessionId=${await host.crypto.randomHex(16)}`;
  if (!await host.browser.open(browserUrl)) return { authorized: false };
  const deadline = Date.now() + 300_000;
  const query = `?state=${encodeURIComponent(state)}`;
  const token = await awaitGrant(host, base, `/v2/plugin/auth/token${query}`, 11217, {}, deadline);
  if (typeof token?.accessToken !== "string") return { authorized: false };
  const accountDomain = typeof token.domain === "string" ? token.domain.replace(/^https?:\/\//i, "").split("/")[0] : "";
  const account = await awaitGrant(host, base, `/v2/plugin/login/account${query}`, 12151, {
    Authorization: `Bearer ${token.accessToken}`, "X-Domain": accountDomain || base,
    "X-No-User-Id": "true", "X-No-Enterprise-Id": "true",
  }, deadline);
  const credential = stored(token, account);
  if (!credential) return { authorized: false };
  await host.credentials.set(`${option}_oauth`, JSON.stringify(credential));
  return { authorized: true };
}

async function readUsage(host, region) {
  const site = SITE[region];
  const oauth = `${region}_oauth`;
  const desktop = `${region}_desktop`;
  // The host owns the token: the worker only asks whether a credential exists and then names the
  // slots to inject. `oauth` first, then a desktop `.info` snapshot as the fallback.
  const configured = await Promise.all([host.credentials.has(oauth), host.credentials.has(desktop)]);
  if (!configured.some(Boolean)) return null;
  let last = { region, status: "error" };
  for (const siteHost of site.hosts) {
    const response = await call(host, siteHost, SUMMARY, {
      method: "POST", credentialSlot: [oauth, desktop], credentialMode: "workbuddy",
      headers: { "X-Product": "SaaS", "X-IDE-Type": "WorkBuddy" }, body: {},
    });
    if ([401, 403].includes(response.status)) {
      last = { region, status: "unauthenticated" };
      continue;
    }
    if (!response.ok) {
      last = { region, status: "error" };
      continue;
    }
    return parseWorkBuddySummary(response.json, region);
  }
  return last;
}

export async function quota(host) {
  const outcomes = await Promise.all(Object.keys(SITE).map(async (region) => {
    try { return await readUsage(host, region); } catch (error) {
      const { pluginCode: code, slot, host: targetHost, httpStatus } = error || {};
      const unauthenticated = ["credential_missing", "credential_expired"].includes(code);
      return { region, status: unauthenticated ? "unauthenticated" : "error",
        lastError: { code, slot, host: targetHost, httpStatus } };
    }
  }));
  const snapshots = outcomes.filter(Boolean).map((snapshot) => ({ ...snapshot, engineId: "codebuddy" }));
  return snapshots.length ? { snapshots } : {
    snapshots: [], status: "unauthenticated", lastError: { code: "credential_missing" },
  };
}
