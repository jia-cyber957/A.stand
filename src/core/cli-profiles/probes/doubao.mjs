import os from "node:os";
import path from "node:path";
import { resolveCliPresetBinary } from "../../paths/binary.mjs";
import { listDoubaoAccounts } from "../../quotas/providers/doubao.mjs";
import { parseDoubaoAuthStatus } from "../parsers.mjs";
import { runCli } from "../run-cli.mjs";
import { cleanId, readJsonQuiet } from "./shared.mjs";

function doubaoLoginRoot() {
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(local, "doubao_cli", "doubao-cli-pc-login");
  }
  return path.join(os.homedir(), ".doubao", "doubao-cli-pc-login");
}

function offlineUserId(root) {
  const account = readJsonQuiet(path.join(root, "account"));
  return cleanId(account?.user_id ?? account?.userId ?? account?.uid);
}

function activeProfile(vault) {
  return (vault && readJsonQuiet(path.join(vault, "active.json"))?.activeProfileId) || "default";
}

export async function probeDoubaoAccount(def, profileDir = "", dataDir = "") {
  const base = { loginMethod: "doubao", loggedIn: false };
  const bin = resolveCliPresetBinary(def || { command: "doubao" });
  const vault = dataDir ? path.join(dataDir, "cli-profiles", "doubao") : profileDir ? path.dirname(profileDir) : "";
  const target = profileDir ? path.basename(profileDir) : "default";
  if (activeProfile(vault) !== target) {
    // Offline profiles read their own vault tree with the SAME identity rules as the quota
    // provider: enumerate the uid directories (the `account` file may be missing or stale)
    // and only a tree holding a sign-in cookie counts as logged in. A vault without the
    // directory, or storage without any cookie, degrades to logged-out instead of borrowing
    // the live account or claiming a session from unrelated storage keys.
    const root = path.join(vault, target, "doubao-cli-pc-login");
    const accounts = await listDoubaoAccounts({ root }).catch(() => []);
    const chosen = accounts.find(account => account.active) || (accounts.length === 1 ? accounts[0] : null);
    return { ...base, userId: chosen?.uid || offlineUserId(root), loggedIn: Boolean(chosen?.cookie || chosen?.hasSession) };
  }
  const root = doubaoLoginRoot();
  const userId = offlineUserId(root);
  if (!bin) return { ...base, userId, detail: "CLI not installed" };
  const result = await runCli(bin, ["auth", "status"]);
  if (activeProfile(vault) !== target || offlineUserId(root) !== userId) return base;
  if (!result.ok) {
    const accounts = await listDoubaoAccounts({ root }).catch(() => []);
    const chosen = accounts.find((account) => account.active) || (accounts.length === 1 ? accounts[0] : null);
    if (chosen?.cookie || chosen?.hasSession) {
      return { ...base, userId: chosen.uid || userId, loggedIn: true, transientFallback: true };
    }
    return { ...base, userId };
  }
  const parsed = parseDoubaoAuthStatus(result.stdout + "\n" + result.stderr);
  if (parsed.userId && userId && parsed.userId !== userId) return base;
  return { ...parsed, userId: parsed.userId || userId };
}
