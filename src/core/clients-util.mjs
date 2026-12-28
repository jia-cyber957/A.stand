import crypto from "node:crypto";

export { atomicWriteJson, safeReadJson } from "./store/fs-utils.mjs";

// Constant-time string comparison via fixed-length digests (length-independent).
export function timingSafeEqualString(a, b) {
  const ha = crypto.createHash("sha256").update(String(a ?? "")).digest();
  const hb = crypto.createHash("sha256").update(String(b ?? "")).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function cleanText(value, max) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}
