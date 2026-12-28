import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { readJsonBody, sendJson } from "../http-util.mjs";
import { setupPaths } from "../system-paths.mjs";

const execFileAsync = promisify(execFile);

const PICK_TIMEOUT_MS = 120_000;

const PICK_FILE_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.OpenFileDialog
$dialog.Title = 'A.stand · 选择 SKILL.md'
$dialog.Filter = 'Markdown (*.md)|*.md|All files (*.*)|*.*'
$dialog.CheckFileExists = $true
if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.FileName) }
`;

const PICK_FOLDER_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = 'A.stand · 选择包含 SKILL.md 的文件夹'
$dialog.ShowNewFolderButton = $false
if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.SelectedPath) }
`;

/** Native file / folder chooser. The whole /api/* surface is UI-token gated upstream. */
async function pickLocalPath(kind) {
  if (process.platform !== "win32") {
    return { ok: false, status: 501, error: "当前平台不支持原生路径选择，请直接粘贴本地路径" };
  }
  const script = kind === "folder" ? PICK_FOLDER_SCRIPT : PICK_FILE_SCRIPT;
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
      { timeout: PICK_TIMEOUT_MS, windowsHide: true, encoding: "utf8" }
    );
    const picked = String(stdout || "").trim();
    return { ok: true, path: picked, cancelled: !picked };
  } catch (err) {
    return { ok: false, status: 500, error: `原生路径选择失败，请直接粘贴本地路径（${err?.message || err}）` };
  }
}

