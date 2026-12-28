import { renderSnapshotQuotaBars } from "../../modals/quota-bars.js";
import { esc, modalHeader, overlayShell } from "../../core/formatting.js";
import { isEn, t } from "../../core/translations.js";

const L = (zh, en) => isEn() ? en : zh;

const button = (action, text, attributes = "", style = "") =>
  `<button type="button" class="btn xs ${style}" data-action="plugin-${action}" ${attributes}>${esc(text)}</button>`;
const attr = (name, value) => `data-${name}="${esc(value)}"`;
const pluginAttrs = (plugin) => attr("plugin", plugin.id);
const hint = (text) => `<div class="field-hint">${esc(text)}</div>`;

function permissionScope(plugin) {
  const hosts = plugin.allowedDomains.join(", ") || L("无", "None");
  const slots = plugin.credentials.map(({ label, domains }) =>
    domains.length ? `${label} (${domains.join(", ")})` : label).join(" · ") || L("无", "None");
  return `<div class="plugin-permissions">
    <div><strong>${esc(t("pluginsDomains"))}</strong>${hint(hosts)}</div>
    <div><strong>${esc(t("pluginsCredentials"))}</strong>${hint(slots)}</div>
  </div>`;
}

function kvRow(key, value) {
  return `<div class="plugin-kv-row"><span class="plugin-kv-key">${esc(key)}</span><span class="plugin-kv-val">${esc(value)}</span></div>`;
}

/** #42a prototype shield: check = host-proxy credentials, alert = a credential the user must supply. */
function pluginShield(plugin) {
  const nonInternal = (plugin.credentials || []).filter((slot) => !slot.internal);
  const configured = new Set(plugin.configuredSlots || []);
  const needsUserCreds = !(plugin.authorization && configured.size > 0) && nonInternal.some((slot) => !configured.has(slot.id));
  return needsUserCreds
    ? `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>`
    : `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>`;
}

function credPill(plugin) {
  const nonInternal = (plugin.credentials || []).filter((slot) => !slot.internal);
  const configured = new Set(plugin.configuredSlots || []);
  if (plugin.id === "workbuddy-quota") {
    if (!configured.size) {
      return '<span class="plugin-pill special">' + (plugin.enabled
        ? L("请用浏览器授权 WorkBuddy", "Authorize WorkBuddy in browser")
        : L("开启开关后可浏览器授权", "Enable switch to authorize")) + '</span>';
    }
    const regions = [];
    if (configured.has("cn_oauth") || configured.has("cn_desktop")) regions.push(L("国内", "CN"));
    if (configured.has("global_oauth") || configured.has("global_desktop")) regions.push(L("国际", "Global"));
    if (regions.length) {
      return `<span class="plugin-pill safe"><span class="plugin-dot green"></span>${esc(L("已授权 · ", "Authorized · ") + regions.join(" / "))}</span>`;
    }
  }
  if (plugin.id === "doubao-quota") {
    if (!configured.size) {
      return '<span class="plugin-pill special">' + (plugin.enabled
        ? L("请用浏览器授权豆包", "Authorize Doubao in browser")
        : L("开启开关后可浏览器授权", "Enable switch to authorize")) + '</span>';
    }
    return `<span class="plugin-pill safe"><span class="plugin-dot green"></span>${esc(L("已授权 · 豆包", "Authorized · Doubao"))}</span>`;
  }
  if (plugin.id === "qoder-quota" && !configured.size) {
    return '<span class="plugin-pill">' + L("可选手动凭据", "Optional credentials") + '</span>';
  }
  if (nonInternal.length && !configured.size) {
    return `<span class="plugin-pill special"><span class="plugin-dot amber"></span>${esc(t("pluginsCredsPending"))}</span>`;
  }
  if (nonInternal.length) {
    return `<span class="plugin-pill safe"><span class="plugin-dot green"></span>${esc(t("pluginsCredsConfigured"))}</span>`;
  }
  return `<span class="plugin-pill safe"><span class="plugin-dot green"></span>${esc(t("pluginsHostProxy"))}</span>`;
}

