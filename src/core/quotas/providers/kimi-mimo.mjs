import path from "node:path";
import { mimoAuthEntry, mimoAuthPaths, mimoToken } from "../../cli-profiles/probes/official-state.mjs";
import { quantity, quotaDate, quotaHttpStatus, quotaStatus } from "../schema.mjs";

function kimiWindow(item, label, resetsAt) {
  return { label, limit: item?.limit, used: item?.used, remaining: item?.remaining,
    remainingPercent: item?.remainingPercent, unit: "requests", resetsAt: item?.resetTime ?? item?.resetsAt ?? resetsAt };
}

export function parseKimiUsage(json) {
  const status = quotaStatus(json?.status ?? json?.code);
  if (status) return { status };
  const body = json?.data ?? json;
  const windows = [];
  if (body?.usage) windows.push(kimiWindow(body.usage, "Weekly"));
  if (Array.isArray(body?.limits)) body.limits.forEach((limit) => {
    const window = limit.window;
    const duration = quantity(window?.duration);
    const label = window?.label || (duration && window?.timeUnit ? `${duration} ${window.timeUnit}` : "Interval");
    windows.push(kimiWindow(limit.detail ?? limit, label, window?.resetTime));
  });
  return { plan: body?.membership?.level ?? body?.plan, windows };
}

export function parseMiMoUsage(json) {
  const status = quotaStatus(json?.status ?? json?.code);
  if (status) return { status };
  if (json?.object !== "token_plan") return { status: "unknown", error: "unrecognized_response" };
  const quota = json.quota;
  const limit = quantity(quota?.total_credits);
  const used = quantity(quota?.used_credits);
  const remaining = quantity(quota?.remaining_credits);
  if (limit === null || used === null || remaining !== Math.max(0, limit - used)) {
    return { status: "unknown", error: "unrecognized_response" };
  }
  if (!limit) return { status: "unsubscribed", plan: json.plan_code };
  const end = json.period?.end_at;
  const resetsAt = typeof end === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(end)
    ? end.replace(" ", "T") + "Z" : end;
  return { plan: json.plan_code, windows: [{ label: "Credits", limit, used, remaining, unit: "credits", resetsAt }] };
}

function credential(json) {
  return json?.access_token ?? json?.accessToken ?? json?.apiKey ?? json?.api_key ??
    (typeof json?.key === "string" ? json.key : undefined);
}

export async function findKimiMiMoCredential({ region, home, env, readJson }) {
  if (region === "mimo") {
    for (const file of mimoAuthPaths(home, env)) {
      const entry = mimoAuthEntry(await readJson(file));
      const token = mimoToken(entry);
      if (typeof token === "string" && token) {
        return { token, cluster: entry?.metadata?.region === "sgp" ? "sgp" : "cn",
          expiresAt: entry?.expires_at ?? entry?.expiresAt ?? entry?.expires };
      }
    }
    return {};
  }
  const dir = env?.KIMI_CODE_HOME || path.join(home, ".kimi-code");
  const auth = await readJson(path.join(dir, "credentials", "kimi-code.json"));
  return { token: credential(auth), expiresAt: auth?.expires_at ?? auth?.expiresAt ?? auth?.expires,
    refreshToken: auth?.refresh_token ?? auth?.refreshToken,
    deviceFile: path.join(dir, "device_id") };
}

function expired({ expiresAt }) {
  const expiry = quotaDate(expiresAt);
  return expiry && Date.parse(expiry) <= Date.now();
}

export async function readKimiMiMoQuota(context) {
  const { region, readText, fetchJson } = context;
  let auth = context.credential ?? await findKimiMiMoCredential(context);
  const hasToken = (value) => typeof value === "string" && Boolean(value.trim());
  if (region === "mimo" && !hasToken(auth.token)) return { status: "not_subscribed" };
  if (region === "kimi" && (!hasToken(auth.token) || expired(auth)) && hasToken(auth.refreshToken)) {
    if (!(context.explicit ?? context.force) || !context.run) return { status: "refreshable" };
    try {
      await context.run("kimi", ["acp"], { acpAuth: true });
    } catch {
      context.signal?.throwIfAborted();
    }
    auth = await findKimiMiMoCredential(context);
    if (!hasToken(auth.token) || expired(auth)) return { status: "refreshable" };
  }
  const { token, deviceFile, cluster } = auth;
  if (!hasToken(token) || expired(auth)) {
    return { status: "unauthenticated" };
  }
  const headers = { Authorization: `Bearer ${token}` };
  if (region !== "mimo") {
    headers["X-Msh-Platform"] = "kimi_code_cli";
    const device = deviceFile ? (await readText(deviceFile)).trim() : "";
    if (device && !/[\r\n]/.test(device)) headers["X-Msh-Device-Id"] = device;
  }
  const url = region === "mimo"
    ? `https://token-plan-${cluster === "sgp" ? "sgp" : "cn"}.xiaomimimo.com/v1/platform/token_plan`
    : "https://api.kimi.com/coding/v1/usages";
  const result = await fetchJson(url, { headers });
  if (result.response.status === 402 || result.response.status === 404) {
    return { status: region === "mimo" ? "not_subscribed" : "unsubscribed" };
  }
  return quotaHttpStatus(result.response) || (region === "mimo" ? parseMiMoUsage(result.json) : parseKimiUsage(result.json));
}
