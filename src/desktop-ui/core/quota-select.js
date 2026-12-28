import { visibleQueueQuotas, matchesBill } from "../../core/queue-key.mjs";
import { ui } from "./ui-state.js";

/**
 * #25 — pure selectors over the shared `/api/quotas` cache.
 *
 * Kept separate from `quota-store.js` (which owns the network call and therefore pulls in
 * the browser runtime) so render modules — and the Node unit tests that import them — can
 * read the cache without touching `window`.
 */

export function quotaItems() {
  return Array.isArray(ui.quotaItems) ? ui.quotaItems : [];
}

/**
 * Effective-account + region identity of one quota item. The same account picked by both
 * roles (白泽 + 祝融) produces one daemon item per role surface, not two quotas.
 */
export function quotaItemKey(item) {
  if (!item || typeof item !== "object") return "";
  const engine = String(item.engineId || item.provider || item.source || "").trim();
  const account = String(item.profileId || item.accountScope || item.accountLabel || "default").trim();
  const region = String(item.region || "default").trim();
  return `${engine}|${account}|${region}`;
}

/**
 * Items whose engine currently sits in a role queue — the "队列实时额度" strip.
 * #42a dedupe: identical effective account + region collapses to ONE cell even when both
 * roles queue it; a different region (or account) stays a separate cell.
 */
export function queueQuotaItems() {
  return visibleQueueQuotas(quotaItems());
}

/** Every quota item that belongs to one CLI engine (one entry per logged-in account). */
export function engineQuotaItems(engineId) {
  if (!engineId) return [];
  return quotaItems().filter((item) => item.engineId === engineId);
}

/**
 * Best-effort match of one account row to its quota item.
 *
 * #29 — when the daemon has no live snapshot for that account yet, return an empty `none`
 * snapshot that still carries `engineId` + `profileId`. Renderers therefore keep enough context
 * to label the circle 主 / 备1 / 备2 instead of degrading to a naked `默` / `#` initial.
 */
/** All quota rows belonging to one (engine, profile) account (e.g. MiniMax CN + Global). */
export function accountQuotaItems(engineId, profileId) {
  const id = !profileId ? "default" : String(profileId);
  const items = engineQuotaItems(engineId);
  if (!items.length) return [];
  return items.filter(item=>matchesBill(item,id));
}

export function accountQuotaItem(engineId, profileId) {
  const id = !profileId ? "default" : String(profileId);
  const matched = accountQuotaItems(engineId, id);
  if (matched.length) {
    return matched.find(item=>item.preferred) || matched.find((item) => item.displayMode && item.displayMode !== "none") || matched[0];
  }
  if (!engineId) return null;
  return { windows: [], displayMode: "none", status: "unknown", engineId, profileId: id };
}

export function accountQuotaText(engine, profile, L, compact = false) {
  if (!["doubao", "minimax", "codebuddy", "qoder", "qoder-cn"].includes(engine)) return "";
  const rows = engineQuotaItems(engine).filter(row => (row.profileId || "default") === (profile || "default"));
  const fmt = n => n.toLocaleString("en-US", { maximumFractionDigits: 3 });
  return rows.map(row => {
    const zone = engine === "minimax" ? (row.region === "en" ? "Global " : "CN ") : "";
    const w = row.windows?.[0];
    if (engine.startsWith("qoder") && w) {
      const buckets = row.windows.filter(item => item.limit > 0);
      if (!buckets.length) return (row.plan ? row.plan + " · " : "") + L("套餐用量 ", "Plan used ") + fmt(w.used) + " / " + fmt(w.limit);
      return buckets.map(item => {
        const label = item.label === "Add-on credits" ? L("加量包", "Add-on") :
          item.label === "Team credits" ? L("团队", "Team") : L("套餐", "Plan");
        return label + L("剩余 ", " remaining ") + fmt(item.remaining) + " / " + fmt(item.limit);
      }).join(" · ");
    }
    if (row.displayMode === "value_only" && w?.remaining != null)
      return zone + fmt(w.remaining) + L(" 积分", " credits");
    if (w?.limit > 0 && engine === "codebuddy")
      return fmt(w.remaining ?? Math.max(0, w.limit - w.used)) + " / " + fmt(w.limit) + L(" 积分", " credits");
    if (row.displayMode !== "none" || row.refreshing) return "";
    if (engine === "doubao") {
      if (row.status === "unsupported") {
        return compact
          ? L("会话已加密 · 无额度接口", "Encrypted session · no quota API")
          : L(row.message || "豆包 CLI 2.38+ 会话已加密且无官方额度接口，暂无法读取额度",
            "Doubao CLI 2.38+ uses an encrypted session with no official quota API");
      }
      if (row.message) return compact ? L("缺少登录快照", "Missing login snapshot") : L(row.message, "Missing Doubao login snapshot. Sign in again.");
      return L("豆包额度接口未返回可用数据", "No quota returned by Doubao");
    }
    if (engine === "codebuddy") return L("未取得额度，请检查登录或在插件页授权 WorkBuddy", "Check sign-in or authorize WorkBuddy in Plugins");
    if (engine.startsWith("qoder")) return L("请在 CLI 输入 /usage 查看额度", "Use /usage in the CLI");
    return zone + (row.status === "not_subscribed" ? L("未订阅，暂无积分数据", "No plan or credit data") : L("额度暂不可读", "Quota unavailable"));
  }).filter(Boolean).join(" · ");
}
