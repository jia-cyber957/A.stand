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

function cleanMeta(value, max = 160) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) : "";
}

function stored(token, account) {
  if (typeof token?.accessToken !== "string" || !token.accessToken || !account?.uid) return null;
  const domain = cleanMeta(typeof token.domain === "string" ? token.domain : account.domain, 256)
    .replace(/^https?:\/\//i, "").split("/")[0] || undefined;
  const email = cleanMeta(account.email, 200);
  const nickname = cleanMeta(account.nickname, 80);
  return { accessToken: token.accessToken, expiresAt: expiry(token.expiresAt) || (count(token.expiresIn)
    ? Date.now() + Number(token.expiresIn) * 1000 : 0), uid: String(account.uid), domain,
    enterpriseId: cleanMeta(account.enterpriseId, 128) || undefined,
    ...(email ? { email } : {}), ...(nickname ? { nickname } : {}),
    ...(typeof token.refreshToken === "string" && token.refreshToken ? { refreshToken: token.refreshToken } : {}) };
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
  const usedSlot = result.slot || (typeof credentialSlot === "string" ? credentialSlot : credentialSlot?.[0]) || undefined;
  return { status: result.status, ok: result.ok && json && !Number(json.code), code: Number(json?.code), data: json?.data, json, slot: usedSlot };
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

const ANCHORED_RE = /^acct:([a-z0-9_-]{1,40}):([a-f0-9]{12,64})$/;
const anchorMeta = (anchorHash) => anchorHash
  ? { accountKey: anchorHash, accountLabel: "账号·" + anchorHash.slice(0, 6) } : {};

async function regionGroups(host, region, listed) {
  const oauth = `${region}_oauth`;
  const desktop = `${region}_desktop`;
  const anchored = new Map();
  for (const slot of listed) {
    const match = typeof slot === "string" ? ANCHORED_RE.exec(slot) : null;
    if (!match || (match[1] !== oauth && match[1] !== desktop)) continue;
    const group = anchored.get(match[2]) || { anchorHash: match[2] };
    if (match[1] === oauth) group.oauth = slot;
    else group.desktop = slot;
    anchored.set(match[2], group);
  }
  for (const group of anchored.values()) {
    // OAuth first, desktop .info snapshot for the same account anchor as fallback.
    group.slots = [group.oauth, group.desktop].filter(Boolean);
  }
  const has = async (slot) => {
    if (listed.includes(slot)) return true;
    return typeof host.credentials.has === "function" ? Boolean(await host.credentials.has(slot)) : false;
  };
  const [legacyOauth, legacyDesktop] = await Promise.all([has(oauth), has(desktop)]);
  const groups = [...anchored.values()];
  // Legacy un-anchored slots keep their combined OAuth -> desktop fallback order.
  if (legacyOauth || legacyDesktop) {
    groups.push({ anchorHash: "", slots: [legacyOauth ? oauth : null, legacyDesktop ? desktop : null].filter(Boolean) });
  }
  return groups;
}

async function queryGroup(host, region, group) {
  const site = SITE[region];
  const credentialSlot = group.slots.length === 1 ? group.slots[0] : group.slots;
  let last = { region, status: "error", slot: group.slots[0], ...anchorMeta(group.anchorHash) };
  for (const siteHost of site.hosts) {
    const response = await call(host, siteHost, SUMMARY, {
      method: "POST", credentialSlot, credentialMode: "workbuddy",
      headers: { "X-Product": "SaaS", "X-IDE-Type": "WorkBuddy" }, body: {},
    });
    if ([401, 403].includes(response.status)) {
      last = { ...last, status: "unauthenticated", slot: response.slot || group.slots[0] };
      continue;
    }
    if (!response.ok) {
      last = { ...last, status: "error", slot: response.slot || group.slots[0] };
      continue;
    }
    return { ...parseWorkBuddySummary(response.json, region), slot: response.slot || group.slots[0], ...anchorMeta(group.anchorHash) };
  }
  return last;
}

export async function quota(host) {
  let listed = [];
  if (typeof host.credentials.list === "function") {
    listed = await host.credentials.list().catch(() => []);
  }
  const outcomes = [];
  for (const region of Object.keys(SITE)) {
    const groups = await regionGroups(host, region, Array.isArray(listed) ? listed : []);
    for (const group of groups) {
      try {
        outcomes.push(await queryGroup(host, region, group));
      } catch (error) {
        const { pluginCode: code, slot, host: targetHost, httpStatus } = error || {};
        const unauthenticated = ["credential_missing", "credential_expired"].includes(code);
        outcomes.push({ region, slot: group.slots[0], ...anchorMeta(group.anchorHash),
          status: unauthenticated ? "unauthenticated" : "error",
          lastError: { code, slot: slot || group.slots[0], host: targetHost, httpStatus } });
      }
    }
  }
  // Stable: region order cn -> global, and readable snapshots before failed ones per region.
  const rank = (item) => (item.region === "cn" ? 0 : 1) * 10 + (item.windows?.length ? 0 : 1);
  const ordered = outcomes.map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index).map(({ item }) => item);
  const snapshots = ordered.map((snapshot) => ({ ...snapshot, engineId: "codebuddy" }));
  return snapshots.length ? { snapshots } : {
    snapshots: [], status: "unauthenticated", lastError: { code: "credential_missing" },
  };
}