/** Upstream client slots (invites/tokens/setup bundles) and the Skills/MCP/template registry. */
export async function handleClientsAndExtensions(ctx, req, res, url, segments) {
  const { clientRegistry, extensionRegistry, broadcast, buildStatePayload, mcpUrl, systemPaths } = ctx;
  const [, resource, id, action] = segments;

  if (resource === "clients") {
    // A setup bundle is an explicitly requested MCP config, so it may embed the paths; they come
    // from the same single bundle the controlled `/api/system/paths` route serves.
    const setupOpts = () => ({ httpUrl: mcpUrl(), ...setupPaths(systemPaths) });
    if (req.method === "POST" && segments.length === 2) {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const created = clientRegistry.create(body.value || {});
      const setup = clientRegistry.buildSetupBundle(created.client.id, setupOpts());
      broadcast("client_created");
      sendJson(res, 201, {
        ok: true,
        ...created,
        setup,
        state: await buildStatePayload(false, false),
      });
      return true;
    }
    if (req.method === "GET" && id && action === "icon" && segments.length === 4) {
      // Controlled read-only icon route: the request carries a client id only, and the host
      // replays the absolute path it validated when that upstream registered. No path, glob or
      // URL parameter is accepted here, and the reply is bytes + an explicit sniff-proof type.
      const icon = clientRegistry.readClientIcon(id);
      if (!icon.ok) {
        sendJson(res, icon.status, { ok: false, error: icon.error });
        return true;
      }
      res.writeHead(200, {
        "Content-Type": icon.contentType,
        "Content-Length": icon.data.length,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, no-store",
      });
      res.end(icon.data);
      return true;
    }
    if (req.method === "GET" && id && action === "setup") {
      const bundle = clientRegistry.buildSetupBundle(id, setupOpts());
      if (!bundle) { sendJson(res, 404, { ok: false, error: "Client not found" }); return true; }
      sendJson(res, 200, {
        ok: true,
        client: clientRegistry.getPublic(id),
        ...bundle,
        setup: bundle,
      });
      return true;
    }
    if (req.method === "PATCH" && id) {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const patch = body.value || {};
      if (patch.leadTier !== undefined && patch.leadTier !== "strong" && patch.leadTier !== "normal") {
        sendJson(res, 400, { ok: false, error: "leadTier must be \"strong\" or \"normal\"." });
        return true;
      }
      let updated;
      try { updated = clientRegistry.update(id, patch); } catch (err) {
        sendJson(res, Number(err?.status) || 400, { ok: false, error: err?.message || "Invalid client update" });
        return true;
      }
      if (!updated) { sendJson(res, 404, { ok: false, error: "Client not found" }); return true; }
      const setup = updated.token ? clientRegistry.buildSetupBundle(id, setupOpts()) : undefined;
      broadcast("client_updated");
      sendJson(res, 200, {
        ok: true,
        ...updated,
        ...(setup ? { setup } : {}),
        state: await buildStatePayload(false, false),
      });
      return true;
    }
    if (req.method === "DELETE" && id) {
      const removed = clientRegistry.delete(id);
      if (!removed) { sendJson(res, 404, { ok: false, error: "Client not found" }); return true; }
      broadcast("client_deleted");
      sendJson(res, 200, { ok: true, state: await buildStatePayload(false, false) });
      return true;
    }
    return false;
  }

  if (resource === "extensions") {
    if (!extensionRegistry) {
      sendJson(res, 503, { ok: false, error: "Extension registry is not available" });
      return true;
    }

    // Registry validation errors carry a friendly message + HTTP status (400/404).
    // Without this mapping they would escape to the outer handler as a bare 500.
    const runRegistry = (fn) => {
      try {
        return { ok: true, value: fn() };
      } catch (err) {
        const status = Number(err?.status) || 500;
        sendJson(res, status, { ok: false, error: err?.message || String(err) });
        return { ok: false };
      }
    };

    if (req.method === "GET" && segments.length === 2) {
      sendJson(res, 200, { ok: true, ...extensionRegistry.getPublicState() });
      return true;
    }

    if (req.method === "POST" && segments.length === 2) {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const result = runRegistry(() => extensionRegistry.upsert(body.value || {}));
      if (!result.ok) return true;
      broadcast("extensions_changed");
      sendJson(res, 200, { ok: true, item: result.value, state: await buildStatePayload(false, false) });
      return true;
    }

    if (req.method === "POST" && id === "import-skill") {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const input = body.value || {};
      const result = runRegistry(() =>
        extensionRegistry.importSkill(input.path, {
          roles: input.roles,
          mountMode: input.mountMode,
        })
      );
      if (!result.ok) return true;
      broadcast("extensions_changed");
      sendJson(res, 200, { ok: true, item: result.value, state: await buildStatePayload(false, false) });
      return true;
    }

    if (req.method === "POST" && id === "scan-local") {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const result = runRegistry(() => extensionRegistry.scanLocal(body.value?.path));
      if (!result.ok) return true;
      sendJson(res, 200, { ok: true, ...result.value });
      return true;
    }

    if (req.method === "POST" && id === "import-batch") {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const input = body.value || {};
      const paths = Array.isArray(input.paths) ? input.paths : [];
      const result = runRegistry(() =>
        extensionRegistry.importSkillsBatch(paths, { roles: input.roles, mountMode: input.mountMode })
      );
      if (!result.ok) return true;
      broadcast("extensions_changed");
      sendJson(res, 200, {
        ok: true,
        items: result.value.items,
        created: result.value.created,
        updated: result.value.updated,
        state: await buildStatePayload(false, false),
      });
      return true;
    }

    if (req.method === "POST" && id === "pick-path") {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const picked = await pickLocalPath(body.value?.kind === "folder" ? "folder" : "file");
      if (!picked.ok) { sendJson(res, picked.status, { ok: false, error: picked.error }); return true; }
      sendJson(res, 200, { ok: true, path: picked.path, cancelled: picked.cancelled });
      return true;
    }

    if (req.method === "PATCH" && id) {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const result = runRegistry(() => extensionRegistry.update(id, body.value || {}));
      if (!result.ok) return true;
      broadcast("extensions_changed");
      sendJson(res, 200, { ok: true, item: result.value, state: await buildStatePayload(false, false) });
      return true;
    }

    if (req.method === "DELETE" && id) {
      const removed = extensionRegistry.delete(id);
      if (!removed) { sendJson(res, 404, { ok: false, error: "Extension not found" }); return true; }
      broadcast("extensions_changed");
      sendJson(res, 200, { ok: true, state: await buildStatePayload(false, false) });
      return true;
    }
    return false;
  }

  return false;
}