/** Source-sync state from the #39 contract fields only — absent fields render nothing, never a fabricated state. */
function syncText(plugin) {
  if (plugin.bundled) return '<span class="plugin-sync-inline">' + L("随应用更新", "Bundled") + '</span>';
  const pending = plugin.pendingUpdate;
  if (pending) {
    return `<span class="plugin-sync-inline amber">${L(`源目录有新版本 v${pending.version || ""}`, `Source has v${pending.version || ""}`)}</span>`;
  }
  if (plugin.sourceBound === true) return `<span class="plugin-sync-inline"><span class="plugin-dot green"></span>${esc(t("pluginsBoundSync"))}</span>`;
  if (plugin.sourceBound === false) return `<span class="plugin-sync-inline"><span class="plugin-dot muted"></span>${esc(t("pluginsLocalOnly"))}</span>`;
  if (plugin.syncStatus === "synced") return `<span class="plugin-sync-inline"><span class="plugin-dot green"></span>${esc(t("pluginsBoundSync"))}</span>`;
  return "";
}

function section(title, action, content) {
  return `<section class="content-inner plugin-section">
    <div class="section-head"><span class="section-title">${esc(title)}</span><div class="spacer"></div>${action}</div>
    ${content}
  </section>`;
}

function loading() {
  return `<div class="card pad plugin-loading" role="status"><span class="cli-spinner"></span>${esc(t("loading"))}</div>`;
}

function errorCard(error, retry) {
  return `<div class="card pad plugin-controls" role="alert">${hint(error)}${button(retry, L("重试", "Retry"))}</div>`;
}

