import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasCredential, hasOAuthTokens, readJsonQuiet } from "./shared.mjs";

function rootsFor(profileDir) {
  if (profileDir) return [profileDir, path.join(profileDir, "opencode")];
  const home = os.homedir();
  return [...new Set([
    path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode"),
    path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "opencode"),
    ...(process.env.APPDATA ? [path.join(process.env.APPDATA, "opencode")] : []),
    ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, "ai.opencode.desktop")] : []),
  ])];
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile() && fs.statSync(file).size > 0;
  } catch {
    return false;
  }
}

/**
 * OpenCode account probe.
 *
 * OpenCode ships a free model tier (OpenCode Zen, e.g. `opencode/deepseek-v4.1-flash-free`)
 * that runs without any account, so a bare install is already usable. The probe never
 * fabricates a login session or an account identity: it reports the honest account facts
 * (`loggedIn` / `localConfigOnly`) and, when neither an OAuth session nor an API key
 * exists, the explicit `noAuthRequired` verdict that the status mapping turns into the
 * ready state (无需登录 · 免费可用). With real credentials the original verdict stands:
 * an OAuth session stays `loggedIn`, an API key stays `localConfigOnly`.
 */
/**
 * The configured default model decides whether "no credentials" is genuinely usable.
 * Only a proven free tier counts: no model configured (the shipped default still offers
 * the free models) or an explicit `opencode/…-free` model. A configured private/other
 * provider model needs its own auth, and an unknown model is never inferred to be free.
 *
 * The config is JSONC, so the effective TOP-LEVEL `model` is read with a real parse —
 * never a textual first-match scan, which lets a commented-out free model, a `"model"`
 * inside a string value, or a nested `agent.*.model` outrank the actual configuration.
 * There is no JSONC parser in the repo to reuse, so comments and trailing commas are
 * stripped with a small string-aware scanner (comment markers and commas inside strings
 * are data, escapes are honoured) and the result goes through `JSON.parse`. Nested
 * agent models do not decide the account-level verdict: only the top-level default does.
 */
function stripJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
      out += " ";
      continue;
    }
    out += ch;
  }
  // Drop trailing commas (outside strings): a comma whose next non-space token closes
  // an object/array. JSONC allows them; JSON.parse does not.
  let cleaned = "";
  inString = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (ch === "\\") cleaned += out[++i] ?? "";
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; cleaned += ch; continue; }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j += 1;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

function parseJsoncObject(text) {
  const cleaned = stripJsonc(String(text).replace(/^\uFEFF/, ""));
  if (!cleaned.trim()) return { empty: true, value: null };
  try {
    const value = JSON.parse(cleaned);
    return value && typeof value === "object" && !Array.isArray(value)
      ? { empty: false, value }
      : { empty: false, value: null };
  } catch {
    return { empty: false, value: null };
  }
}

/**
 * Verdict for the no-credentials path: "free" only on proven evidence.
 *   · no config file anywhere            → "free" (bare-install default, unchanged)
 *   · a parseable config with an explicit top-level free model, or with no top-level
 *     model at all (the shipped default then applies) → "free"
 *   · an explicit top-level model that needs auth      → "auth"
 *   · config exists but is unreadable/unparseable, or its top-level model is present
 *     yet not a usable string                          → "unknown" (fail closed)
 */
function modelVerdict(roots) {
  let sawFile = false;
  let sawUsableConfig = false;
  let sawUnparseable = false;
  for (const root of roots) {
    for (const name of ["opencode.jsonc", "opencode.json", "config.json"]) {
      const file = path.join(root, name);
      let text;
      try {
        if (!fs.statSync(file).isFile()) continue;
      } catch { continue; }
      sawFile = true;
      try { text = fs.readFileSync(file, "utf8"); } catch { sawUnparseable = true; continue; }
      const { empty, value } = parseJsoncObject(text);
      if (empty) { sawUsableConfig = true; continue; }
      if (!value) { sawUnparseable = true; continue; }
      sawUsableConfig = true;
      if (!Object.prototype.hasOwnProperty.call(value, "model")) continue;
      // An ignored broken config at higher precedence than the winning file means the
      // effective configuration is not proven: fail closed instead of trusting the rest.
      if (sawUnparseable) return "unknown";
      const model = typeof value.model === "string" ? value.model.trim() : "";
      if (!model) return "unknown";
      return modelNeedsAuth(model) ? "auth" : "free";
    }
  }
  if (!sawFile) return "free";
  if (sawUnparseable) return "unknown";
  return sawUsableConfig ? "free" : "unknown";
}

function modelNeedsAuth(model) {
  if (!model) return false;
  const slash = model.indexOf("/");
  const provider = (slash >= 0 ? model.slice(0, slash) : "").trim().toLowerCase();
  const id = (slash >= 0 ? model.slice(slash + 1) : model).trim().toLowerCase();
  if (provider === "opencode") return !/-free$/i.test(id);
  return true;
}

export function probeOpencodeConfig(profileDir = "", freeSelected = false) {
  let hasApiKey = false;
  let hasConfigFile = false;
  const roots = rootsFor(profileDir);
  for (const root of roots) {
    for (const name of ["auth.json", "credentials.json"]) {
      const entries = Object.values(readJsonQuiet(path.join(root, name)) || {});
      if (entries.some((entry) => entry?.type === "oauth" && hasOAuthTokens(entry))) {
        return { loginMethod: "opencode", loggedIn: true, localConfigOnly: false, noAuthRequired: false };
      }
      hasApiKey ||= entries.some((entry) => entry?.type === "api" && hasCredential(entry.key));
    }
    hasConfigFile ||= ["opencode.json", "opencode.jsonc", "config.json"].some((name) => isFile(path.join(root, name)));
  }
  const localConfigOnly = hasApiKey || hasConfigFile;
  return {
    loginMethod: localConfigOnly ? "local config" : "opencode",
    loggedIn: false,
    localConfigOnly,
    // A bare install (or an explicit free model) runs without any account; a configured
    // private model without credentials must still ask for sign-in instead of fake-ready.
    // An existing-but-unreadable config is "unknown" and also fails closed.
    noAuthRequired: freeSelected || (!hasApiKey && modelVerdict(roots) === "free"),
  };
}
