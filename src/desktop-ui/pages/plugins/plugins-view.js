import { esc, overlayShell } from "../../core/formatting.js";
import { isEn, t } from "../../core/translations.js";

const L = (zh, en) => isEn() ? en : zh;
const attr = (name, value) => `data-${name}="${esc(value)}"`;
const button = (action, text, attrs = "", style = "") =>
  `<button type="button" class="btn ${style}" data-action="plugin-${action}" ${attrs}>${esc(text)}</button>`;
const nameOf = p => L(p.nameZh, p.nameEn) || p.name;
const description = p => L(p.descriptionZh, p.descriptionEn) || p.description ||
  L("读取额度并同步到模型供应商与托盘", "Reads quota for Providers and the tray");
const manualSlots = p => p.credentials.filter(slot => !slot.internal);
const hostOnly = p => p.credentials.length && !p.authorization && !manualSlots(p).length;

function pluginStatus(p) {
  if (!p.enabled) return { text: L("未启用", "Disabled") };
  if (p.running) return { text: p.running === "authorize" ? t("pluginsPendingAuth") : t("testing") };
  if (p.needsLocalSigning) return { tone: "warn", text: L("需允许本地签名", "Signing permission") };
  if (p.needsCliLogin) return { tone: "warn", text: L("需登录 CLI", "Sign in to CLI") };
  const invalid = p.status === "unauthenticated" ||
    ["credential_missing", "credential_expired", "http_401"].includes(p.lastError?.code);
  const missing = !p.configuredSlots?.length || invalid;
  if (p.authorization && missing) return { tone: "warn", text: L("需浏览器授权", "Needs auth"), authorize: true };
  const manual = manualSlots(p);
  if (manual.length && (invalid || manual.some(slot => slot.localSign && !p.configuredSlots.includes(slot.id)))) {
    return { tone: "warn", text: L("需配置凭据", "Needs credentials") };
  }
  if (p.lastError || ["error", "timeout"].includes(p.status)) return { tone: "warn", text: L("读取异常", "Check plugin") };
  if (manual.length && missing) return { text: L("可选凭据", "Optional creds") };
  return { tone: "safe", text: hostOnly(p) ? L("自动复用 CLI", "Auto CLI reuse") : L("已就绪", "Ready") };
}

function shield(warn) {
  const symbol = warn ? '<path d="M12 8v4"/><path d="M12 16h.01"/>' : '<path d="m9 12 2 2 4-4"/>';
  return `<span class="plugin-icon${warn ? " warn" : ""}" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>${symbol}</svg></span>`;
}

function pluginRow(p, lock) {
  const { text, tone = "", authorize } = pluginStatus(p);
  const attrs = attr("plugin", p.id);
  const title = esc(nameOf(p));
  return `<div class="plugin-row${p.enabled ? "" : " is-off"}" data-action="plugin-manage" ${attrs}>
    ${shield(tone === "warn")}
    <div class="plugin-info">
      <div class="plugin-name-line"><span class="plugin-name truncate">${title}</span><span class="plugin-version mono" title="v${esc(p.version)}">v${esc(p.version)}</span>
        ${p.sourceBound ? `<span class="plugin-source">${L("本地目录", "Local folder")}</span>` : ""}</div>
      <span class="plugin-desc truncate">${esc(description(p))}</span>
    </div>
    <div class="plugin-actions">
      <span class="plugin-pill ${tone}">${esc(text)}</span>
      ${authorize ? button("quick-auth", L("去授权", "Authorize"), `${attrs} ${lock}`, "xs") : ""}
      <button class="plugin-manage" data-action="plugin-manage" ${attrs} aria-label="${L("管理", "Manage")} ${title}">${L("管理", "Manage")} ›</button>
      <button class="switch${p.enabled ? " on" : ""}" data-action="plugin-toggle" ${attrs} role="switch" aria-checked="${p.enabled}" aria-label="${title}" ${lock}></button>
    </div>
  </div>`;
}

function heading(title, sub = "") {
  return `<div class="plugin-heading"><div><strong>${title}</strong>${sub ? `<div class="plugin-desc">${esc(sub)}</div>` : ""}</div>
    <button class="btn xs" data-action="close-modal">${L("关闭", "Close")}</button></div>`;
}

function detail(key, value, style = "") {
  return `<div class="plugin-kv"><span>${esc(key)}</span><span class="${style}">${esc(value)}</span></div>`;
}

