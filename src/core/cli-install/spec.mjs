import { listCliManifests } from "../cli-catalog/manifest.mjs";
import { execFileSync, spawn } from "node:child_process";
import { resolveGenericBinary } from "../paths.mjs";

const isWin = process.platform === "win32";

export const NPM_PRESETS = Object.freeze(Object.fromEntries(listCliManifests()
  .filter(({ install }) => install.inAppInstallable && install.npmPkg)
  .map(({ id, install }) => [id, { pkg: install.npmPkg, scripts: install.allowScripts }])));

export function probeNpmMajor() {
  try {
    const out = execFileSync("npm", ["--version"], {
      encoding: "utf8",
      timeout: 3_000,
      windowsHide: true,
      shell: isWin,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const match = String(out || "").trim().match(/^(\d+)/);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

/**
 * Build a fixed npm command from a known preset. No user-provided text is interpolated into a
 * shell command; only validated preset package names and flags reach argv.
 */
export function buildCliInstallSpec({ engineId, mode = "install", npmMajor = 0 } = {}) {
  if (mode !== "install" && mode !== "update") {
    return { ok: false, error: 'mode must be "install" or "update"' };
  }
  const preset = NPM_PRESETS[engineId];
  if (!preset) {
    return { ok: false, error: `In-app installation is not supported for "${engineId}"` };
  }
  const args = [
    "install",
    "-g",
    mode === "update" ? `${preset.pkg}@latest` : preset.pkg,
    "--no-audit",
    "--no-fund",
    "--loglevel=http",
  ];
  if (npmMajor >= 11 && preset.scripts.length) {
    args.push(`--allow-scripts=${preset.scripts.join(",")}`);
  }
  return { ok: true, command: "npm", args, packageName: preset.pkg };
}

function quoteCmdArg(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

export function spawnNpm(args) {
  if (!isWin) {
    return spawn("npm", args, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  }
  const npmBin = resolveGenericBinary("npm")?.command || "npm.cmd";
  const commandLine = [quoteCmdArg(npmBin), ...args.map(quoteCmdArg)].join(" ");
  return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${commandLine}"`], {
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Map real npm output to a user-visible install stage/percentage. */
export function parseInstallProgress(text, percent = 0) {
  const raw = String(text || "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .toLowerCase();
  let next = percent;
  let stage = "";
  if (/node-gyp|preinstall|postinstall|install script|gyp info|building native|rebuild/.test(raw)) {
    next = Math.max(next, 75);
    stage = "执行原生初始化脚本";
  } else if (/reify|extract|unpack/.test(raw)) {
    next = Math.max(next, 58);
    stage = "解压并写入全局目录";
  } else if (/http fetch|tarball|download|fetch manifest|idealtree/.test(raw)) {
    // Advance smoothly across multiple npm http fetch lines (25% -> 52%) so users see live progress.
    const bump = next < 25 ? 25 : Math.min(52, next + 4);
    next = Math.max(next, bump);
    stage = "正在从 npm 下载安装包";
  }
  if (/(?:added|changed|updated)\s+\d+\s+packages|up to date/.test(raw)) {
    next = Math.max(next, 95);
    stage = "完成安装配置";
  }
  return { percent: Math.min(95, next), stage };
}
