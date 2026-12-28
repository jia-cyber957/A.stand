/**
 * Unified internal hosting directory.
 *
 * Every skill / template body is copied into `<dataDir>/extensions/<kind-plural>/<id>/`
 * so an imported entry keeps working after the original external file is moved or
 * deleted. The external path is only kept as `sourcePath` metadata for de-duplication.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { MANAGED_DIR_NAMES, MANAGED_FILE_NAMES, MANAGED_ROOT_DIR } from "./constants.mjs";
import { openVerifiedFile, readLocalMarkdown, sameFile } from "./import-local.mjs";
import { isSafeExtensionId } from "./item.mjs";
import { cleanContent, fail } from "./util.mjs";

export function managedRoot(dataDir) {
  return path.join(path.resolve(String(dataDir || ".")), MANAGED_ROOT_DIR);
}

export function managedDir(dataDir, kind, id) {
  if (!isSafeExtensionId(id)) throw fail("Invalid managed extension ID");
  if (!Object.hasOwn(MANAGED_DIR_NAMES, kind)) throw fail("Invalid managed extension kind");
  return path.join(managedRoot(dataDir), MANAGED_DIR_NAMES[kind], id);
}

export function managedFile(dataDir, kind, id) {
  return path.join(managedDir(dataDir, kind, id), MANAGED_FILE_NAMES[kind]);
}

/** Check each existing component below the configured data directory. */
function checkedManagedStat(dataDir, target, file = false, createDirs = false) {
  const base = path.resolve(dataDir);
  const parts = path.relative(base, target).split(path.sep);
  if (createDirs) fs.mkdirSync(base, { recursive: true });
  const realBase = fs.existsSync(base) ? fs.realpathSync(base) : base;
  let current = base;
  let expected = realBase;
  let stat;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    expected = path.join(expected, part);
    const options = { throwIfNoEntry: false, bigint: true };
    stat = fs.lstatSync(current, options);
    if (!stat && createDirs) {
      try { fs.mkdirSync(current); } catch (error) { if (error.code !== "EEXIST") throw error; }
      stat = fs.lstatSync(current, options);
    }
    if (!stat) return null;
    const needsFile = file && index === parts.length - 1;
    if (stat.isSymbolicLink() || (needsFile ? !stat.isFile() : !stat.isDirectory())
      || path.relative(expected, fs.realpathSync(current))) {
      throw fail(`Unsafe managed extension path: ${current}`);
    }
  }
  return stat;
}

function writeManagedBody(dataDir, target, text) {
  const dir = path.dirname(target);
  const parent = checkedManagedStat(dataDir, dir, false, true);
  const realDir = fs.realpathSync(dir);
  const tmp = `${target}.${randomUUID()}.tmp`;
  const checkParent = () => {
    if (!sameFile(parent, checkedManagedStat(dataDir, dir)) || path.relative(realDir, fs.realpathSync(dir))) {
      throw fail(`Unsafe managed extension path: ${dir}`);
    }
  };
  const checkFile = (file, opened) => {
    checkParent();
    if (!sameFile(opened, checkedManagedStat(dataDir, file, true))) {
      throw fail(`Unsafe managed extension path: ${file}`);
    }
  };

  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW = 0 } = fs.constants;
  let opened;
  try {
    checkParent();
    const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    try {
      opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile()) throw fail(`Unsafe managed extension path: ${tmp}`);
      checkFile(tmp, opened);
      fs.writeFileSync(fd, text, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    checkedManagedStat(dataDir, target, true);
    checkFile(tmp, opened);
    fs.renameSync(tmp, target);
    checkFile(target, opened);
  } finally {
    // Leave a replacement path alone if another process moved the directory or temporary file.
    if (opened) {
      try {
        checkParent();
        if (sameFile(opened, checkedManagedStat(dataDir, tmp, true))) fs.unlinkSync(tmp);
      } catch {}
    }
  }
}

/**
 * Persist the item body into the managed directory and return the hosted path.
 * Content-less items that only carry an external `sourcePath` are hydrated once
 * from that file; if it is already gone the item keeps its metadata-only shape.
 */