function securityNote(p) {
  if (p.needsCliLogin) return L("请先登录本机 CLI，再为对应账号授权。", "Sign in to the local CLI before authorizing its account.");
  if (hostOnly(p)) return L("由宿主代签复用已登录 CLI，插件进程不接触明文凭据。", "The host reuses the signed-in CLI without exposing tokens to the plugin.");
  if (p.credentials.some(slot => slot.localSign && !slot.domainScoped)) return L("凭据保存在本地加密库，允许后插件可读取签名凭据用于本地签名。", "Credentials are encrypted locally. Once approved, the plugin can read signing credentials to sign requests.");
  if (p.credentials.some(slot => slot.domainScoped === false)) return L("凭据保存在本地加密库。插件可读取未限定域名的凭据。", "Credentials are encrypted locally. The plugin can read credentials without a domain restriction.");
  if (p.authorization) return L("浏览器授权后存入本地加密凭据库，宿主代为注入请求头。", "After browser authorization, the host stores credentials in the local encrypted vault and injects request headers.");
  return p.credentials.length ? L("凭据保存在本地加密凭据库，由宿主按白名单域名注入。", "The host stores credentials in the local encrypted vault and injects them only for allowed domains.")
    : L("该插件无需配置凭据。", "This plugin needs no credentials.");
}

function credentialField(p, slot, lock) {
  const saved = p.configuredSlots.includes(slot.id);
  const attrs = `${attr("plugin", p.id)} ${attr("slot", slot.id)} ${lock}`;
  const id = `plugin-secret-${esc(slot.id)}`;
  return `<div class="plugin-credential">
    <label for="${id}">${esc(slot.label)}${saved ? L(" · 已保存", " · Saved") : ""}</label>
    <div class="plugin-controls"><input type="password" class="input" id="${id}" autocomplete="off" data-plugin-draft data-focus-key="${id}"
      placeholder="${L("输入凭据存入本地加密库…", "Enter secret for local vault…")}" ${lock}>
      ${button("save-secret", L("保存", "Save"), attrs)}</div>
    ${slot.fileExtension || saved ? `<div class="plugin-controls">
      ${slot.fileExtension ? button("import-secret", L("导入 .info", "Import .info"), attrs, "xs") : ""}
      ${saved ? button("delete-secret", L("移除凭据", "Remove credential"), attrs, "xs") : ""}</div>` : ""}
  </div>`;
}

function authButtons(p, attrs, masked) {
  if (!p.authorization) return "";
  const text = p.configuredSlots.length ? L("重新授权", "Re-authorize") : t("pluginsAuthorize");
  if (!p.authorizationOptions.length) return button("authorize", text, attrs, "primary");
  return p.authorizationOptions.map(({ id, label }, i) => {
    const option = p.accountLabels && (masked || isEn()) ? L(`账号 ${i + 1}`, `Account ${i + 1}`) : label;
    return button("authorize", `${text} · ${option}`, `${attrs} ${attr("option", id)}`, "primary");
  }).join("");
}

function renderDrawer(p, masked, lock) {
  const attrs = attr("plugin", p.id);
  const runAttrs = `${attrs} ${lock} ${!p.enabled || p.running || p.needsLocalSigning ? "disabled" : ""}`;
  const source = p.bundled ? L("内置", "Bundled") : p.sourceBound ? "" : L("本地副本", "Local copy");
  const accounts = p.accountLabels || [...new Set(p.snapshots.map(s => s.accountLabel).filter(Boolean))];
  const error = p.lastError;
  const diagnostic = error && [error.slot, error.host, error.httpStatus && `HTTP ${error.httpStatus}`, error.code].filter(Boolean).join(" · ");
  return `${heading(`${esc(nameOf(p))} <span class="plugin-version mono">v${esc(p.version)}</span>`, description(p))}
    <div class="plugin-box">
      ${detail(L("状态", "Status"), pluginStatus(p).text)}
      ${detail(L("本地来源", "Local source"), [source, p.sourcePath].filter(Boolean).join(" · ") || "—", "mono")}
      ${detail(t("pluginsDomains"), p.allowedDomains.join(", ") || L("无", "None"), "mono")}
      ${accounts.length ? detail(L("关联账号", "Account"), masked ? "••••••" : accounts.join(" · "), "mono") : ""}
      ${error ? `<div class="plugin-error">${esc(L(error.messageZh, error.messageEn))}<div class="plugin-error-detail">${esc(diagnostic)}</div></div>` : ""}
    </div>
    <div class="plugin-box"><strong>${t("pluginsCredentials")}</strong><div>${esc(securityNote(p))}</div>
      ${p.needsLocalSigning ? button("signing", L("设置本地签名权限", "Set signing permission"), `${attrs} ${lock}`) : ""}
      ${manualSlots(p).map(slot => credentialField(p, slot, lock)).join("")}
    </div>
    <div class="plugin-controls plugin-footer">
      ${p.running === "authorize" ? button("cancel-auth", L("取消授权", "Cancel authorization"), attrs) : authButtons(p, runAttrs, masked)}
      ${button("test", t("pluginsTest"), runAttrs)}
      ${p.sourceBound ? button("sync", t("pluginsSyncNow"), `${attrs} ${lock}`) : ""}
      ${button("remove", t("pluginsUninstall"), `${attrs} ${lock}`, "danger")}
    </div>`;
}

