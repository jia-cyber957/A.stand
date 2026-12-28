import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const isWin = process.platform === "win32";

export function runQuick(cmd, args, timeoutMs = 4000) {
  try {
    const out = execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout: (out || "").trim() };
  } catch (err) {
    return {
      ok: false,
      stdout: (err?.stdout || "").toString().trim(),
      stderr: (err?.stderr || "").toString().trim(),
    };
  }
}

export function resolveCodexBinary() {
  if (isWin) {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    const candidates = [
      path.join(
        appData,
        "npm",
        "node_modules",
        "@openai",
        "codex",
        "node_modules",
        "@openai",
        "codex-win32-x64",
        "vendor",
        "x86_64-pc-windows-msvc",
        "bin",
        "codex.exe"
      ),
      path.join(
        appData,
        "npm",
        "node_modules",
        "@openai",
        "codex",
        "vendor",
        "x86_64-pc-windows-msvc",
        "bin",
        "codex.exe"
      ),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return { command: c, useShell: false };
    }
  }
  const fromPath = resolveGenericBinary("codex");
  if (fromPath) return fromPath;
  return isWin ? resolveCodexDesktopBinary() : null;
}

function resolveCodexDesktopBinary() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const binRoot = path.join(localAppData, "OpenAI", "Codex", "bin");
  try {
    if (!fs.existsSync(binRoot)) return null;
    const found = [];
    for (const entry of fs.readdirSync(binRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const exe = path.join(binRoot, entry.name, "codex.exe");
      try {
        const st = fs.statSync(exe);
        if (st.isFile()) found.push({ exe, mtimeMs: st.mtimeMs });
      } catch {}
    }
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (found[0]) return { command: found[0].exe, useShell: false };
  } catch {}
  return null;
}

export function resolveGenericBinary(name) {
  const clean = String(name || "").trim();
  if (!clean) return null;
  const rawPath = process.env.PATH || process.env.Path || "";
  if (rawPath) {
    const dirs = rawPath
      .split(path.delimiter)
      .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
      .filter(Boolean);
    if (isWin) {
      const hasExt = /\.(?:exe|cmd|bat|com)$/i.test(clean);
      let firstCmd = null;
      for (const dir of dirs) {
        if (hasExt) {
          const full = path.join(dir, clean);
          try {
            if (fs.existsSync(full) && fs.statSync(full).isFile()) {
              return { command: full, useShell: /\.(cmd|bat)$/i.test(full) };
            }
          } catch {}
          continue;
        }
        const exePath = path.join(dir, `${clean}.exe`);
        try {
          if (fs.existsSync(exePath) && fs.statSync(exePath).isFile()) {
            return { command: exePath, useShell: false };
          }
        } catch {}
        if (!firstCmd) {
          for (const ext of [".cmd", ".bat"]) {
            const cmdPath = path.join(dir, `${clean}${ext}`);
            try {
              if (fs.existsSync(cmdPath) && fs.statSync(cmdPath).isFile()) {
                firstCmd = { command: cmdPath, useShell: true };
                break;
              }
            } catch {}
          }
        }
      }
      if (firstCmd) return firstCmd;
      return null;
    }
    for (const dir of dirs) {
      const full = path.join(dir, clean);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return { command: full, useShell: false };
        }
      } catch {}
    }
    return null;
  }

  const finder = isWin ? "where.exe" : "which";
  const res = runQuick(finder, [clean], 3000);
  if (!res.ok || !res.stdout) return null;
  const lines = res.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;

  if (isWin) {
    const exe = lines.find((l) => /\.exe$/i.test(l));
    if (exe) return { command: exe, useShell: false };
    const cmd = lines.find((l) => /\.(cmd|bat)$/i.test(l));
    if (cmd) return { command: cmd, useShell: true };
  }
  return { command: lines[0], useShell: false };
}

function expandWindowsEnv(raw) {
  return String(raw || "").replace(/%([^%]+)%/g, (match, name) => {
    const value = process.env[name] || process.env[name.toUpperCase()];
    return value === undefined ? match : value;
  });
}

/**
 * Resolve an extensible CLI descriptor to a launchable binary.
 * PATH wins; Windows install locations are expanded and checked as a fallback.
 */
export function resolveCliPresetBinary(def) {
  if (!def?.command) return null;
  const fromPath = resolveGenericBinary(def.command);
  if (fromPath && !fromPath.useShell) return fromPath;
  try {
    if (path.isAbsolute(def.command) && fs.existsSync(def.command)) {
      return { command: def.command, useShell: /\.(cmd|bat)$/i.test(def.command) };
    }
  } catch {}
  if (isWin) {
    for (const candidate of def.windowsPaths || []) {
      if (typeof candidate !== "string" || !candidate.trim()) continue;
      const expanded = expandWindowsEnv(candidate.trim());
      if (!expanded || expanded.includes("%")) continue;
      try {
        if (fs.existsSync(expanded)) {
          return { command: expanded, useShell: /\.(cmd|bat)$/i.test(expanded) };
        }
      } catch {}
    }
  }
  return fromPath || null;
}
