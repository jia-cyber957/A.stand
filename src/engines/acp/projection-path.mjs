import fs from "node:fs";
import path from "node:path";

export function isNonNegInt(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function round1(n) {
  return Math.round(n * 10) / 10;
}

function cwdKey(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const resolved = path.resolve(raw);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  } catch {
    return raw;
  }
}

function tryRealpath(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(raw) : fs.realpathSync(raw);
  } catch {
    try {
      return fs.realpathSync(raw);
    } catch {
      return "";
    }
  }
}

function isDrivePath(value) {
  return /^[A-Za-z]:[\\/]/.test(String(value || "")) || /^[A-Za-z]:$/.test(String(value || ""));
}

function isUncPath(value) {
  return /^[\\/]{2}[^\\/]/.test(String(value || ""));
}

/**
 * A path's comparable tail: drive letter and UNC server are stripped, so
 * `Z:\share\repo\src` and `\\host\share\repo\src` both become `share/repo/src`.
 * Only used for the drive-vs-UNC SMB case; never relaxes same-namespace mismatches.
 */
function pathTailSegments(value) {
  const norm = String(value || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!norm) return [];
  let parts = norm.split("/").filter(Boolean);
  if (isUncPath(norm) && parts.length > 0) parts = parts.slice(1);
  else if (/^[A-Za-z]:$/.test(parts[0] || "")) parts = parts.slice(1);
  return parts.map((part) => (process.platform === "win32" ? part.toLowerCase() : part));
}

/**
 * Compare two cwds, tolerating Windows SMB mapped-drive aliases (Z:\share\repo vs
 * \\host\share\repo). The tail fallback only applies when one side is a drive path and the
 * other is UNC, and only when the projection record was read from `<sessionId>.json`.
 */
export function acpCwdEquivalent(a, b, options = {}) {
  const left = String(a || "").trim();
  const right = String(b || "").trim();
  if (!left || !right) return true;
  if (cwdKey(left) === cwdKey(right)) return true;

  const alias = (isDrivePath(left) && isUncPath(right)) || (isUncPath(left) && isDrivePath(right));
  if (alias && options.sessionId && options.sessionIdMatched !== false) {
    // Cheap tail match first: a valid mapped drive must not pay an SMB realpath round-trip.
    const leftTail = pathTailSegments(left);
    const rightTail = pathTailSegments(right);
    if (leftTail.length > 0 && rightTail.length > 0) {
      const common = Math.min(leftTail.length, rightTail.length);
      let same = true;
      for (let i = 0; i < common; i++) {
        if (leftTail[leftTail.length - 1 - i] !== rightTail[rightTail.length - 1 - i]) {
          same = false;
          break;
        }
      }
      if (same) return true;
    }
  }

  // Canonicalize as a best-effort fallback (handles localized share names where Z:\公共 maps to
  // \\host\Important). Only reached for aliases whose tails differ, or same-namespace paths.
  const leftReal = tryRealpath(left);
  const rightReal = tryRealpath(right);
  return Boolean(leftReal && rightReal && cwdKey(leftReal) === cwdKey(rightReal));
}