function pluginCard(plugin, busy, expanded) {
  const attrs = pluginAttrs(plugin);
  const lock = busy || Boolean(plugin.running);
  const runAttrs = `${attrs} ${!plugin.enabled || lock ? "disabled" : ""}`;
  const reading = plugin.running === "quota";
  const authOptions = plugin.authorizationOptions.length ? plugin.authorizationOptions : [{ id: "", label: t("pluginsAuthorize") }];
  const authTitle = !plugin.enabled ? `title="${esc(L("请先开启右上角插件开关", "Enable the plugin switch first"))}"` : "";
  const auth = plugin.authorization && authOptions.map((item) => button("authorize", plugin.id === "workbuddy-quota" ? (item.id === "cn" ? L("浏览器授权 · 国内", "Authorize CN") : L("浏览器授权 · 国际", "Authorize Global")) : item.label,
    `${runAttrs} ${attr("option", item.id)} ${authTitle}`)).join("");
  const cancelAuth = plugin.running === "authorize" ? button("cancel-auth", L("取消授权", "Cancel authorization"), attrs) : "";
  // WT-1 reports a structured lastError: { code, messageZh, messageEn, slot, host, httpStatus }.
  const lastError = plugin.lastError && typeof plugin.lastError === "object" ? plugin.lastError : null;
  const localizedError = lastError
    ? String((isEn() ? lastError.messageEn : lastError.messageZh) || lastError.messageZh || lastError.messageEn || "").trim()
    : "";
  const errorDetail = lastError
    ? [lastError.slot, lastError.host, lastError.httpStatus != null && lastError.httpStatus !== "" ? `HTTP ${lastError.httpStatus}` : "", lastError.code]
        .filter(Boolean)
        .join(" · ")
    : "";
  const status = reading ? t("testing") : plugin.running === "authorize" ? t("pluginsPendingAuth") :
    plugin.status === "authorized" ? L("授权成功，可以刷新额度", "Authorized. Refresh quota when ready.") :
      plugin.status === "timeout" ? L("插件执行超时，请重试", "Plugin timed out. Try again.") :
        plugin.status === "error" && !localizedError ? L("插件执行失败，请检查凭据后重试", "Plugin execution failed. Check credentials and retry.") :
          plugin.status === "unknown" ? L("插件未返回可展示的额度", "The plugin returned no usable quota.") : "";
  const pending = plugin.pendingUpdate || null;
  const subline = [plugin.category, [plugin.author, plugin.license].filter(Boolean).join(" · ")].filter(Boolean).join(" · ");
  const description = typeof plugin.description === "string" ? plugin.description.trim() : "";
  const credNote = typeof plugin.credentialNote === "string" && plugin.credentialNote.trim()
    ? plugin.credentialNote
    : (plugin.credentials || []).filter((slot) => !slot.internal).length
      ? L("凭据保存于加密凭据库，插件进程无法读取明文。", "Credentials live in the encrypted vault; the plugin process never sees plaintext.")
      : L("由 A.stand 宿主进程在发出请求时代为注入凭证，插件进程不接触原值。", "The A.stand host injects credentials when sending requests; the plugin process never sees the raw value.");
  const canSync = plugin.sourceBound === true || pending;
  return `<article class="card pad plugin-card-a ${!plugin.enabled ? "disabled" : ""} ${pending ? "needs-review" : ""}">
    <div class="plugin-card-a-head">
      <div class="plugin-card-a-id">
        <div class="plugin-icon-a" aria-hidden="true">${pluginShield(plugin)}</div>
        <div class="plugin-card-a-main">
          <div class="plugin-card-title-row">
            <span class="plugin-card-title">${esc(plugin.name)}</span>
            <span class="plugin-card-ver mono">v${esc(plugin.version)}</span>
          </div>
          ${subline ? `<div class="plugin-card-sub">${esc(subline)}</div>` : ""}
        </div>
      </div>
      <button type="button" class="switch sm ${plugin.enabled ? "on" : ""}" data-action="plugin-toggle" ${attrs}
        role="switch" aria-checked="${plugin.enabled}" aria-label="${esc(plugin.name)}" ${busy ? "disabled" : ""}></button>
    </div>
    ${description ? `<div class="plugin-card-desc">${esc(description)}</div>` : ""}
    ${status ? `<div class="field-hint" role="status">${esc(status)}</div>` : ""}
    ${localizedError ? `<div class="field-hint" role="status">${esc(localizedError)}</div>` : ""}
    ${errorDetail ? `<div class="field-hint plugin-error-detail">${esc(errorDetail)}</div>` : ""}
    <div class="plugin-card-a-meta">
      <div class="plugin-meta-left">${credPill(plugin)}${syncText(plugin)}${plugin.authorization && !expanded ? `${auth}${cancelAuth}` : ""}</div>
      <div class="plugin-meta-actions">
        ${pending ? button("review", t("pluginsReviewUpdate"), attrs, "amber") : ""}
        <button type="button" class="btn xs" data-action="plugin-expand" ${attrs} aria-expanded="${expanded}">${esc(expanded ? L("收起", "Collapse") : t("pluginsDetail"))}</button>
      </div>
    </div>
    ${plugin.authorization && !expanded && plugin.enabled && plugin.snapshots?.some((s) => s.windows?.length) ? `<div class="plugin-fold-panel">${plugin.snapshots.filter((s) => s.windows?.length).map((snapshot) =>
      `<div class="plugin-snapshot">${snapshot.region !== "default" ? hint(snapshot.region === "cn" ? L("国内版 (CN)", "CN") : snapshot.region === "global" ? L("国际版 (Global)", "Global") : snapshot.region) : ""}${renderSnapshotQuotaBars(snapshot)}</div>`).join("")}</div>` : ""}
    ${expanded ? `<div class="plugin-fold-panel">
      ${kvRow(L("凭证边界", "Credential boundary"), credNote)}
      ${kvRow(t("pluginsDomains"), (plugin.allowedDomains || []).join(", ") || L("无", "None"))}
      ${plugin.sourceBound != null || pending ? kvRow(L("源目录绑定", "Source binding"), pending
        ? L(`有待复核更新 v${pending.version || ""}`, `Update v${pending.version || ""} awaiting review`)
        : plugin.bundled ? L("随应用更新", "Bundled") : plugin.sourceBound ? t("pluginsBoundSync") : t("pluginsLocalOnly")) : ""}
      ${plugin.enabled ? plugin.snapshots.map((snapshot) =>
        `<div class="plugin-snapshot">${snapshot.region !== "default" ? hint(snapshot.region) : ""}${renderSnapshotQuotaBars(snapshot)}</div>`).join("") : ""}
      <div class="plugin-controls plugin-fold-actions">
        ${pending ? button("review", L("复核并同步", "Review & sync"), attrs, "amber")
          : canSync ? button("sync", t("pluginsSyncNow"), `${attrs} ${busy ? "disabled" : ""}`) : ""}
        ${plugin.credentials.some((slot) => !slot.internal) ? button("creds", t("pluginsCredentials"), attrs) : ""}
        ${auth || ""}
        ${cancelAuth}
        ${button("test", t("pluginsTest"), runAttrs)}
        ${button("refresh", t("refreshQuota"), runAttrs)}
        ${button("remove", t("pluginsUninstall"), `${attrs} ${busy ? "disabled" : ""}`, "danger")}
      </div>
    </div>` : ""}
  </article>`;
}

