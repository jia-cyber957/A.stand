import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Keep the stat of the exact file we publish. A post-rename stat could identify another writer's file.
export function publishAtomicFile(filePath, writeTemp, { identify = false } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  let created = false;
  try {
    writeTemp(tmp);
    created = true;
    const stat = identify ? fs.statSync(tmp) : undefined;
    fs.renameSync(tmp, filePath);
    return stat;
  } catch (error) {
    // Exclusive creation may have collided. Never remove the other writer's file.
    if (created || error.code !== "EEXIST") {
      try { fs.unlinkSync(tmp); } catch {}
    }
    throw error;
  }
}

export function atomicWriteText(filePath, text, { mode, identify } = {}) {
  return publishAtomicFile(filePath, (tmp) => {
    fs.writeFileSync(tmp, text, { encoding: "utf8", flag: "wx", ...(mode ? { mode } : {}) });
  }, { identify });
}

export function atomicWriteJson(filePath, data, mode) {
  return atomicWriteText(filePath, JSON.stringify(data, null, 2) + "\n", { mode });
}

export function isRunningStatusFile(filePath) {
  try {
    const snap = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return snap?.status === "running";
  } catch {
    return false;
  }
}

export function safeReadJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

// Unlike a discardable cache, an authoritative config must never turn read errors into an empty list.
export function readConfigJson(filePath, { validate, required = false }) {
  const fail = (reason) => {
    throw new Error(`Cannot load ${path.basename(filePath)} (${reason}). Restore a readable config before starting A.stand.`);
  };
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") return fail("read failed");
    // ENOENT from readFile also occurs when a symlink exists but its target is gone.
    try {
      fs.lstatSync(filePath);
    } catch (statError) {
      if (statError.code !== "ENOENT") return fail("read failed");
      if (required) return fail("missing with existing credential mappings");
      return undefined;
    }
    return fail("read failed");
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return fail("invalid JSON");
  }
  if (!validate(value)) return fail("invalid configuration structure");
  return value;
}

export function maskSecret(secret) {
  if (!secret || typeof secret !== "string") return "";
  if (secret.length <= 8) return "••••••••";
  return `${secret.slice(0, 4)}••••${secret.slice(-4)}`;
}

export function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}
