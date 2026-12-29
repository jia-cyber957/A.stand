import { bilingual, esc } from "./formatting.js";
import { engineIconSvg, iconSvg } from "./icons.js";
import { engineLabel } from "./model-catalog.js";
import { queueQuotaItems } from "./quota-select.js";
import { renderQuotaWidget } from "./quota-widget.js";
import { t } from "./translations.js";
import { ui } from "./ui-state.js";

export const QUOTA_CELLS_PER_PAGE = 4;

// Use the prototype's compact names on cards and both marks. The tray has no CLI catalog.
export function providerQuotaName(eid, fallback = engineLabel(eid)) {
  const names = {
    codex: "OpenAI Codex", "deepseek-harness": "DeepSeek (dsh)", "claude-code": "Anthropic Claude",
    doubao: bilingual("豆包 CLI", "Doubao CLI"), opencode: "OpenCode", amp: "Amp CLI",
    qoder: bilingual("Qoder 国际版", "Qoder Global"), "qoder-cn": bilingual("Qoder 国内版", "Qoder CN"),
    minimax: "MiniMax CLI", codebuddy: "CodeBuddy", junie: "JetBrains Junie", kiro: "AWS Kiro CLI",
    copilot: "GitHub Copilot", kimi: "Kimi Code", mimo: bilingual("小米 MiMo", "Xiaomi MiMo"),
  };
  return names[eid] || fallback;
}

export function renderQuotaMarkCell(item) {
  const engine = item.engineId || item.provider || "api";
  const brand = providerQuotaName(engine, engine);
  const label = [brand, !ui.privacyMask && item.accountLabel].filter(Boolean).join(" · ");
  const widget = renderQuotaWidget(item, {
    variant: "mark", icon: engineIconSvg(engine, 20), label, tipHeader: label, size: 32,
  });
  const attrs = `data-engine="${esc(engine)}" aria-label="${esc(label)}"`;
  return ui.trayMode
    ? `<div class="tray-quota-cell" ${attrs}>${widget}</div>`
    : `<button class="sidebar-quota-cell" data-action="open-quota-engine" ${attrs}>${widget}</button>`;
}

export function renderQuotaStrip() {
  const items = queueQuotaItems();
  const pages = Math.max(1, Math.ceil(items.length / QUOTA_CELLS_PER_PAGE));
  const page = Math.min(Math.max(0, ui.quotaPage || 0), pages - 1);
  const slice = items.slice(page * QUOTA_CELLS_PER_PAGE, (page + 1) * QUOTA_CELLS_PER_PAGE);
  const pager = pages > 1
    ? `<button class="icon-btn sm plain" data-action="quota-page" data-delta="-1" ${page === 0 ? "disabled" : ""}
        aria-label="${esc(bilingual("上一页额度", "Previous quota page"))}" title="${esc(bilingual("上一页", "Previous"))}">${iconSvg("chevronLeft", 12)}</button>
      <button class="icon-btn sm plain" data-action="quota-page" data-delta="1" ${page >= pages - 1 ? "disabled" : ""}
        aria-label="${esc(bilingual("下一页额度", "Next quota page"))}" title="${esc(bilingual("下一页", "Next"))}">${iconSvg("chevronRight", 12)}</button>`
    : "";
  let body;
  if (ui.quotaItems === null) {
    body = `<div class="sidebar-quota-empty">${esc(ui.quotaLoading ? t("loading") : bilingual("尚未读取额度", "Quota not read yet"))}</div>`;
  } else if (ui.quotaError) {
    body = `<div class="sidebar-quota-empty">${esc(ui.quotaError)}</div>`;
  } else if (slice.length) {
    body = `<div class="sidebar-quota-grid">${slice.map(renderQuotaMarkCell).join("")}</div>`;
  } else {
    body = `<div class="sidebar-quota-empty">${esc(bilingual("队列中暂无额度来源", "No quota source in the queue"))}</div>`;
  }
  return `<div class="sidebar-quota">
    <div class="sidebar-quota-head">
      <span>${esc(bilingual("队列实时额度", "Queue Quota"))}</span>
      ${items.length ? `<span class="mono">${items.length}</span>` : ""}
      <div class="spacer"></div>
      ${pager}
    </div>
    ${body}
  </div>`;
}
