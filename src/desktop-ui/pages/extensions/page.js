/**
 * "技能与扩展" main page: tabs, search, active list and the disabled fold.
 */

import { KIND_META, KIND_TABS } from "./shared.js";

export function renderPage(shared, view) {
  const { esc, iconSvg, L, payload, items, kindLabel, roleBadges, mountBadge, metaLine } = shared;
  const counts = payload().counts || {};
  const search = view.search.trim().toLowerCase();
  const inTab = items().filter((item) => item.kind === view.tab);
  const matches = (item) =>
    !search ||
    [item.name, item.description, item.sourcePath, item.managedPath, item.url, item.command]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(search));
  const active = inTab.filter((item) => item.enabled && matches(item));
  const disabled = inTab.filter((item) => !item.enabled && matches(item));

  const card = (item) => {
    const meta = KIND_META[item.kind] || KIND_META.skill;
    const detail = metaLine(item);
    return `<div class="ext-card">
      <button class="ext-open" data-action="ext-edit" data-id="${esc(item.id)}" aria-label="${esc(L("编辑", "Edit"))} ${esc(item.name)}">
        <span class="ext-icon">${iconSvg(meta.icon, 16)}</span>
        <span class="ext-main">
          <span class="ext-title-row">
            <span class="ext-name truncate">${esc(item.name)}</span>
            ${item.builtin ? `<span class="tag plain ext-builtin">${esc(L("内置", "Built-in"))}</span>` : ""}
            ${roleBadges(item)}${mountBadge(item)}
          </span>
          <span class="ext-desc truncate">${esc(item.description || detail || L("（无描述）", "(no description)"))}</span>
        </span>
      </button>
      <span class="ext-actions">
        <button class="switch sm ${item.enabled ? "on" : ""}" data-action="ext-toggle" data-id="${esc(item.id)}"
          role="switch" aria-checked="${item.enabled ? "true" : "false"}"
          aria-label="${esc(L("启用", "Enable"))} ${esc(item.name)}" title="${esc(L("启用 / 停用", "Enable / disable"))}"></button>
      </span>
    </div>`;
  };

  const emptyState = (kind) => {
    const desc =
      kind === "mcp"
        ? L("登记子 Agent 可挂载的 MCP 服务（只存元数据，不存密钥）。", "Register MCP servers for subagents (metadata only, never secrets).")
        : L("新建一条，或导入本地 SKILL.md 文件夹。", "Create one, or import a local SKILL.md folder.");
    return `<div class="card"><div class="empty-state">
      <div class="empty-icon">${iconSvg((KIND_META[kind] || KIND_META.skill).icon, 18)}</div>
      <div style="font-weight:600;color:var(--ink);margin-bottom:4px">${esc(L("还没有内容", "Nothing here yet"))}</div>
      <div style="max-width:440px;margin:0 auto 14px">${esc(desc)}</div>
      <button class="btn primary" data-action="ext-new">${iconSvg("plus")} ${esc(L("新建", "New"))}</button>
    </div></div>`;
  };

  const tabs = `<div class="seg ext-tabs" role="tablist">${KIND_TABS.map(
    (kind) => `<button class="seg-btn ${view.tab === kind ? "active" : ""}" role="tab"
      aria-selected="${view.tab === kind ? "true" : "false"}"
      data-action="ext-tab" data-ext-tab="${kind}">${esc(kindLabel(kind))}<span class="ext-tab-count">${counts[kind] || 0}</span></button>`
  ).join("")}</div>`;

  const toolbar = `<div class="ext-toolbar">
    <div class="search-field ext-search">
      ${iconSvg("search")}
      <input class="input" type="search" data-ext-field="search" data-focus-key="ext-search"
        placeholder="${esc(L("搜索名称、描述或路径", "Search name, description or path"))}"
        aria-label="${esc(L("搜索扩展", "Search extensions"))}" value="${esc(view.search)}" />
    </div>
    <div class="spacer"></div>
    ${view.tab === "skill" ? `<button class="btn" data-action="ext-import">${iconSvg("upload")} ${esc(L("导入本地 Skill", "Import local Skill"))}</button>` : ""}
    <button class="btn primary" data-action="ext-new">${iconSvg("plus")} ${esc(L("新建", "New"))}</button>
  </div>`;

  const disabledSection = disabled.length
    ? `<div class="ext-disabled-head">
        <button class="ext-collapse" data-action="ext-toggle-disabled" aria-expanded="${view.showDisabled ? "true" : "false"}">
          ${iconSvg(view.showDisabled ? "chevron" : "chevronRight", 14)}
          <span>${esc(L("已停用", "Disabled"))} (${disabled.length})</span>
        </button>
      </div>
      ${view.showDisabled ? `<div class="card-list ext-list muted">${disabled.map(card).join("")}</div>` : ""}`
    : "";

  const foot = L(
    "常驻注入的 Skill 只出现在每个角色的第 1 轮规则里（单条 ≤2000 字符、总计 ≤6000 字符），第 2 轮起复用会话以保住 Prompt Cache。",
    "Injected skills only ride the role's Turn-1 rules (≤2000 chars each, ≤6000 total); Turn 2+ reuses the session to preserve Prompt Cache."
  );

  return `<div class="content-inner ext-page">
    ${tabs}${toolbar}
    ${active.length ? `<div class="card-list ext-list">${active.map(card).join("")}</div>` : emptyState(view.tab)}
    ${disabledSection}
    <div class="field-hint ext-foot">${esc(foot)}</div>
  </div>`;
}
