import fs from "node:fs";

export function readJsonQuiet(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function cleanField(value, max = 160) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) : "";
}

export function cleanId(value) {
  return Number.isSafeInteger(value) ? String(value) : cleanField(value);
}

export function hasCredential(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return Boolean(text) && !/^(?:null|undefined|false)$|^\$\{|^\{env:/i.test(text);
}

export function hasOAuthTokens(auth) {
  return [auth?.access, auth?.refresh, auth?.access_token, auth?.refresh_token, auth?.accessToken, auth?.refreshToken]
    .some(hasCredential);
}
