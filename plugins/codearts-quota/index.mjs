// Portions adapted from magpie-community CodeArts under MIT. See LICENSE.
const SNAP = "/snap-manager/v1/statistics/plugin";
const BENEFIT = "/api/v1/user/tokens/balance";
const CN = "snap-access.cn-north-4.myhuaweicloud.com";
const INTL = "snap-access.ap-southeast-1.myhuaweicloud.com";
const OPENGW = "opengw.developer.huaweicloud.com";
const LABELS = {
  usageTotalPackageCredit: "Total credits",
  usageBasicPackageCredit: "Base package",
  usageOnDemandPackageCredit: "On-demand package",
  usageBonusPackageCredit: "Bonus package",
};

function count(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function date(value) {
  if (typeof value === "string") {
    const match = /^(\d{4}-\d{2}-\d{2})(?: (\d{2}:\d{2}:\d{2}))?$/.exec(value);
    if (match) return `${match[1]}T${match[2] || "00:00:00"}+08:00`;
  }
  return value;
}

export function parseCodeArtsUsage(raw, benefitRaw, now = Date.now()) {
  if (!raw || typeof raw !== "object" || (raw.code !== undefined && Number(raw.code) !== 0)) return { status: "unknown" };
  const data = raw.data ?? raw;
  const pkg = data.package ?? {};
  const resetsAt = date(data.end_date);
  const windows = (Array.isArray(data.metrics) ? data.metrics : []).flatMap((metric) => {
    if (!metric || typeof metric !== "object") return [];
    const label = Object.hasOwn(LABELS, metric.name) ? LABELS[metric.name] : null;
    const limit = count(metric.package_credit_amount);
    const remaining = count(metric.package_credit_remain);
    if (label && limit !== null && remaining !== null && (limit > 0 || remaining > 0)) {
      return [{ label, limit, used: Math.max(0, limit - remaining), unit: "credits",
        resetsAt: ["usageTotalPackageCredit", "usageBasicPackageCredit"].includes(metric.name) ? resetsAt : undefined }];
    }
    const tokenLimit = count(metric.package_token_amount);
    const used = count(metric.usage_token_num);
    return pkg.is_token_package && tokenLimit > 0 && used !== null
      ? [{ label: "Package tokens", limit: tokenLimit, used, unit: "tokens", resetsAt }] : [];
  });
  const benefit = benefitRaw?.result ?? benefitRaw?.data ?? benefitRaw;
  const limit = count(benefit?.daily_token_limit);
  const used = count(benefit?.daily_tokens_used);
  if (limit > 0 && used !== null) {
    const zone = 8 * 3_600_000;
    const midnight = (Math.floor((now + zone) / 86_400_000) + 1) * 86_400_000 - zone;
    windows.push({ label: "Daily trial quota", limit, used, unit: "tokens", resetsAt: midnight });
  }
  return { plan: pkg.package_name_cn || pkg.package_name_en || pkg.spec_code, windows };
}

function credential(value) {
  try {
    const raw = JSON.parse(value);
    const node = raw?.credentials ?? raw;
    const access = node.access_key_id ?? node.accessKey;
    const secret = node.secret_access_key ?? node.secretKey;
    const token = node.security_token ?? node.securityToken;
    const expires = node.expires_at ?? node.expiresAt ?? node.expires;
    const expiry = typeof expires === "number" ? (expires < 1e11 ? expires * 1000 : expires) : Date.parse(expires);
    if ([access, secret, token].some((field) => typeof field !== "string" || !field.trim()) ||
        (expires && !Number.isFinite(expiry))) return null;
    if (expires && expiry <= Date.now()) return { expired: true };
    return { access, secret, token, international: (node.station ?? node.stationType) === "international" };
  } catch {
    return null;
  }
}

async function signedGet(host, auth, name, resource, extra = {}) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const payloadHash = await host.crypto.sha256("");
  const headers = { host: name, "x-sdk-date": stamp, "x-sdk-content-sha256": payloadHash,
    "x-security-token": auth.token, ...extra };
  const keys = Object.keys(headers).sort();
  const signed = keys.join(";");
  const lines = keys.map((key) => `${key}:${headers[key]}`).join("\n");
  const canonical = ["GET", resource, "", lines, "", signed, payloadHash].join("\n");
  const digest = await host.crypto.sha256(canonical);
  const signature = await host.crypto.hmacSha256(auth.secret, `SDK-HMAC-SHA256\n${stamp}\n${digest}`);
  delete headers.host;
  headers.Authorization = `SDK-HMAC-SHA256 Access=${auth.access},SignedHeaders=${signed},Signature=${signature}`;
  return host.http.fetch(`https://${name}${resource}`, { headers, redirect: "error" });
}

async function readQuota(host, slot = "sts") {
  const match = /^acct:sts:([a-f0-9]{12,64})$/.exec(slot);
  const meta = { slot, ...(match ? { accountKey: match[1], accountLabel: "账号·" + match[1].slice(0, 6) } : {}) };
  const auth = credential(await host.credentials.get(slot));
  if (!auth || auth.expired) return { status: "unauthenticated", ...meta,
    lastError: { code: auth?.expired ? "credential_expired" : "credential_missing", slot } };
  const region = auth.international ? "global" : "cn";
  const stats = await signedGet(host, auth, auth.international ? INTL : CN, SNAP, {
    "Agent-Type": "PromptCenter", "X-Language": auth.international ? "en-us" : "zh-cn",
  });
  if ([401, 403].includes(stats.status)) return { region, status: "unauthenticated", ...meta };
  if (!stats.ok) return { region, status: "error", ...meta };
  let benefits;
  if (!auth.international) {
    try {
      const balance = await signedGet(host, auth, OPENGW, BENEFIT);
      if (balance.ok) benefits = await balance.json();
    } catch {}
  }
  return { region, ...parseCodeArtsUsage(await stats.json(), benefits), ...meta };
}

export async function quota(host) {
  let listed = [];
  if (typeof host.credentials.list === "function") {
    listed = await host.credentials.list().catch(() => []);
  }
  listed = Array.isArray(listed) ? listed : [];
  const anchored = listed.filter((slot) => /^acct:sts:[a-f0-9]{12,64}$/.test(slot)).sort();
  let legacy = listed.includes("sts");
  if (!legacy && !anchored.length) {
    // Backward-compatible hosts (or minimal in-process test hosts) without list/has.
    legacy = typeof host.credentials.has === "function" ? Boolean(await host.credentials.has("sts")) : true;
  }
  const slots = [...(legacy ? ["sts"] : []), ...anchored];
  const results = [];
  for (const slot of slots) {
    try {
      results.push({ ...await readQuota(host, slot), engineId: "codearts" });
    } catch (error) {
      results.push({ slot, status: "error", engineId: "codearts",
        lastError: { code: error?.pluginCode || "credential_missing", slot } });
    }
  }
  if (!results.length) return { snapshots: [], status: "unauthenticated", lastError: { code: "credential_missing" } };
  if (results.length === 1) return results[0];
  return { snapshots: results, status: results.some((row) => row.windows?.length) ? "ok" : "unauthenticated" };
}