function renderImport(lock) {
  return `${heading(t("pluginsImport"))}
    <div>${L("选择插件文件夹或 .zip 压缩包。文件夹支持一键同步。", "Pick a local plugin folder or .zip package. Folders support one-click sync.")}</div>
    <input class="input mono" id="plugin-path" data-plugin-draft data-focus-key="plugin-path" placeholder="${t("pluginsPath")}" aria-label="${t("pluginsPath")}" ${lock}>
    <div class="plugin-controls">
      ${button("pick", t("pluginsChooseFolder"), `data-kind="folder" ${lock}`)}
      ${button("pick", t("pluginsChooseZip"), `data-kind="zip" ${lock}`)}
      ${button("install", L("导入", "Import"), lock, "primary")}
    </div>`;
}

// Only permission increases and special capabilities need an explicit grant.
function renderPermission(preview, lock) {
  const { plugin, isUpdate, addedDomains, addedPermissions } = preview;
  const grants = [
    ...(addedPermissions || []).filter(key => key !== "cross-cli" && !key.endsWith(":local-sign")),
    plugin.crossCli && L("跨 CLI 访问", "Cross-CLI access"),
    ...plugin.credentials.filter(s => s.localSign).map(s => L(`本地签名 · ${s.label}`, `Local signing · ${s.label}`)),
  ].filter(Boolean);
  return `${heading(esc(`${plugin.name} v${plugin.version}`))}
    <div>${L("此插件申请以下权限，仅允许可信来源。", "Allow these permissions only for a trusted source.")}</div>
    <div class="plugin-box">
      ${detail(t("pluginsDomains"), (addedDomains?.length ? addedDomains : plugin.allowedDomains).join(", ") || "—")}
      ${grants.length ? detail(L("权限", "Permissions"), grants.join(", ")) : ""}
    </div>
    <div class="plugin-controls">${button("approve", preview.installedOnly ? L("允许本地签名", "Allow local signing") : isUpdate ? L("允许并同步", "Allow and sync") : L("允许并导入", "Allow and import"), lock, "primary")}</div>`;
}

