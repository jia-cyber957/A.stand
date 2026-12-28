import { quantity } from "../schema.mjs";

export function supportsAgyUsage(output) {
  const v = /\b(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?/.exec(output);
  if (!v) return false;
  const [major, minor, patch] = v.slice(1, 4).map(Number);
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && (patch > 0 || !v[4]))));
}

// v1.5.22 introduced a non-prompt usage command. Never retry a failed new
// command as a prompt. Legacy builds must still prove zero tokens explicitly.
export function supportsAgyUsageCommand(output) {
  const v = /\b(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?/.exec(output);
  if (!v) return false;
  const [major, minor, patch] = v.slice(1, 4).map(Number);
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && (patch > 22 || patch === 22 && !v[4]))));
}

export function parseAgyUsage(json, direct = false) {
  const groups = json?.command?.data?.groups ?? (direct ? json?.groups : null);
  if ((!direct || json?.usage?.total_tokens != null) && json?.usage?.total_tokens !== 0 || !Array.isArray(groups)) {
    return { status: "unknown", error: "unrecognized_response" };
  }
  return { windows: groups.filter(Boolean).flatMap((group) =>
    (Array.isArray(group.buckets) ? group.buckets : []).flatMap((bucket) => {
      if (!bucket || typeof bucket !== "object") return [];
      const remaining = quantity(bucket.remaining_fraction);
      const count = quantity(bucket.remaining_amount);
      if ((remaining === null && count === null) || remaining > 1) return [];
      const prefix = String(group.label || group.name || "");
      const label = String(bucket.label || bucket.name || bucket.model || prefix || "Usage");
      return [{ label: prefix && !label.toLowerCase().includes(prefix.toLowerCase()) ? prefix + " · " + label : label,
        ...(remaining === null ? { remaining: count } : { remainingPercent: remaining * 100 }), resetsAt: bucket.reset_time }];
    })) };
}

export async function readAgyQuota({ run, parseJson }) {
  const version = await run("agy", ["--version"]);
  if (supportsAgyUsageCommand(version)) return parseAgyUsage(parseJson(await run("agy", ["usage", "--json"])), true);
  if (!supportsAgyUsage(version)) {
    return { status: "unknown", error: "unsupported_version" };
  }
  return parseAgyUsage(parseJson(await run("agy", ["-p", "/usage", "--output-format", "json"])));
}
