/**
 * Local `SKILL.md` import + recursive scan.
 *
 * Reads a single `.md` skill file or a folder tree containing `SKILL.md` entries.
 * Nothing here persists: the registry decides de-duplication and hosting.
 */

import fs from "node:fs";
import path from "node:path";

import { AUTO_INJECT_MAX, SCAN_MAX_DEPTH, SCAN_MAX_ENTRIES, SCAN_SKIP_DIRS } from "./constants.mjs";
import { cleanContent, cleanLine, fail, firstBodyLine, parseFrontmatter, toPosixRelative } from "./util.mjs";

const SKILL_FILE = "SKILL.md";

function checkedStat(resolved, raw) {
  let stat;
  let real;
  try {
    stat = fs.lstatSync(resolved, { bigint: true });
    real = fs.realpathSync(resolved);
  } catch (err) {
    if (stat?.isSymbolicLink()) throw fail(`不支持符号链接 (symbolic links are not allowed): ${raw}`);
    if (err.code === "ENOENT") throw fail(`路径不存在 (path not found): ${raw}`);
    throw fail(`无法读取路径 (path is not readable): ${raw}`);
  }
  if (stat.isSymbolicLink() || path.relative(resolved, real)) {
    throw fail(`不支持符号链接 (symbolic links are not allowed): ${raw}`);
  }
  return stat;
}

function assertMarkdown(filePath, stat) {
  if (!stat.isFile() || path.extname(filePath).toLowerCase() !== ".md") {
    throw fail(`只允许 Markdown 文件 (a Markdown .md file is required): ${filePath}`);
  }
}

export function sameFile(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino);
}

/** Open the checked file and verify the descriptor against the path on both sides of open. */
export function openVerifiedFile(filePath, check) {
  const before = check();
  if (!before?.isFile()) return null;
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  const fd = fs.openSync(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameFile(opened, before) || !sameFile(opened, check())) {
      throw fail(`File changed while opening: ${filePath}`);
    }
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function readSkillFile(filePath) {
  let fd;
  let content = "";
  try {
    fd = openVerifiedFile(filePath, () => checkedStat(filePath, filePath));
    if (fd === null) throw fail(`File changed while opening: ${filePath}`);
    content = fs.readFileSync(fd, "utf8");
  } catch {
    throw fail(`无法读取文件 (file is not readable): ${filePath}`);
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
  if (!content.trim()) throw fail(`文件为空 (file is empty): ${filePath}`);
  if (content.includes("\u0000")) throw fail(`文件看起来是二进制 (binary file): ${filePath}`);
  return content;
}

export function readLocalMarkdown(sourcePath) {
  const filePath = path.resolve(sourcePath);
  assertMarkdown(filePath, checkedStat(filePath, sourcePath));
  return readSkillFile(filePath);
}

function describe(filePath, content, fallbackName) {
  const { meta, body } = parseFrontmatter(content);
  const name = cleanLine(meta.name || fallbackName, 120) || "Imported Skill";
  const description = cleanLine(meta.description || firstBodyLine(body) || name, 400);
  // Frontmatter is metadata; storing the body keeps Turn-1 injections clean.
  const stored = body.trim() ? body : content;
  return {
    name,
    description,
    content: cleanContent(stored),
    contentLength: content.length,
    mountMode: content.length <= AUTO_INJECT_MAX ? "inject" : "path_index",
  };
}

/**
 * Reads a local `.md` skill file or a folder containing `SKILL.md`.
 * Returns a preview (never persists) with a recommended mount mode:
 * short content → inject, long content → path_index (keeps Turn-1 context small).
 */
export function importLocalSkill(inputPath) {
  const raw = String(inputPath || "").trim();
  if (!raw) throw fail("请提供 SKILL.md 或所在文件夹路径 (path is required)");
  const resolved = path.resolve(raw);
  const stat = checkedStat(resolved, raw);
  const filePath = stat.isDirectory() ? path.join(resolved, SKILL_FILE) : resolved;
  assertMarkdown(filePath, stat.isDirectory() ? checkedStat(filePath, filePath) : stat);

  const content = readSkillFile(filePath);
  const fallbackName = stat.isDirectory() ? path.basename(resolved) : path.basename(filePath, path.extname(filePath));
  return {
    ...describe(filePath, content, fallbackName),
    sourcePath: filePath,
  };
}

function collectSkillFiles(dir, depth, out, maxDepth, maxEntries) {
  if (out.length >= maxEntries || depth > maxDepth) return;
  let entries;
  try {
    if (!checkedStat(dir, dir).isDirectory()) return;
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const hasSkill = entries.some((entry) => entry.isFile() && entry.name === SKILL_FILE);
  if (hasSkill) {
    // A directory holding SKILL.md is a skill root: never descend past it.
    out.push(path.join(dir, SKILL_FILE));
    return;
  }
  for (const entry of entries) {
    if (out.length >= maxEntries) return;
    // Symlinks are skipped outright so a cyclic link can never spin forever.
    if (!entry.isDirectory() || entry.isSymbolicLink() || SCAN_SKIP_DIRS.has(entry.name)) continue;
    collectSkillFiles(path.join(dir, entry.name), depth + 1, out, maxDepth, maxEntries);
  }
}

/**
 * Recursively scans `inputPath` for `SKILL.md` entries.
 * Bounded by depth and count, never follows symlinks, never persists anything.
 */
export function scanLocalSkills(inputPath, { maxDepth = SCAN_MAX_DEPTH, maxEntries = SCAN_MAX_ENTRIES } = {}) {
  const raw = String(inputPath || "").trim();
  if (!raw) throw fail("请提供 SKILL.md 或所在文件夹路径 (path is required)");
  const resolved = path.resolve(raw);
  const stat = checkedStat(resolved, raw);
  const files = [];
  if (stat.isDirectory()) {
    collectSkillFiles(resolved, 0, files, maxDepth, maxEntries);
  } else {
    assertMarkdown(resolved, stat);
    files.push(resolved);
  }

  if (!files.length) throw fail(`未找到任何 SKILL.md (no SKILL.md found): ${raw}`, 404);

  const items = files.map((file) => {
    assertMarkdown(file, checkedStat(file, file));
    const content = readSkillFile(file);
    const dir = path.dirname(file);
    const fallbackName = dir === resolved ? path.basename(resolved) : path.basename(dir);
    const parsed = describe(file, content, fallbackName);
    return {
      name: parsed.name,
      description: parsed.description,
      relativePath: toPosixRelative(resolved, file),
      sourcePath: file,
      charCount: parsed.contentLength,
      recommendedMountMode: parsed.mountMode,
    };
  });

  return { root: resolved, items, truncated: files.length >= maxEntries };
}
