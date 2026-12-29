// Portions adapted from magpie-community/plugins (doubao-work) under MIT. See LICENSE.
const QUOTA_URL = "https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/";

function count(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function windowName(group, start, span) {
  const hour = 60 * 60 * 1000;
  if (start > 0 && span > 0) return span <= 6 * hour ? "5 小时" : span <= 8 * 24 * hour ? "每周" : "本月";
  return group || "额度";
}

export function parseDoubaoSummary(json) {
  if (Number(json?.code) === 710012001) return { status: "unauthenticated" };
  if (json?.code !== undefined && Number(json.code) !== 0) return { status: "error" };
  const data = json?.data;
  if (!data || typeof data !== "object") return { status: "unknown" };
  const sections = Object.keys(data).filter((key) => Array.isArray(data[key]?.window_limit_groups));
  sections.sort((a, b) => (a === "window_limit_section" ? -1 : b === "window_limit_section" ? 1 : 0));
  const windows = [];
  const seen = new Set();
  const labels = new Set();
  for (const key of sections) {
    const section = data[key] ?? {};
    for (const group of Array.isArray(section.window_limit_groups) ? section.window_limit_groups : []) {
      const feature = typeof group?.feature_group_name === "string" ? group.feature_group_name.trim() : "";
      for (const entry of Array.isArray(group?.window_limits) ? group.window_limits : []) {
        if (!entry || typeof entry !== "object") continue;
        const pct = count(entry.used_percent);
        if (pct === null) continue;
        const start = Number(entry.start_time) || 0;
        const end = Number(entry.end_time) || 0;
        const usedPercent = section.usage_exhausted === true ? 100 : Math.max(0, Math.min(100, pct));
        const used = count(entry.used_amount) ?? 0;
        const limit = count(entry.total_amount) ?? 0;
        const id = JSON.stringify([key, feature, usedPercent, used, limit, start, end]);
        if (seen.has(id)) continue;
        seen.add(id);
        const base = windowName(feature, start, end - start);
        let label = base;
        if (labels.has(label) && feature && feature !== base) label = `${base} · ${feature}`;
        for (let i = 2; labels.has(label); i += 1) {
          label = `${base}${feature && feature !== base ? ` · ${feature}` : ""} (${i})`;
        }
        labels.add(label);
        windows.push({
          label,
          ...(limit > 0 ? { used, limit, unit: "额度", remaining: Math.max(0, limit - used) } : { usedPercent }),
          ...(end > 0 ? { resetsAt: end } : {}),
        });
      }
    }
  }
  const sub = data.current_subscription?.display;
  const plan = typeof sub?.short_name === "string" ? sub.short_name :
    typeof sub?.product_name === "string" ? sub.product_name : undefined;
  return { engineId: "doubao", region: "cn", plan, windows };
}

export async function quota(host) {
  if (!await host.credentials.has("session_cookie")) {
    return { snapshots: [], status: "unauthenticated", lastError: { code: "credential_missing" } };
  }
  try {
    const res = await host.http.fetch(QUOTA_URL, {
      method: "POST",
      credentialSlot: "session_cookie",
      credentialMode: "cookie",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0",
      },
      body: JSON.stringify({ product_line: "membership" }),
    });
    if ([401, 403].includes(res.status)) return { snapshots: [{ engineId: "doubao", region: "cn", status: "unauthenticated" }] };
    if (!res.ok) return { snapshots: [{ engineId: "doubao", region: "cn", status: "error" }] };
    return { snapshots: [parseDoubaoSummary(await res.json())] };
  } catch (error) {
    const { pluginCode: code, slot, host: targetHost, httpStatus } = error || {};
    return {
      snapshots: [{ engineId: "doubao", region: "cn", status: code === "credential_missing" ? "unauthenticated" : "error",
        lastError: { code, slot, host: targetHost, httpStatus } }],
    };
  }
}
