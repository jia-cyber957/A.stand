import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { resolveDshBinary } from "../../core/paths.mjs";

export function toLongFsPath(rawPath) {
  if (process.platform !== "win32" || !rawPath) return rawPath;
  const resolved = path.resolve(rawPath);
  if (resolved.length < 200 || resolved.startsWith("\\\\?\\") || resolved.startsWith("\\\\.\\")) return resolved;
  if (resolved.startsWith("\\\\")) return `\\\\?\\UNC\\${resolved.slice(2)}`;
  return `\\\\?\\${resolved}`;
}

export function decompressZstdFile(filePath, dataDir) {
  const fsPath = toLongFsPath(filePath);
  if (!filePath.endsWith(".zstd")) return fs.readFileSync(fsPath, "utf8");
  if (typeof zlib.zstdDecompressSync === "function") {
    return zlib.zstdDecompressSync(fs.readFileSync(fsPath)).toString("utf8");
  }
  // Fallback when the host MCP runtime is Node < 24: reuse dsh's Node 24 runtime to decompress.
  try {
    const bin = resolveDshBinary(dataDir);
    const nodeExe = bin?.nodeExe || (bin?.prefixArgs?.length ? bin.command : "");
    if (!nodeExe) return "";
    return execFileSync(
      nodeExe,
      ["-e", "const fs=require('fs'),z=require('zlib');process.stdout.write(z.zstdDecompressSync(fs.readFileSync(process.argv[1])))", fsPath],
      { encoding: "utf8", windowsHide: true, timeout: 4000, maxBuffer: 32 * 1024 * 1024 }
    );
  } catch {
    return "";
  }
}

// Strip dsh's Windows ConstrainedLanguage boilerplate injected by its UTF8Encoding preamble.
// When that boilerplate was the ONLY reason exitCode became 1 (real command stdout succeeded),
// downgrade the false-positive exitCode 1 to 0 so the timeline isn't flooded with fake errors.
const CONSTRAINED_BLOCK_RE =
  /(?:^|\r?\n)(?:\[stderr\]\s*)?(?:Cannot create type\. Only core types are supported in this language mode\.|无法创建类型。仅在此语言模式下支持核心类型。)[\s\S]*?CannotCreateTypeConstrainedLanguage\s*/g;
const REAL_ERROR_RE =
  /\b(CategoryInfo|FullyQualifiedErrorId|CommandNotFoundException|Permission denied|Access is denied|syntax error|SyntaxError|Traceback|fatal:|ERROR:)\b/i;

export function sanitizeConstrainedLangOutput(output, exitCode) {
  const raw = String(output ?? "");
  if (!raw.includes("CannotCreateTypeConstrainedLanguage") || !/UTF8Encoding/i.test(raw)) {
    return { output: raw, exitCode, falsePositiveCleared: false };
  }
  const stripped = raw
    .replace(CONSTRAINED_BLOCK_RE, "\n")
    .replace(/\n\[stderr\]\s*$/g, "")
    .replace(/^\s*\[stderr\]\s*\r?\n/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const hasRealError = REAL_ERROR_RE.test(stripped);
  if (exitCode === 1 && !hasRealError && stripped.length > 0) {
    return { output: stripped, exitCode: 0, falsePositiveCleared: true };
  }
  return { output: stripped || raw, exitCode, falsePositiveCleared: false };
}
