import os from "node:os";
import path from "node:path";
import { hasCredential, hasOAuthTokens, readJsonQuiet } from "./shared.mjs";

/** Local evidence only. The selected auth method and its credentials are independent of the catalog. */
export function probeGeminiOrQwen(engineId) {
  const gemini = engineId === "gemini";
  const home = (gemini ? process.env.GEMINI_CLI_HOME : process.env.QWEN_CODE_HOME) || os.homedir();
  const root = path.join(home, gemini ? ".gemini" : ".qwen");
  const settings = readJsonQuiet(path.join(root, "settings.json"));
  const auth = settings?.security?.auth;
  const method = auth?.selectedType || settings?.selectedAuthType;
  const oauth = gemini ? "oauth-personal" : "qwen-oauth";
  const keys = gemini
    ? { "gemini-api-key": "GEMINI_API_KEY", "vertex-ai": "GOOGLE_API_KEY" }
    : { openai: "OPENAI_API_KEY", gemini: "GEMINI_API_KEY", anthropic: "ANTHROPIC_API_KEY" };
  const envKey = Object.hasOwn(keys, method) ? keys[method] : method ? "" : keys[gemini ? "gemini-api-key" : "openai"];
  const credentials = readJsonQuiet(path.join(root, "oauth_creds.json"));
  if ((!method || method === oauth) && hasOAuthTokens(credentials)) return { loggedIn: true, loginMethod: oauth };
  if (envKey && [process.env[envKey], settings?.env?.[envKey], auth?.apiKey].some(hasCredential)) {
    return { loggedIn: false, localConfigOnly: true, loginMethod: "API key" };
  }
  return { loggedIn: false };
}
