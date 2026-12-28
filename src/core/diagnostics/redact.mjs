/**
 * Secret redaction shared by the diagnostic bundle and the archive failure reports.
 * Kept in its own module so the archiver can sanitise process output without
 * importing the whole diagnostics pipeline (and without an import cycle).
 */

const SECRET_KEY = "(?:x-)?api[_-]?key|client[_-]?token|access[_-]?token|refresh[_-]?token|auth[_-]?token|x-astand-(?:ui-)?token|authorization|secret|password|token";
const SECRET_FIELD_RE = new RegExp("^(?:" + SECRET_KEY + ")$", "i");
const SECRET_KEY_RE = new RegExp(
  "\\b((?:" + SECRET_KEY + ")[\"']?[ \\t]*[:=][ \\t]*)"
    + "(\"(?:[^\"\\\\]|\\\\.)*\"|'[^']*'|\\[REDACTED\\]|(?:Bearer|Basic)[ \\t]+[^\\s,;}&\\]]+|[^\\s,;}&\\]]+)", "gi"
);
const SECRET_FLAG_RE = new RegExp("^--(?:" + SECRET_KEY + ")$", "i");

export function redactText(text) {
  return String(text ?? "")
    .replace(SECRET_KEY_RE, '$1"[REDACTED]"')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/g, "[REDACTED]")
    .replace(/\bast_[A-Za-z0-9_-]{6,}/g, "[REDACTED]")
    .replace(/\b(https?:\/\/)[^/?#\s"'<>]+@/gi, "$1[REDACTED]@");
}

export function normalizeSecrets(secrets) {
  return [...new Set(secrets.filter((secret) => typeof secret === "string" && secret.length > 0))]
    .sort((a, b) => b.length - a.length);
}

export function collectDiagnosticSecrets(store, extraSecrets = []) {
  return normalizeSecrets([
    ...Object.values(store?.secrets?.apiKeys ?? {}),
    ...Object.values(store?.secrets?.clientTokens ?? {}),
    ...extraSecrets,
  ]);
}

export function scrub(text, secrets) {
  // Replace literals before pattern matching so configured credentials are still intact.
  let out = String(text ?? "");
  for (const secret of secrets) out = out.split(secret).join("[REDACTED]");
  return redactText(out);
}

export function stripSecrets(value, secrets) {
  if (typeof value === "string") return scrub(value, secrets);
  if (Array.isArray(value)) {
    return value.map((item, i) => typeof value[i - 1] === "string" && SECRET_FLAG_RE.test(value[i - 1])
      ? "[REDACTED]" : stripSecrets(item, secrets));
  }
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !SECRET_FIELD_RE.test(key))
    .map(([key, child]) => [scrub(key, secrets), stripSecrets(child, secrets)]));
}
