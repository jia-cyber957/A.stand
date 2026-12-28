/**
 * Modal shell plus the manual create / edit form.
 */

import { KIND_META, KIND_TABS, MOUNT_OPTIONS } from "./shared.js";

export function modalShell(shared, { title, sub, body, error, foot }) {
  const { esc, iconSvg, L } = shared;
  return `<div class="overlay" data-action="overlay-bg">
    <div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-head">
        <div class="modal-head-main">
          <div class="modal-title">${esc(title)}</div>
          <div class="modal-sub">${esc(sub)}</div>
        </div>
        <button class="icon-btn sm plain" data-action="close-modal" aria-label="${esc(L("关闭", "Close"))}">${iconSvg("close")}</button>
      </div>
      <div class="modal-body">
        ${body}
        ${error ? `<div class="field-hint" style="color:var(--red)">${esc(error)}</div>` : ""}
      </div>
      <div class="modal-foot">${foot}</div>
    </div>
  </div>`;
}

function kindSpecificFields(shared, draft) {
  const { L, field, segmented, textInput } = shared;
  if (draft.kind === "mcp") {
    return `${field(L("传输方式", "Transport"), segmented([["http", "HTTP", "HTTP"], ["stdio", "stdio", "stdio"]], draft.transport, "ext-transport", "transport"))}
    ${field(L("URL（HTTP）", "URL (HTTP)"), textInput("url", draft.url, "https://example.com/mcp"))}
    ${field(L("命令（stdio）", "Command (stdio)"), textInput("command", draft.command, "npx -y @scope/mcp-server"))}
    ${field(L("参数（空格分隔）", "Args (space separated)"), textInput("args", (draft.args || []).join(" "), "--port 0 --verbose"))}
    ${field(L("环境变量名（只存名字，不存密钥）", "Env var names (names only, never secrets)"), textInput("envKeys", (draft.envKeys || []).join(" "), "GITHUB_TOKEN API_BASE_URL"))}`;
  }
  return `${field(
    L("挂载模式", "Mount mode"),
    segmented(MOUNT_OPTIONS, draft.mountMode, "ext-mount", "mountMode"),
    L("常驻注入适合短规则；长文档用按需读路径，第 1 轮只追加一行索引。", "Inject short rules; use path index for long docs (Turn 1 gets a one-line entry).")
  )}
  ${field(L("源路径（可选）", "Source path (optional)"), textInput("sourcePath", draft.sourcePath, "C:\\\\skills\\\\my-skill\\\\SKILL.md"))}
  ${field(
    draft.kind === "template" ? L("模板内容", "Template content") : L("规则内容", "Rule content"),
    textInput("content", draft.content, L("写清约束、检查清单或输出格式…", "Constraints, checklist or output format…"), true)
  )}`;
}

export function renderEditorModal(shared, view, draft) {
  const { esc, iconSvg, L, field, segmented, textInput, roleChips } = shared;
  const creating = !draft.id;
  const title = creating ? L("新建扩展", "New extension") : L("编辑扩展", "Edit extension");
  const sub = L("启用的 Skill / 模板会在角色第 1 轮规则中生效", "Enabled skills/templates apply to the role's Turn-1 rules");

  const body = `${field(
    L("类型", "Kind"),
    segmented(KIND_TABS.map((kind) => [kind, KIND_META[kind].zh, KIND_META[kind].en]), draft.kind, "ext-kind", "kind")
  )}
  ${field(L("名称", "Name"), textInput("name", draft.name, L("例如：测试防作弊护栏", "e.g. Test integrity guardrail")))}
  ${field(L("描述", "Description"), textInput("description", draft.description, L("一句话说明用途", "One-line purpose")))}
  ${field(L("作用角色", "Roles"), roleChips(draft))}
  ${kindSpecificFields(shared, draft)}`;

  const foot = `${!creating ? `<button class="btn danger" data-action="ext-delete" data-id="${esc(draft.id)}">${iconSvg("trash")} ${esc(L("删除", "Delete"))}</button>` : ""}
    <div class="spacer"></div>
    <button class="btn" data-action="close-modal">${esc(L("取消", "Cancel"))}</button>
    <button class="btn primary" data-action="ext-save" ${view.saving ? "disabled" : ""}>
      ${esc(view.saving ? L("保存中…", "Saving…") : L("保存", "Save"))}
    </button>`;

  return modalShell(shared, { title, sub, body, error: view.error, foot });
}