export function createPluginsView({ api, schedule, ui, openModal, closeModal, showError, showToast }) {
  let rows = null, error = "", inFlight = null;
  let visible = false, reload = false, busy = false, sequence = 0;
  const post = (path, body = {}) => api(path, { method: "POST", body });
  const find = id => rows?.find(p => p.id === id);
  const reveal = (form, fields = {}) => openModal({ type: "plugin", form, key: ++sequence, ...fields });

  function load() {
    if (inFlight) return inFlight;
    inFlight = api("/api/plugins")
      .then(data => { rows = data.plugins; error = ""; })
      .catch(err => { error = err.message; })
      .finally(() => {
        inFlight = null;
        schedule();
        if (reload && visible) void load();
        reload = false;
      });
    return inFlight;
  }

  function quotaUpdated() {
    if (!visible) return;
    if (inFlight) reload = true;
    else void load();
  }

  function syncPage(page) {
    if (visible === (page === "plugins")) return;
    visible = page === "plugins";
    if (visible) void load();
  }

  function renderPage() {
    const lock = busy ? "disabled" : "";
    const count = rows?.filter(p => p.enabled).length || 0, total = rows?.length || 0;
    const summary = L(`已启用 ${count} / 共 ${total} 个 · 仅本地加载`, `${count} of ${total} enabled · Local only`);
    const body = total ? `<div class="plugin-list">${rows.map(p => pluginRow(p, lock)).join("")}</div>`
      : error ? "" : rows ? `<div class="card empty-state">${t("pluginsEmpty")}</div>`
      : `<div class="plugin-loading" role="status">${t("loading")}</div>`;
    return `<section class="content-inner plugin-section">
      <div class="plugin-head">
        <div><strong>${t("navPlugins")}</strong><span>${summary}</span></div>
        <div class="plugin-controls">${button("sync-all", t("pluginsSyncAll"), lock)}${button("import", L("+ 导入本地插件", "+ Import local"), lock, "primary")}</div>
      </div>
      ${error ? `<div class="plugin-error" role="alert">${esc(error)} ${button("retry", L("重试", "Retry"))}</div>` : ""}
      ${body}
      <div class="plugin-note">${L("额度数据由已启用插件自动汇入「模型供应商」、左下角与托盘小窗。点击任意行管理凭据、白名单与本地同步。", "Enabled plugins feed quota into Providers, sidebar footer & tray. Click any row to manage credentials, domains & local sync.")}</div>
    </section>`;
  }

  function renderModal(modal) {
    const lock = busy ? "disabled" : "";
    const p = find(modal.id);
    const drawer = modal.form === "manage";
    let body;
    if (modal.form === "import") body = renderImport(lock);
    else if (modal.form === "permission") body = renderPermission(modal.preview, lock);
    else if (!p) body = heading(L("插件已移除", "Plugin removed"));
    else if (drawer) body = renderDrawer(p, ui.privacyMask, lock);
    else if (modal.form === "authorize") body = `${heading(esc(nameOf(p)))}
      <div class="plugin-controls">${authButtons(p, `${attr("plugin", p.id)} ${lock}`, ui.privacyMask)}</div>`;
    else body = `${heading(t("pluginsUninstall"))}<div>${esc(L(`卸载 ${nameOf(p)} 并删除其凭据？`, `Uninstall ${nameOf(p)} and delete its credentials?`))}</div>
      <div class="plugin-controls">${button("confirm-remove", t("pluginsUninstall"), lock, "danger")}</div>`;
    return overlayShell(`<section class="${drawer ? "plugin-drawer modal-body" : "modal narrow plugin-modal"}" role="dialog" aria-modal="true" aria-label="${esc(p ? nameOf(p) : t("navPlugins"))}" data-plugin-form="${esc(modal.key)}">
      ${body}${modal.error ? `<div class="plugin-error" role="alert">${esc(modal.error)}</div>` : ""}
    </section>`, drawer ? "drawer plugin-overlay" : "plugin-overlay");
  }

  async function submit(task, modal) {
    if (busy) return;
    busy = true;
    if (modal) modal.error = "";
    schedule();
    try {
      await task();
      await inFlight;
      await load();
    } catch (e) {
      if (modal && ui.modal === modal) modal.error = e.message;
      else showError("", e);
    } finally {
      busy = false;
      schedule();
    }
  }

  async function install(preview, approved = false) {
    await post("/api/plugins/install", { previewToken: preview.previewToken, confirmed: true,
      ...(approved && { confirmedSpecial: true }) });
    showToast(preview.installedOnly ? L("已允许本地签名", "Local signing allowed") : preview.isUpdate ? L("已从本地同步", "Synced from folder") : L("已导入插件，可通过开关启用", "Plugin imported. Use the switch to enable it."));
  }

  async function nextPermission(ids, modal) {
    if (!ids.length) return;
    const preview = await post("/api/plugins/preview", { pluginId: ids[0] });
    if ((ui.modal || null) === modal && visible) reveal("permission", { preview, remaining: ids.slice(1) });
  }

  async function sync(id, modal) {
    const { results } = await post("/api/plugins/sync", id ? { pluginId: id } : {});
    const failed = results.filter(r => r.status === "error" || r.status === "unbound");
    const pending = results.filter(r => r.status === "pending").map(r => r.id);
    if (failed.length) {
      const names = failed.map(r => find(r.id)?.name || r.id).join(", ");
      showToast(L(`同步失败，请检查源目录 · ${names}`, `Sync failed. Check source folders · ${names}`), "error");
    } else if (!results.length) showToast(L("暂无绑定的本地目录", "No linked local folders"));
    else if (!pending.length) showToast(results.some(r => r.status === "updated")
      ? L("已从本地同步", "Synced from folder") : L("本地插件已是最新", "Local plugins are up to date"));
    await nextPermission(pending, modal);
  }

  async function handleAction(action, target) {
    const name = action.slice("plugin-".length);
    const { plugin: id, slot, kind, option } = target.dataset;
    const modal = ui.modal?.type === "plugin" ? ui.modal : null;
    const p = find(id);
    const path = id && `/api/plugins/${encodeURIComponent(id)}`;
    const field = () => document.getElementById(`plugin-secret-${slot}`);
    switch (name) {
      case "retry": return load();
      case "import": return reveal("import");
      case "manage": return reveal("manage", { id });
      case "remove": return reveal("remove", { id });
      case "confirm-remove": return submit(async () => {
        await api(`/api/plugins/${encodeURIComponent(modal.id)}`, { method: "DELETE" });
        if (ui.modal === modal) closeModal();
      }, modal);
      case "toggle": return submit(() => post(`${path}/enable`, { enabled: !p.enabled }));
      case "signing": return submit(() => nextPermission([id], modal), modal);
      case "sync":
      case "sync-all": return submit(() => sync(id, modal), modal);
      case "pick": return submit(async () => {
        const picked = await post("/api/plugins/pick-path", { kind });
        if (picked.path && ui.modal === modal) document.getElementById("plugin-path").value = picked.path;
      }, modal);
      case "install": return submit(async () => {
        const path = document.getElementById("plugin-path").value.trim();
        if (!path) throw new Error(L("请选择文件夹或 .zip 文件", "Choose a folder or .zip file"));
        const preview = await post("/api/plugins/preview", { path });
        if (ui.modal !== modal) return;
        if (preview.requiresSpecialConfirmation) return reveal("permission", { preview });
        await install(preview);
        if (ui.modal === modal) closeModal();
      }, modal);
      case "approve": return submit(async () => {
        await install(modal.preview, true);
        if (ui.modal !== modal) return;
        closeModal();
        if (modal.remaining?.length) await nextPermission(modal.remaining, null);
      }, modal);
      case "quick-auth":
      case "authorize":
      case "test":
      case "cancel-auth": {
        const quick = name === "quick-auth";
        if (quick && p.authorizationOptions.length > 1) return reveal("authorize", { id });
        const verb = quick ? "authorize" : name === "cancel-auth" ? "cancel-authorization" : name;
        return submit(async () => {
          const result = await post(`${path}/${verb}`, { option: quick ? p.authorizationOptions[0]?.id : option });
          if (result.accepted === false) throw new Error(L("插件正在运行", "Plugin is already running"));
          if (modal?.form === "authorize" && ui.modal === modal) closeModal();
          if (verb === "test") showToast(L("已开始测试读取", "Test started"));
        }, modal);
      }
      case "save-secret":
      case "delete-secret":
      case "import-secret": return submit(async () => {
        let data = name === "delete-secret" ? { remove: true } : { value: field()?.value || "" };
        if (name === "import-secret") {
          const picked = await post("/api/plugins/pick-path", { kind: "info" });
          if (!picked.path || ui.modal !== modal) return;
          data = { file: picked.path };
        }
        if (data.value?.trim() === "") throw new Error(L("请输入凭据", "Enter a credential"));
        await post(`${path}/credentials/${encodeURIComponent(slot)}`, data);
        if (ui.modal === modal && field()) field().value = "";
        showToast(data.remove ? L("凭据已移除", "Credential removed") : L("已存入本地加密库", "Saved to local vault"));
      }, modal);
    }
  }

  return { syncPage, quotaUpdated, renderPage, renderModal, handleAction };
}

export function preservePluginFields(root, replace) {
  const previous = root.querySelector("[data-plugin-form]");
  const draft = previous && [...previous.querySelectorAll("[data-plugin-draft]")].map(({ id, value }) => ({ id, value }));
  replace();
  const current = root.querySelector("[data-plugin-form]");
  if (!current || !previous || current.dataset.pluginForm !== previous.dataset.pluginForm) return;
  for (const { id, value } of draft) {
    const input = document.getElementById(id);
    if (input && current.contains(input)) input.value = value;
  }
}
