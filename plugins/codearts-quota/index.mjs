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

async function readQuota(host) {
  const auth = credential(await host.credentials.get("sts"));
  if (!auth || auth.expired) return { status: "unauthenticated",
    lastError: { code: auth?.expired ? "credential_expired" : "credential_missing", slot: "sts" } };
  const region = auth.international ? "global" : "cn";
  const stats = await signedGet(host, auth, auth.international ? INTL : CN, SNAP, {
    "Agent-Type": "PromptCenter", "X-Language": auth.international ? "en-us" : "zh-cn",
  });
  if ([401, 403].includes(stats.status)) return { region, status: "unauthenticated" };
  if (!stats.ok) return { region, status: "error" };
  let benefits;
  if (!auth.international) {
    try {
      const balance = await signedGet(host, auth, OPENGW, BENEFIT);
      if (balance.ok) benefits = await balance.json();
    } catch {}
  }
  return { region, ...parseCodeArtsUsage(await stats.json(), benefits) };
}

export async function quota(host) {
  return { ...await readQuota(host), engineId: "codearts" };
}
