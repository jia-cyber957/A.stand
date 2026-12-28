/**
 * A.stand v2 — "实时任务" pure text helpers.
 *
 * No DOM and no host dependencies on purpose: every function here is imported by
 * both the browser rail/pane renderers and the Node regression tests.
 */

/** Normalises CRLF so length/hash based comparisons stay stable across platforms. */
export function normText(value) {
  return String(value ?? "").replace(/\r\n/g, "\n");
}

/** Last path segment of a project directory, tolerant of both separators. */
export function basenameOf(p) {
  const clean = String(p || "").replace(/[\\/]+$/, "");
  if (!clean) return "";
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

export function formatErrorSnippet(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  // Extract human-readable message from nested JSON protocol errors when present.
  const nested = /"message"\s*:\s*"([^"]{4,260})"/.exec(text);
  if (nested?.[1]) {
    const clean = nested[1].replace(/\\"/g, '"').replace(/\\n/g, " ");
    if (text.length > 260) return `${clean} (${text.slice(0, 90)}…)`;
  }
  return text.length > 900 ? `${text.slice(0, 899)}…` : text;
}

export function splitAstandFooter(text) {
  const clean = normText(text).trim();
  if (!clean) return { body: "", footer: "" };
  const match = /\n*\s*(\[A\.stand\s+·[^\n]+\])\s*$/.exec(clean);
  if (!match) return { body: clean, footer: "" };
  return {
    body: clean.slice(0, match.index).trim(),
    footer: match[1].slice(1, -1).trim(),
  };
}

/**
 * Normalises a project directory so the same folder always lands in one group:
 * unified separators, no trailing separator, uppercase Windows drive letter and
 * preserved UNC prefixes. Path case beyond the drive letter is intentionally left
 * alone so two genuinely different folders are never merged.
 */
export function normalizeCwd(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  let p = text.replace(/\//g, "\\");
  const unc = p.startsWith("\\\\");
  p = p.replace(/\\{2,}/g, "\\");
  if (unc) p = `\\${p}`;
  const driveRoot = /^([a-zA-Z]):\\$/.exec(p);
  if (driveRoot) return `${driveRoot[1].toUpperCase()}:\\`;
  p = p.replace(/\\+$/, "");
  if (/^[a-zA-Z]:/.test(p)) p = p[0].toUpperCase() + p.slice(1);
  return p;
}

/** FNV-1a 32-bit hash — dependency free and good enough to spot content drift. */
export function hashText(text) {
  const s = String(text || "");
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * Content signature = total length + hash of the full text.
 *
 * A fixed-size rolling tail window (e.g. the last 4000 chars of a stream) keeps the
 * same `.length` forever, so comparing lengths alone makes the preview look frozen.
 * Hashing the content keeps the signature moving whenever the text actually changes,
 * no matter where inside the payload the change happened.
 */
export function contentSignature(text) {
  const s = String(text || "");
  if (!s) return "0:0";
  return `${s.length}:${hashText(s)}`;
}
