/**
 * Single redaction exit for raw CLI diagnostics that may surface in cooldown records,
 * `/api/state`, SSE or MCP replies (Pool A #38 base). Output is one line, length-capped and
 * stripped of bearer/basic credentials, cookies, key=value secrets, URL userinfo, secret query
 * parameters, JWTs and long opaque tokens. Never persist or project an unredacted CLI error.
 */
export const DIAGNOSTIC_MAX = 240;

/**
 * Readable lowercase model slugs (for example `person-deepseek-v4-1-flash-261017`) are
 * product identifiers that must survive diagnostic redaction; opaque tokens, UUIDs,
 * hex hashes and mixed-case secrets must still be redacted.
 */
function isReadableModelSlug(token) {
  const text = String(token || "");
  if (text.length < 32) return false;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(text)) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(text)) return false;
  const segments = text.split("-");
  if (segments.length < 3) return false;
  let letters = 0, digits = 0;
  for (const segment of segments) {
    if (segment.length > 20) return false;
    if (segment.length >= 8 && /^[0-9a-f]+$/.test(segment) && /[a-f]/.test(segment)) return false;
    const hasLetters = /[a-z]/.test(segment), hasDigits = /\d/.test(segment);
    // Mixed alphanumeric segments are readable only as short version tags (v4, gpt4o, 4o).
    if (hasLetters && hasDigits &&
        !/^[a-z]{1,6}\d{1,3}[a-z]?$/.test(segment) && !/^\d{1,3}[a-z]{1,4}$/.test(segment)) return false;
    if (hasLetters && !hasDigits && new Set(segment).size < 2) return false;
    letters += (segment.match(/[a-z]/g) || []).length;
    digits += (segment.match(/\d/g) || []).length;
  }
  if (letters < 8 || digits > letters * 2) return false;
  return new Set(text.replace(/-/g, "")).size >= 6;
}

export function redactDiagnostic(value, max = DIAGNOSTIC_MAX) {
  let text = String(value ?? "");
  text = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
  text = text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ");
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]");
  text = text.replace(
    /\b(set-cookie|cookie|authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|password|passwd|session(?:[-_]?id)?)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    "$1$2[redacted]",
  );
  text = text.replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@");
  text = text.replace(
    /([?&](?:token|key|api_key|apikey|access_token|refresh_token|sig|signature|auth|session|code|ticket)=)[^&\s#]+/gi,
    "$1[redacted]",
  );
  text = text.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+)?/g, "[redacted]");
  text = text.replace(/\b(?:sk|pk|api|token|secret|key)[-_][A-Za-z0-9_-]{8,}\b/gi, "[redacted]");
  text = text.replace(/\b[A-Za-z0-9_-]{32,}\b/g, (token) => (isReadableModelSlug(token) ? token : "[redacted]"));
  text = text.replace(/\s+/g, " ").trim();
  const limit = Math.max(16, Number(max) || DIAGNOSTIC_MAX);
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}
