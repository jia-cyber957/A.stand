import { quotaStatus } from "../schema.mjs";

export function parseVolcArkUsage(json) {
  const status = quotaStatus(json?.status);
  if (status) return { status };
  const items = json?.items ?? json?.data?.items;
  if (!Array.isArray(items)) return { status: "unknown", error: "unrecognized_response" };
  if (items.length && items.every((item) => item.subscribed === false)) return { status: "unsubscribed" };
  const subscribed = items.filter((item) => item.subscribed !== false);
  const windows = subscribed.flatMap((item) => {
    const quotas = item.quotas ?? item.windows ?? [item];
    if (!Array.isArray(quotas)) return [];
    return quotas.map((quota) => ({
      label: quota.label || quota.period || quota.name || item.plan || "Coding Plan",
      remainingPercent: quota.remaining_percent ?? quota.remaining_percentage,
      usedPercent: quota.used_percent,
      remaining: quota.remaining ?? quota.balance,
      used: quota.used,
      limit: quota.limit ?? quota.total,
      unit: quota.unit,
      resetsAt: quota.reset_at ?? quota.resets_at,
    }));
  });
  const observedAt = subscribed.map((item) => item.updated_at).filter(Boolean).sort().at(-1);
  return { plan: subscribed.find((item) => typeof item.plan === "string")?.plan, windows, observedAt };
}

export async function readVolcArkQuota({ run, parseJson }) {
  return parseVolcArkUsage(parseJson(await run("arkcli", ["usage", "plan", "--product", "coding-plan"])));
}
