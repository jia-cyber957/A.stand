import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { collectPluginQuotas } from "../../core/quotas/plugin-bridge.mjs";
import { officialQuotaTargets } from "../../core/quotas/registry.mjs";
import { stableQuotaDisplay } from "../../core/quotas/projection.mjs";
import { windowsFolderDialog } from "./windows-folder-dialog.mjs";
import { readJsonBody, sendJson } from "../http-util.mjs";

const execFileAsync = promisify(execFile);
const FILE_FILTERS = { zip: "ZIP (*.zip)|*.zip", info: "Credentials (*.info)|*.info" };

async function pickPluginPath(kind) {
  if (kind !== "folder" && !Object.hasOwn(FILE_FILTERS, kind)) {
    return { status: 400, error: "Choose a plugin folder, ZIP, or .info file" };
  }
  if (process.platform !== "win32") {
    return { status: 501, error: "Native path picker unavailable. Enter a local path or paste the credential." };
  }
  const dialog = kind === "folder" ? windowsFolderDialog : `
    Add-Type -AssemblyName System.Windows.Forms
    $dialog = [System.Windows.Forms.OpenFileDialog]::new()
    try {
      $dialog.Title = 'A.stand - Select a plugin file'
      $dialog.Filter = '${FILE_FILTERS[kind]}'
      $dialog.CheckFileExists = $true
      if ($dialog.ShowDialog() -eq 'OK') { [Console]::Out.Write($dialog.FileName) }
    } finally { $dialog.Dispose() }
  `;
  try {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", `
      $ErrorActionPreference = 'Stop'
      $ProgressPreference = 'SilentlyContinue'
      [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
      ${dialog}
    `], { timeout: 120_000, windowsHide: true, maxBuffer: 8192, encoding: "utf8" });
    return { status: 200, path: stdout.trim() };
  } catch (error) {
    const reason = error.killed ? "The native picker timed out." : "Could not open the native picker.";
    return { status: error.killed ? 504 : 500, error: reason + " Enter a local path or paste the credential." };
  }
}

function publicQuotaRow(registry, identity) {
  return registry.get(identity);
}

async function handleQuotas(ctx, req, res, segments) {
  const { store, quotas, plugins } = ctx;
  const [, , action] = segments;
  if (req.method === "GET" && !action) {
    const scheduler = ctx.orchestrator.quotaScheduler;
    const snapshot = await stableQuotaDisplay(ctx, { toleratePluginFailure: true });
    if (!snapshot) {
      sendJson(res, 503, { ok: false, error: "Quota snapshot superseded" });
      return true;
    }
    const { quotaVersion, targets, official, pluginRows, items } = snapshot;
    sendJson(res, 200, { ok: true, quotaVersion, official, plugins: collectPluginQuotas(pluginRows), items });
    void scheduler?.refreshMissing?.(targets, official);
    void scheduler?.ensureSafetyRefresh?.();
    return true;
  }
  if (req.method !== "POST" || action !== "refresh" || segments.length !== 3) return false;
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { ok: false, error: body.error });
    return true;
  }
  const { provider, profileId = "default", region, accountScope } = body.value || {};
  if (provider && !region) {
    sendJson(res, 400, { ok: false, error: "Quota region is required" });
    return true;
  }
  const targets = await officialQuotaTargets(store, quotas.context?.env);
  const selected = provider ? targets.filter((row) =>
    row.provider === provider && row.profileId === profileId && row.region === region &&
      (!accountScope || row.accountScope === accountScope)) : targets;
  if (!selected.length) {
    sendJson(res, 404, { ok: false, error: "Quota provider or account not found" });
    return true;
  }
  for (const target of selected) void quotas.refresh(target, { force: Boolean(provider) || body.value?.force === true, explicit: true });
  sendJson(res, 202, { ok: true, official: selected.map((target) => publicQuotaRow(quotas, target)) });
  return true;
}

const USER_ERRORS = /^(?:Plugin |Invalid plugin |Duplicate |Unsupported |Unsafe |Missing or oversized |Links are not allowed |Choose |Enable this plugin |Confirm the plugin )/;

async function handlePlugins(plugins, scheduler, req, res, segments) {
  const [, , id, action, slot] = segments;
  if (segments.length > 5) return false;
  if (req.method === "GET" && !id) {
    sendJson(res, 200, { ok: true, plugins: await plugins.list({ management: true }) });
    return true;
  }
  if (req.method === "DELETE" && id && !action) {
    await plugins.uninstall(id);
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (req.method !== "POST") return false;
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { ok: false, error: body.error });
    return true;
  }
  const data = body.value || {};
  if (id === "pick-path" && !action) {
    const { status, path, error } = await pickPluginPath(data.kind);
    sendJson(res, status, { ok: status === 200, path, error });
  } else if (id === "preview" && !action) {
    const input = data.pluginId ? { pluginId: data.pluginId } : data.path;
    sendJson(res, 200, { ok: true, ...await plugins.preview(input) });
  } else if (id === "install" && !action) {
    sendJson(res, 201, { ok: true, plugin: await plugins.install(data.previewToken, data.confirmed, data.confirmedSpecial) });
  } else if (id === "sync" && !action) {
    const results = await plugins.sync(data.pluginId);
    sendJson(res, 200, { ok: true, results });
  } else if (action === "enable" && !slot) {
    await plugins.setEnabled(id, data.enabled);
    if (data.enabled) void scheduler?.onPluginEnabled?.(id);
    sendJson(res, 200, { ok: true });
  } else if (action === "credentials" && slot) {
    await plugins.configure(id, slot, data);
    sendJson(res, 200, { ok: true });
  } else if (["test", "refresh", "authorize"].includes(action) && !slot) {
    const accepted = await plugins.start(id, action === "authorize" ? action : "quota", data.option);
    sendJson(res, 202, { ok: true, accepted });
  } else if (action === "cancel-authorization" && !slot) {
    await plugins.cancelAuthorization(id);
    sendJson(res, 200, { ok: true });
  } else {
    return false;
  }
  return true;
}

export async function handleQuotasAndPlugins(ctx, req, res, _url, segments) {
  const [, resource] = segments;
  if (!["quotas", "plugins"].includes(resource) || !ctx.plugins || !ctx.quotas) return false;
  try {
    return resource === "quotas" ? await handleQuotas(ctx, req, res, segments) :
      await handlePlugins(ctx.plugins, ctx.orchestrator?.quotaScheduler, req, res, segments);
  } catch (error) {
    const tooMany = error.message.startsWith("Plugin workers are busy");
    const invalid = error instanceof SyntaxError || error.code === "ENOENT" || USER_ERRORS.test(error.message);
    const message = error instanceof SyntaxError ? "Invalid plugin JSON" :
      error.code === "ENOENT" ? "Plugin file or folder was not found" :
        invalid ? error.message : "Plugin or quota storage operation failed";
    sendJson(res, tooMany ? 429 : invalid ? 400 : 500, { ok: false, error: message });
    return true;
  }
}
