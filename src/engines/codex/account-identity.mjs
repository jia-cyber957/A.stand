import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hasCredential } from "../../core/cli-profiles/probes/shared.mjs";

const MAX_AUTH_BYTES = 512 * 1024;
const hash = (value) => createHash("sha256").update(value).digest("hex");

function claims(token) {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url"));
  } catch {
    return null;
  }
}

function readAuth(home) {
  let fd;
  try {
    const file = path.join(home, "auth.json");
    if (!fs.lstatSync(file).isFile()) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_AUTH_BYTES) return null;
    const buffer = Buffer.alloc(stat.size);
    return JSON.parse(buffer.toString("utf8", 0, fs.readSync(fd, buffer)));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function codexAccountIdentity(home, env = process.env) {
  const auth = readAuth(home);
  const apiKey = [env.OPENAI_API_KEY, auth?.OPENAI_API_KEY].find(hasCredential)?.trim();
  const verified = Boolean(apiKey || (auth && typeof auth === "object" && !Array.isArray(auth)));
  if (apiKey) return { verified, identity: hash("key:" + apiKey),billing:hash("api-charge:"+apiKey) };

  const payload = claims(auth?.tokens?.id_token) || claims(auth?.tokens?.access_token);
  const accountId = auth?.tokens?.account_id || auth?.account_id || auth?.oauth_provenance?.account_id ||
    payload?.["https://api.openai.com/auth"]?.chatgpt_account_id;
  const identityFields = [accountId, auth?.email || payload?.email, auth?.sub || payload?.sub]
    .map((field) => typeof field === "string" ? field.trim() : "");
  const [account,,subject]=identityFields;
  // A shared workspace id or an email alone does not identify a seat.
  return { verified,...(account&&subject&&{billing:hash(JSON.stringify([account,subject]))}), identity: identityFields.some(Boolean) ? hash(JSON.stringify(identityFields)) : "" };
}