export function hostItemBody(dataDir, item) {
  if (item.kind !== "skill" && item.kind !== "template") return "";
  const target = managedFile(dataDir, item.kind, item.id);
  const existing = checkedManagedStat(dataDir, target, true);
  let body = String(item.content || "");

  if (!body && item.sourcePath) {
    body = readExternalBody(item.sourcePath);
    if (body) item.content = body;
  }

  if (!body) {
    item.managedPath = existing ? target : "";
    return item.managedPath;
  }

  writeManagedBody(dataDir, target, `${body.replace(/\r\n/g, "\n").trimEnd()}\n`);
  item.managedPath = target;
  return target;
}

/**
 * Read the hosted body through a verified descriptor and cache it by stable file identity.
 *
 * The identity is `dev + ino + mtimeNs + size`; an atomic replacement changes ino and an
 * in-place edit changes mtime/size, so a new session never reuses stale content. A deleted or
 * unreadable file returns `null` (the caller must not fall back to the old JSON body).
 */
const BODY_CACHE = new Map(); // target path -> { identity, content }

function managedIdentity(stat) {
  if (!stat) return "";
  const mtime = stat.mtimeNs != null ? String(stat.mtimeNs) : String(stat.mtimeMs);
  return [String(stat.dev), String(stat.ino), mtime, String(stat.size)].join(":");
}

export function readManagedBody(dataDir, item) {
  if (item.kind !== "skill" && item.kind !== "template") return null;
  if (!item.managedPath) return null;
  let target;
  try {
    target = managedFile(dataDir, item.kind, item.id);
    const listed = checkedManagedStat(dataDir, target, true);
    if (!listed) return null;
    const cached = BODY_CACHE.get(target);
    if (cached && cached.identity === managedIdentity(listed)) return cached.content;
    const fd = openVerifiedFile(target, () => checkedManagedStat(dataDir, target, true));
    if (fd === null) return null;
    let text;
    let before;
    let after;
    try {
      before = fs.fstatSync(fd, { bigint: true });
      text = fs.readFileSync(fd, "utf8");
      after = fs.fstatSync(fd, { bigint: true });
    } finally {
      fs.closeSync(fd);
    }
    if (managedIdentity(before) !== managedIdentity(after)) return null;
    const content = cleanContent(text);
    BODY_CACHE.set(target, { identity: managedIdentity(after), content });
    return content;
  } catch {
    return null;
  }
}

/**
 * Resolve the fresh body + readable path for one skill/template. Only registered managed files
 * (or an explicitly imported source path) are ever read; host skill directories and secrets are
 * not discovered here. A missing managed copy is reported as unavailable, never as stale content.
 */
export function resolveItemBody(dataDir, item) {
  if (item.kind !== "skill" && item.kind !== "template") {
    return { content: String(item.content || ""), path: "", available: true };
  }
  if (item.managedPath) {
    const content = readManagedBody(dataDir, item);
    let target = "";
    try { target = managedFile(dataDir, item.kind, item.id); } catch {}
    return content === null
      ? { content: "", path: "", available: false }
      : { content, path: target || item.managedPath, available: true };
  }
  if (item.sourcePath) {
    try {
      return { content: cleanContent(readLocalMarkdown(item.sourcePath)), path: item.sourcePath, available: true };
    } catch {
      return { content: "", path: "", available: false };
    }
  }
  const inline = String(item.content || "");
  return { content: inline, path: "", available: Boolean(inline) };
}

function readExternalBody(sourcePath) {
  try {
    return cleanContent(readLocalMarkdown(sourcePath));
  } catch {
    return "";
  }
}

export function removeManaged(dataDir, kind, id) {
  if (!Object.hasOwn(MANAGED_DIR_NAMES, kind)) return;
  const dir = managedDir(dataDir, kind, id);
  if (checkedManagedStat(dataDir, dir)) fs.rmSync(dir, { recursive: true, force: true });
}

/** Recheck the hosted path before handing it to an agent to read. */
export function hostedPath(dataDir, item) {
  try {
    const target = managedFile(dataDir, item.kind, item.id);
    const fd = openVerifiedFile(target, () => checkedManagedStat(dataDir, target, true));
    if (fd === null) return "";
    fs.closeSync(fd);
    return target;
  } catch {
    return "";
  }
}