function renderImport(modal, lock) {
  const isReview = modal.form === "review";
  if (!modal.preview && isReview) {
    return `<div class="field-hint" role="status">${esc(L("正在读取待复核更新…", "Reading the pending update…"))}</div>`;
  }
  if (!modal.preview) return `
    <label class="form-field"><span>${esc(t("pluginsPath"))}</span>
      <input class="input" id="plugin-path" data-plugin-draft data-focus-key="plugin-path" value="${esc(modal.path || "")}"></label>
    <div class="plugin-controls">
      ${button("pick", t("pluginsChooseFolder"), `data-kind="folder" ${lock}`)}
      ${button("pick", t("pluginsChooseZip"), `data-kind="zip" ${lock}`)}
      ${button("preview", t("pluginsReview"), lock, "primary")}
    </div>`;
  const plugin = modal.preview.plugin;
  // #42a/#39 — the special-risk second checkbox appears ONLY when the server preview says
  // so (requiresSpecialConfirmation); the frontend never invents a review state of its own.
  const special = modal.preview.requiresSpecialConfirmation === true;
  const pending = modal.preview.pendingUpdate || modal.pendingUpdate || null;
  const addedDomains = [...new Set([
    ...(Array.isArray(pending?.addedDomains) ? pending.addedDomains : []),
    ...(Array.isArray(modal.preview.addedDomains) ? modal.preview.addedDomains : []),
  ])];
  const addedPermissions = [...new Set([
    ...(Array.isArray(pending?.addedPermissions) ? pending.addedPermissions : []),
    ...(Array.isArray(modal.preview.addedPermissions) ? modal.preview.addedPermissions : []),
  ].map(String))];
  const newVersion = pending?.version || modal.preview.newVersion || "";
  const summary = [
    kvRow(L("插件名称", "Plugin"), `${plugin.name} (v${plugin.version})`),
    ...(isReview || newVersion ? [kvRow(L("版本变更", "Version"), isReview && plugin.version
      ? L(`当前 v${modal.currentVersion || ""} → v${newVersion || plugin.version}`, `Current → v${newVersion || plugin.version}`)
      : `v${newVersion || plugin.version}`)] : []),
    kvRow(L("作者 / 许可证", "Author / license"), [plugin.author, plugin.license].filter(Boolean).join(" · ") || L("无", "None")),
    kvRow(t("pluginsDomains"), (plugin.allowedDomains || []).join(", ") || L("无", "None")),
    ...(addedDomains.length ? [kvRow(L("新增白名单域名", "Newly allowed domains"), `+ ${addedDomains.join(", ")}`)] : []),
    ...(addedPermissions.length ? [kvRow(L("新增权限", "New permissions"), addedPermissions.join(", "))] : []),
  ].join("");
  return `<div class="plugin-summary-box">${summary}</div>
    ${permissionScope(plugin)}
    <div class="plugin-risk-box">
      <div class="plugin-risk-title">${esc(L("常规同步说明", "Routine sync"))}</div>
      ${esc(isReview
        ? L("确认后将从源目录拉取新版本覆盖本地副本，并保留当前启用状态与凭据范围。", "Confirming pulls the new version from the source folder over the local copy, keeping the current enable state and credential scope.")
        : L("导入后记录源目录并自动同步常规更新；常规请求由 A.stand 宿主进程在外部代为注入凭证，插件本体无法读取明文 Token。", "After import the source folder is recorded and routine updates sync automatically; the A.stand host injects credentials externally and the plugin never reads plaintext tokens."))}
    </div>
    ${special ? `<div class="plugin-risk-box special">
      <div class="plugin-risk-title">${esc(L("特殊风险", "Special risk"))}</div>
      ${esc(L("本次涉及本地签名、跨 CLI 凭据复用或新增域名/权限，请确认代码完全可信后再放行。", "This involves local signing, cross-CLI credential reuse, or newly allowed domains/permissions. Only proceed if the code is fully trusted."))}
    </div>` : ""}
    <label class="plugin-consent">
      <input type="checkbox" id="plugin-consent" data-plugin-draft>
      <span>${esc(isReview
        ? L("我已核对源目录内容可信，同意同步更新本地插件副本。", "I verified the source folder is trustworthy and agree to sync this plugin update.")
        : t("pluginsConfirm"))}</span>
    </label>
    ${special ? `<label class="plugin-consent special">
      <input type="checkbox" id="plugin-consent-special" data-plugin-draft>
      <span>${esc(L("我明确知晓本次特殊风险（新增域名/权限或本地签名）并自愿放行。", "I explicitly acknowledge this special risk (new domains/permissions or local signing) and proceed voluntarily."))}${addedDomains.length ? ` <span class="mono">${esc(addedDomains.join(", "))}</span>` : ""}</span>
    </label>` : ""}
    <div class="plugin-controls">
      ${isReview ? "" : button("back", L("返回", "Back"), lock)}${button("install", isReview ? L("确认更新并同步", "Confirm update & sync") : L("安装", "Install"), lock, "primary")}
    </div>`;
}

