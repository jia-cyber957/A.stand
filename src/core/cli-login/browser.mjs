import { getCliManifest } from "../cli-catalog/manifest.mjs";
import { execFile } from "node:child_process";
import { findExtensibleCliDef } from "../cli-registry.mjs";
import { CLI_ENGINES_META } from "../constants.mjs";

// Login termination is the same verifiable descendant sweep the engine adapters use. It used to
// be a bare Windows tree-kill of the wrapper PID here, which gave no proof that a login helper's
// children were actually gone.
export { killProcessTree } from "../process-tree.mjs";

const isWin = process.platform === "win32";
const HTTPS_URL_RE = /^https:\/\/[^\s"'<>]+$/i;
const LOOPBACK_HTTP_URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}(?:[/?#][^\s"'<>\\]*)?$/i;

export function stripAnsi(text) {
  return String(text || "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

export function isLoopbackHttpUrl(url) {
  return LOOPBACK_HTTP_URL_RE.test(url) && URL.canParse(url);
}

/**
 * Safely open an https:// or loopback http:// URL in the user's default system browser without
 * shell interpolation. Plaintext http:// is only accepted for 127.0.0.1 / localhost.
 */
export function openExternalUrl(rawUrl, execImpl = execFile) {
  const url = String(rawUrl || "").trim();
  if (!HTTPS_URL_RE.test(url) && !isLoopbackHttpUrl(url)) {
    return { ok: false, error: "Only valid https:// URLs or loopback http:// URLs can be opened" };
  }
  try {
    if (isWin) {
      execImpl(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:ASTAND_OPEN_URL"],
        { windowsHide: true, env: { ...process.env, ASTAND_OPEN_URL: url } },
        () => {}
      );
    } else if (process.platform === "darwin") {
      execImpl("open", [url], () => {});
    } else {
      execImpl("xdg-open", [url], () => {});
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export function resolveLoginDef(engineId, customEngines) {
  const extensible = findExtensibleCliDef(engineId, customEngines);
  if (extensible) return extensible;
  const meta = CLI_ENGINES_META[engineId];
  if (!meta) return null;
  const command = getCliManifest(engineId).command;
  return { ...meta, protocol: "headless", command };
}

/**
 * Qoder's native `login` opens the browser itself (even with NO_BROWSER=1), so the wrapper must
 * never open the same auth URL a second time. Other CLIs still auto-open once.
 */
export function resolveLoginAutoOpen(engineId, requested = true) {
  return requested !== false && (getCliManifest(engineId)?.login.autoOpenBrowser ?? true);
}
