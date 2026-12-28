import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCliPresetBinary } from "../../paths/binary.mjs";
import { explicitlyLoggedOut, parseQoderStatus } from "../parsers.mjs";
import { runCli } from "../run-cli.mjs";

const QODER_STATUS_TIMEOUT_MS = 15_000;

export function qoderAuthFile(engineId, profileDir = "", home = os.homedir()) {
  const dir = profileDir ? path.resolve(profileDir) : path.join(home, `.${engineId}`);
  return path.join(dir, ".auth", "user");
}

/** Fast, read-only local check: Qoder stores its active login payload in `.auth/user`. */
export function hasQoderLocalAuth(engineId, profileDir = "", home = os.homedir()) {
  try {
    const stat = fs.statSync(qoderAuthFile(engineId, profileDir, home));
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/** Qoder / Qoder CN expose their session through `<cli> --config-dir <profile> status`. */
export async function probeQoderAccount(engineId, def, overlay, profileDir = "") {
  const bin = resolveCliPresetBinary(def || { command: engineId === "qoder-cn" ? "qoderclicn" : "qodercli" });
  if (!bin) return { username: "", email: "", loginMethod: engineId, loggedIn: false, detail: "CLI not installed" };
  const hasLocal = hasQoderLocalAuth(engineId, profileDir);
  if (!hasLocal) return { username: "", email: "", loginMethod: engineId, loggedIn: false, detail: "" };
  const result = await runCli(bin, [...overlay.extraArgs, "status"], QODER_STATUS_TIMEOUT_MS);
  const combined = `${result.stdout}\n${result.stderr}`;
  const parsed = parseQoderStatus(combined);
  if (parsed.loggedIn || explicitlyLoggedOut(combined)) return parsed;
  // Local `.auth/user` exists, yet `status` timed out or exited busy without saying logged out.
  // Never downgrade a signed-in Qoder account to logged_out on a transient CLI slowness.
  if (!result.ok) {
    return { username: "", email: "", loginMethod: engineId, loggedIn: true, transientFallback: true, detail: ".auth/user" };
  }
  return parsed;
}
