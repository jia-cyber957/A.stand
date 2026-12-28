/**
 * Text hygiene, frontmatter parsing and atomic persistence helpers.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function nowIso() {
  return new Date().toISOString();
}

export function newExtensionId() {
  return `ext_${crypto.randomBytes(6).toString("hex")}`;
}

export function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

export function clipText(value, max) {
  return String(value ?? "").replace(/\u0000/g, "").slice(0, Math.max(0, max));
}

export function cleanLine(value, max) {
  return clipText(value, max).replace(/\s+/g, " ").trim();
}

export function cleanContent(value) {
  return clipText(value, 120_000).replace(/\r\n/g, "\n").trim();
}

export function parseFrontmatter(text) {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return { meta: {}, body: text };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const entry = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!entry) continue;
    let value = entry[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    meta[entry[1].toLowerCase()] = value;
  }
  return { meta, body: text.slice(match[0].length) };
}

export function firstBodyLine(body) {
  for (const line of String(body || "").split(/\r?\n/)) {
    const text = line.replace(/^#+\s*/, "").replace(/[*_`>]/g, "").trim();
    if (text) return text;
  }
  return "";
}

export function readStoreFile(filePath) {
  if (!fs.existsSync(filePath)) return { fresh: true, items: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return { fresh: false, items: Array.isArray(raw?.items) ? raw.items : [] };
  } catch {
    // A corrupt store must never resurrect deleted built-ins.
    return { fresh: false, items: [] };
  }
}

export function writeAtomicText(target, text, mode = 0o600) {
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8", mode });
    fs.renameSync(tmp, target);
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

export function writeAtomicJson(target, value) {
  writeAtomicText(target, `${JSON.stringify(value, null, 2)}\n`);
}

/** Case-insensitive, separator-tolerant key for de-duplicating source paths. */
export function pathKey(value) {
  return String(value || "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function toPosixRelative(from, to) {
  const relative = path.relative(from, to);
  return (relative || path.basename(to)).split(path.sep).join("/");
}