function renderCredentials(plugin, lock) {
  return plugin.credentials.filter((slot) => !slot.internal).map((slot) => {
    const configured = plugin.configuredSlots.includes(slot.id);
    const attrs = `${pluginAttrs(plugin)} ${attr("slot", slot.id)} ${lock}`;
    const field = `plugin-secret-${slot.id}`;
    return `<div class="plugin-credential">
      <label class="form-field"><span>${esc(slot.label)}</span>
        <input class="input" type="password" id="${esc(field)}" autocomplete="off" data-plugin-draft data-focus-key="${esc(field)}"></label>
      ${hint(configured ? L("已保存到加密凭据库", "Stored in the encrypted vault") : L("尚未配置", "Not configured"))}
      <div class="plugin-controls">
        ${button("save-secret", L("保存", "Save"), attrs, "primary")}
        ${slot.fileExtension ? button("import-secret", L("选择 .info 文件", "Choose .info file"), attrs) : ""}
        ${configured ? button("delete-secret", L("移除凭据", "Remove credential"), attrs) : ""}
      </div>
    </div>`;
  }).join("");
}

export function createPluginsView({ api, schedule, ui, openModal, closeModal, showError, showToast }) {
  // Only the standalone plugins page owns a list. Providers no longer mounts the legacy official
  // quota wall, so it never requests `/api/quotas` through this view.
  const pages = { plugins: { rows: null, error: "", inFlight: null } };
  let visible = "";
  let sequence = 0;
  let busy = false;
  const expandedIds = new Set();
  const post = (path, body = {}) => api(path, { method: "POST", body });

  function load(page) {
    const view = pages[page];
    if (!view || view.inFlight) return view?.inFlight;
    view.inFlight = api("/api/plugins")
      .then((data) => {
        view.rows = data.plugins;
        view.error = "";
      })
      .catch((error) => { view.error = error.message; })
      .finally(() => {
        view.inFlight = null;
        schedule();
        if (view.reload) {
          view.reload = false;
          if (visible === page) void load(page);
        }
      });
    return view.inFlight;
  }

  function quotaUpdated() {
    if (visible !== "plugins") return;
    if (pages.plugins.inFlight) pages.plugins.reload = true;
    else void load("plugins");
  }

  function syncPage(page) {
    const next = Object.hasOwn(pages, page) ? page : "";
    if (next === visible) return;
    visible = next;
    if (visible) void load(visible);
  }

  function renderPage() {
    const { rows, error } = pages.plugins;
    const pendingList = (rows || []).filter((plugin) => plugin.pendingUpdate);
    const banner = pendingList.length ? `<div class="plugin-update-strip">
      <div class="plugin-update-strip-left">
        <span class="plugin-dot amber"></span>
        <span><strong>${esc(pendingList[0].name)}</strong> ${esc(L(
          `源目录更新至 v${pendingList[0].pendingUpdate.version || ""}，新增域名 ${(pendingList[0].pendingUpdate.addedDomains || []).join(", ") || L("无", "none")}，需确认后同步`,
          `Source updated to v${pendingList[0].pendingUpdate.version || ""}; review before syncing`))}</span>
      </div>
      ${button("review", t("pluginsReviewUpdate"), attr("plugin", pendingList[0].id), "amber")}
    </div>` : "";
    const body = rows === null && !error ? loading() : rows?.length
      ? `<div class="plugin-grid-a">${rows.map((plugin) => pluginCard(plugin, busy, expandedIds.has(plugin.id))).join("")}</div>`
      : error ? "" : `<div class="card"><div class="empty-state">${esc(t("pluginsEmpty"))}</div></div>`;
    const countText = rows?.length
      ? `${L(`已启用 ${rows.filter((p) => p.enabled).length} / 共 ${rows.length} 个`, `${rows.filter((p) => p.enabled).length} of ${rows.length} enabled`)} · ${t("pluginsAdvisory")}`
      : t("pluginsAdvisory");
    const headActions = `<div class="plugin-controls">${button("sync-all", t("pluginsSyncAll"), busy ? "disabled" : "")}${button("import", t("pluginsImport"), "", "primary")}</div>`;
    return section(t("navPlugins"), headActions,
      `${rows?.length ? hint(countText) : ""}${error ? errorCard(error, "retry") : ""}${banner}${body}`);
  }

  function renderModal(modal) {
    const lock = modal.pending ? "disabled" : "";
    const plugin = pages.plugins.rows?.find((item) => item.id === modal.id);
    const title = modal.form === "credentials" ? t("pluginsCredentials") :
      modal.form === "remove" ? t("pluginsUninstall") :
        modal.form === "review" ? t("pluginsReviewUpdate") : modal.preview ? (modal.isUpdate ? t("pluginsReviewUpdate") : t("pluginsReview")) : t("pluginsImport");
    const body = modal.form === "credentials" && plugin ? renderCredentials(plugin, lock) :
      modal.form === "remove" ? `${hint(L(`卸载 ${plugin?.name || ""} 并删除其凭据？`, `Uninstall ${plugin?.name || ""} and delete its credentials?`))}
        <div class="plugin-controls">${button("confirm-remove", t("pluginsUninstall"), lock, "danger")}</div>` :
        renderImport(modal, lock);
    return overlayShell(`<div class="modal narrow" role="dialog" aria-modal="true" aria-label="${esc(title)}" data-plugin-form="${modal.key}">
      ${modalHeader(title)}
      <div class="modal-body plugin-modal-body">${body}${modal.pending ? loading() : ""}
        ${modal.error ? `<div class="field-hint plugin-error" role="alert">${esc(modal.error)}</div>` : ""}
      </div></div>`);
  }

  function reveal(form, id) {
    openModal({ type: "plugin", form, id, key: ++sequence, pending: false, error: "" });
  }

  async function submit(callback, { page = "plugins", modal, dismiss = false } = {}) {
    if (busy) return;
    busy = true;
    if (modal) { modal.pending = true; modal.error = ""; }
    schedule();
    try {
      await callback();
      if (dismiss && ui.modal === modal) closeModal();
      await pages[page].inFlight;
      await load(page);
    } catch (error) {
      if (modal) modal.error = error.message;
      else showError("", error);
    } finally {
      busy = false;
      if (modal) modal.pending = false;
      schedule();
    }
  }

  async function handleAction(action, target) {
    const name = action.slice("plugin-".length);
    const { plugin: id, slot, provider, region, profile, scope, kind, option } = target.dataset;
    const modal = ui.modal?.type === "plugin" ? ui.modal : null;
    const plugin = pages.plugins.rows?.find((item) => item.id === id);
    const path = id && `/api/plugins/${encodeURIComponent(id)}`;
    const pathField = () => document.getElementById("plugin-path")?.value.trim() || "";
    switch (name) {
      case "retry": return load("plugins");
      case "import": return reveal("import");
      case "creds": return reveal("credentials", id);
      case "remove": return reveal("remove", id);
      case "expand":
        if (expandedIds.has(id)) expandedIds.delete(id);
        else expandedIds.add(id);
        schedule();
        return;
      case "review": {
        const target = pages.plugins.rows?.find((item) => item.id === id);
        reveal("review", id);
        const reviewModal = ui.modal?.type === "plugin" ? ui.modal : null;
        if (!reviewModal) return;
        reviewModal.pendingUpdate = target?.pendingUpdate || null;
        reviewModal.currentVersion = target?.version || "";
        return submit(async () => {
          reviewModal.preview = await post("/api/plugins/preview", { pluginId: id });
          reviewModal.isUpdate = true;
        }, { modal: reviewModal });
      }
      case "sync": return submit(async () => {
        await post("/api/plugins/sync", { pluginId: id });
        showToast(L("已从源目录同步", "Synced from source folder"));
      });
      case "sync-all": return submit(async () => {
        const result = await post("/api/plugins/sync", {});
        const pendingCount = (result?.pendingReview || result?.results || []).filter?.((r) => r?.status === "pending_review").length || 0;
        showToast(pendingCount
          ? L(`常规插件已同步，另有 ${pendingCount} 个新增权限待复核`, `${pendingCount} plugin(s) await review; the rest synced`)
          : L("全部绑定源目录的插件已同步至最新", "All source-bound plugins are up to date"));
      });
      case "back":
        if (modal) { modal.preview = null; modal.error = ""; schedule(); }
        return;
      case "pick": return submit(async () => {
        modal.path = pathField();
        const picked = await post("/api/plugins/pick-path", { kind });
        if (picked.path && ui.modal === modal) {
          modal.path = picked.path;
          const input = document.getElementById("plugin-path");
          if (input) input.value = picked.path;
        }
      }, { modal });
      case "preview": return submit(async () => {
        modal.path = pathField();
        modal.preview = await post("/api/plugins/preview", { path: modal.path });
      }, { modal });
      case "install": {
        const confirmed = document.getElementById("plugin-consent")?.checked === true;
        const confirmedSpecial = document.getElementById("plugin-consent-special")?.checked === true;
        const specialRequired = modal.preview?.requiresSpecialConfirmation === true;
        return submit(async () => {
          if (!confirmed) throw new Error(t("pluginsConfirm"));
          if (specialRequired && !confirmedSpecial) {
            throw new Error(L("特殊风险需要单独确认后才能继续", "The special risk needs its own confirmation before continuing"));
          }
          await post("/api/plugins/install", {
            previewToken: modal.preview.previewToken,
            confirmed,
            ...(specialRequired ? { confirmedSpecial } : {}),
          });
          showToast(modal.isUpdate || modal.form === "review"
            ? L("插件已更新并同步", "Plugin updated and synced")
            : L("插件已安装，可手动启用", "Plugin installed. Enable it when ready."));
        }, { modal, dismiss: true });
      }
      case "confirm-remove": return submit(() => api(`/api/plugins/${encodeURIComponent(modal.id)}`, {
        method: "DELETE",
      }), { modal, dismiss: true });
      case "toggle": return submit(() => post(`${path}/enable`, { enabled: !plugin.enabled }));
      case "test":
      case "refresh":
      case "authorize":
      case "cancel-auth":
        return submit(() => post(`${path}/${name === "cancel-auth" ? "cancel-authorization" : name}`, { option }));
      case "save-secret":
      case "delete-secret":
      case "import-secret":
        return submit(async () => {
          const field = document.getElementById(`plugin-secret-${slot}`);
          let data = name === "delete-secret" ? { remove: true } : { value: field?.value || "" };
          if (name === "import-secret") {
            const picked = await post("/api/plugins/pick-path", { kind: "info" });
            if (!picked.path) return;
            data = { file: picked.path };
          }
          await post(`${path}/credentials/${encodeURIComponent(slot)}`, data);
          const active = document.getElementById(`plugin-secret-${slot}`);
          if (active) active.value = "";
        }, { modal });
    }
  }

  return { syncPage, quotaUpdated, renderPage, renderModal, handleAction };
}

export function preservePluginFields(root, replace) {
  const previous = root.querySelector("[data-plugin-form]");
  const draft = previous && [...previous.querySelectorAll("[data-plugin-draft]")].map((input) =>
    ({ id: input.id, value: input.value, checked: input.checked }));
  replace();
  const current = root.querySelector("[data-plugin-form]");
  if (!current || !previous || current.dataset.pluginForm !== previous.dataset.pluginForm) return;
  for (const { id, value, checked } of draft) {
    const input = document.getElementById(id);
    if (input && current.contains(input)) {
      input.value = value;
      input.checked = checked;
    }
  }
}
