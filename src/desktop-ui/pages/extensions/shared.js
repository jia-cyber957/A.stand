/**
 * Shared building blocks for the "技能与扩展" page and its modals.
 *
 * Every dynamic string goes through `esc()`; there are zero inline handlers.
 */

export const KIND_TABS = ["skill", "mcp", "template"];

export const KIND_META = {
  skill: { icon: "spark", zh: "Skill 技能", en: "Skills" },
  mcp: { icon: "link", zh: "子 Agent MCP", en: "Subagent MCP" },
  template: { icon: "layers", zh: "模板与产物", en: "Templates" },
};

export const ROLE_LABELS = { oracle: { zh: "白泽", en: "Oracle" }, hephaestus: { zh: "祝融", en: "Hephaestus" } };

export const MOUNT_OPTIONS = [
  ["inject", "常驻注入", "Inject"],
  ["path_index", "按需读路径", "Path index"],
];

export const MOUNT_BADGES = {
  inject: ["常驻注入", "Inject"],
  path_index: ["按需读路径", "Path index"],
};

/** Builds the small helper set every renderer shares. */
export function createShared(host) {
  const { esc, iconSvg } = host;
  const en = () => host.isEn();
  const L = (zh, text) => (en() ? text : zh);
  const lang = () => (en() ? "en" : "zh");
  const state = () => host.getState() || {};
  const payload = () => state().extensions || { items: [], counts: {} };
  const items = () => (Array.isArray(payload().items) ? payload().items : []);
  const kindLabel = (kind) => {
    const meta = KIND_META[kind] || KIND_META.skill;
    return L(meta.zh, meta.en);
  };

  function roleBadges(item) {
    const roles = Array.isArray(item.roles) ? item.roles : [];
    if (!roles.length || (roles.includes("oracle") && roles.includes("hephaestus"))) {
      return `<span class="tag plain ext-role">${esc(L("通用", "General"))}</span>`;
    }
    return roles
      .map((role) => {
        const label = ROLE_LABELS[role]?.[lang()] || role;
        return `<span class="tag ${role === "oracle" ? "blue" : "violet"} ext-role">${esc(label)}</span>`;
      })
      .join("");
  }

  function mountBadge(item) {
    if (item.kind === "mcp") {
      return `<span class="tag plain mono ext-mount">${esc(item.transport === "stdio" ? "stdio" : "HTTP")}</span>`;
    }
    const inject = item.mountMode !== "path_index";
    const hint = inject ? L("Turn 1 常驻注入", "Injected on Turn 1") : L("按需读取托管副本", "Read the hosted copy on demand");
    return `<span class="tag plain ext-mount" title="${esc(hint)}">${esc(inject ? L("常驻注入", "Inject") : L("按需读路径", "Path index"))}</span>`;
  }

  const metaLine = (item) =>
    item.kind === "mcp"
      ? item.transport === "stdio"
        ? [item.command, ...(item.args || [])].filter(Boolean).join(" ")
        : item.url || ""
      : item.sourcePath || item.managedPath || "";

  const segmented = (options, current, action, dataKey) =>
    `<div class="seg ext-seg">${options
      .map(
        ([value, zh, text]) =>
          `<button class="seg-btn ${current === value ? "active" : ""}" data-action="${action}" data-${dataKey}="${value}">${esc(L(zh, text))}</button>`
      )
      .join("")}</div>`;

  const field = (label, inputHtml, hint) =>
    `<div class="field"><label class="field-label">${esc(label)}</label>${inputHtml}${hint ? `<div class="field-hint">${esc(hint)}</div>` : ""}</div>`;

  function textInput(key, value, placeholder, multiline = false) {
    const common = `data-ext-field="${key}" data-focus-key="ext-${key}" placeholder="${esc(placeholder || "")}"`;
    return multiline
      ? `<textarea class="input ext-textarea" ${common} rows="8">${esc(value || "")}</textarea>`
      : `<input class="input" ${common} value="${esc(value || "")}" maxlength="2000" />`;
  }

  function roleChips(draft) {
    const roles = Array.isArray(draft.roles) ? draft.roles : [];
    const chip = (role, zh, text) =>
      `<button class="ext-chip ${roles.includes(role) ? "on" : ""}" data-action="ext-role" data-role="${role}" aria-pressed="${roles.includes(role) ? "true" : "false"}">${esc(L(zh, text))}</button>`;
    return `<div class="ext-chip-row">${chip("oracle", "白泽", "Oracle")}${chip("hephaestus", "祝融", "Hephaestus")}</div>`;
  }

  return {
    esc,
    iconSvg,
    en,
    L,
    lang,
    state,
    payload,
    items,
    kindLabel,
    roleBadges,
    mountBadge,
    metaLine,
    segmented,
    field,
    textInput,
    roleChips,
  };
}
