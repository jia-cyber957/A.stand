/**
 * A.stand v2 — #22 compact "[previous engine] → [current engine]" swap badge.
 *
 * Rendered in the rail card icon slot and in the detail header whenever WT-1
 * reports a model handoff (`fallbackChain` / `previousEngine`). Falls back to the
 * single engine avatar when the job never switched, so no extra chrome appears.
 */

function engineLabelOf(ctx, id) {
  const label = typeof ctx.engineLabel === "function" ? ctx.engineLabel(id) : "";
  return String(label || id || "").trim();
}

/** Full handoff detail rows (from → to · reason · timestamp · raw log path). */
export function renderFallbackRows(ctx, chain, detail) {
  const { esc, L, engineLabel } = ctx;
  const entries = Array.isArray(chain) ? chain.filter(Boolean) : [];
  if (entries.length) {
    return entries
      .map((entry) => {
        const fromEngine = String(entry.fromEngine || "").trim();
        const toEngine = String(entry.toEngine || "").trim();
        const fromName = String(entry.fromModelName || (fromEngine && typeof engineLabel === "function" ? engineLabel(fromEngine) : fromEngine) || "").trim();
        const toName = String(entry.toModelName || (toEngine && typeof engineLabel === "function" ? engineLabel(toEngine) : toEngine) || "").trim();
        const reason = String(entry.reason || "").trim();
        const stamp = formatHandoffAt(entry.at);
        const logPath = String(entry.logPath || "").trim();
        const route = [fromName || L("未知模型", "Unknown model"), toName || L("未知模型", "Unknown model")]
          .map((name) => `<span class="truncate">${esc(name)}</span>`)
          .join(`<span class="act-fallback-arrow">→</span>`);
        return `<div class="act-fallback-row">
            <div class="act-fallback-route">${route}</div>
            ${reason ? `<div class="act-fallback-reason">${esc(reason)}</div>` : ""}
            <div class="act-fallback-meta">
              ${stamp ? `<span class="mono">${esc(stamp)}</span>` : ""}
              ${logPath ? `<span class="mono truncate act-fallback-log" title="${esc(logPath)}">${esc(logPath)}</span>` : ""}
            </div>
          </div>`;
      })
      .join("");
  }
  const text = String(detail || "").trim();
  return text ? `<div class="act-fallback-detail">${esc(text)}</div>` : "";
}

/** `at` may be an ISO string or epoch milliseconds; unknown values stay untouched. */
export function formatHandoffAt(value) {
  if (value == null || value === "") return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Compact engine avatar slot: one icon normally, `prev → next` after a switch. */
export function renderEngineSwap(ctx, job, size = 20, className = "act-engine-ico") {
  const { esc, L, iconSvg, engineIconSvg } = ctx;
  const swap = ctx.meta?.resolveEngineSwap?.(job) || null;
  const single = (engineId, label) =>
    `<span class="${className}" title="${esc(label)}">${typeof engineIconSvg === "function" ? engineIconSvg(engineId, size) : ""}</span>`;
  if (!swap) {
    const eng = ctx.meta?.resolveJobEngine?.(job) || { id: "api", label: "CLI" };
    return single(eng.id, eng.label);
  }
  const fromLabel = engineLabelOf(ctx, swap.fromEngine);
  const toLabel = engineLabelOf(ctx, swap.toEngine);
  const title = L(`由 ${fromLabel} 切换至 ${toLabel}`, `Switched from ${fromLabel} to ${toLabel}`);
  return `<span class="act-engine-swap ${className}" title="${esc(title)}">
      <span class="act-engine-swap-ico">${engineIconSvg(swap.fromEngine, size)}</span>
      <span class="act-engine-swap-arrow">${iconSvg("arrowRight", Math.max(10, size - 8))}</span>
      <span class="act-engine-swap-ico current">${engineIconSvg(swap.toEngine, size)}</span>
    </span>`;
}
