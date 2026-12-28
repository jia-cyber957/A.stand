/**
 * A.stand v2 — CLI catalog "custom ACP / Headless CLI" tab.
 *
 * Owns the custom-engine draft form plus the safe argument splitter used when the
 * draft is saved (arguments are passed through directly, never shell-interpolated).
 */

export function parseArgsText(raw) {
  const text = String(raw || "").trim();
  if (!text) return [];
  const out = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = "";
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Resets the custom-engine draft, optionally seeding it from an existing engine. */
export function resetForm(view, existing = null) {
  const isEdit = Boolean(existing?.id);
  view.error = "";
  view.form = {
    editingId: isEdit ? existing.id : "",
    id: existing?.id || "",
    name: existing?.labelZh || existing?.name || "",
    shortTag: existing?.shortTag || "",
    protocol: existing?.protocol === "headless" ? "headless" : "acp",
    command: existing?.command || "",
    argsText: Array.isArray(existing?.args) ? existing.args.join(" ") : "acp",
    loginCmd: existing?.loginCmd || "",
    installCmd: existing?.installCmd || "",
  };
}

export function renderCustomTab(ctx) {
  const { esc, L, view } = ctx;
  const f = view.form || {};
  const isEdit = Boolean(f.editingId);
  const isAcp = f.protocol !== "headless";

  return `<div class="stack" style="gap:11px">
      <div class="field-hint">${esc(L("接入任何支持标准 ACP（推荐）或命令行 -p 无头调用的本地 CLI 工具。参数按空格拆分并安全直传，不经过 shell 拼接。", "Connect any local CLI supporting standard ACP (recommended) or headless -p execution. Arguments are split safely without shell interpolation."))}</div>
      <div class="field-grid">
        <div class="field">
          <label class="field-label">${esc(L("引擎标识 (ID)", "Engine ID"))}</label>
          <input class="input mono" data-cli-field="id" data-focus-key="cli-id" placeholder="my-cli" value="${esc(f.id || "")}" ${isEdit ? "disabled" : ""} maxlength="32" spellcheck="false" />
          <span class="field-hint">${esc(L("小写字母、数字、连字符，如 my-agent", "Lowercase letters, digits, hyphens (e.g. my-agent)"))}</span>
        </div>
        <div class="field">
          <label class="field-label">${esc(L("显示名称", "Display name"))}</label>
          <input class="input" data-cli-field="name" data-focus-key="cli-name" placeholder="${esc(L("例如：我的自定义 CLI", "e.g. My Custom CLI"))}" value="${esc(f.name || "")}" maxlength="60" />
        </div>
      </div>

      <div class="field">
        <label class="field-label">${esc(L("通信协议", "Protocol"))}</label>
        <div class="seg block">
          <button class="seg-btn ${isAcp ? "active" : ""}" data-action="cli-set-proto" data-proto="acp">${esc(L("ACP 协议（推荐 · 支持流式与只读护栏）", "ACP (Recommended · streaming & read-only guard)"))}</button>
          <button class="seg-btn ${!isAcp ? "active" : ""}" data-action="cli-set-proto" data-proto="headless">${esc(L("Headless（-p 无头命令）", "Headless (-p CLI)"))}</button>
        </div>
      </div>

      <div class="field-grid">
        <div class="field">
          <label class="field-label">${esc(L("可执行命令或路径", "Command or executable path"))}</label>
          <input class="input mono" data-cli-field="command" data-focus-key="cli-cmd" placeholder="${esc(isAcp ? "mycli" : "doubao")}" value="${esc(f.command || "")}" spellcheck="false" />
        </div>
        <div class="field">
          <label class="field-label">${esc(L("启动参数", "Arguments"))}</label>
          <input class="input mono" data-cli-field="argsText" data-focus-key="cli-args" placeholder="${esc(isAcp ? "acp 或 --acp" : "-p {prompt}")}" value="${esc(f.argsText || "")}" spellcheck="false" />
        </div>
      </div>

      <div class="field-grid">
        <div class="field">
          <label class="field-label">${esc(L("简称徽标（可选）", "Short badge (optional)"))}</label>
          <input class="input mono" data-cli-field="shortTag" placeholder="CLI" value="${esc(f.shortTag || "")}" maxlength="6" />
        </div>
        <div class="field">
          <label class="field-label">${esc(L("登录命令提示（可选）", "Login command hint (optional)"))}</label>
          <input class="input mono" data-cli-field="loginCmd" placeholder="mycli login" value="${esc(f.loginCmd || "")}" spellcheck="false" />
        </div>
      </div>

      ${view.error ? `<div class="field-hint" style="color:var(--red)">${esc(view.error)}</div>` : ""}
    </div>`;
}
