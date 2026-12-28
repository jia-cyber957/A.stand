import { execFile, execFileSync } from "node:child_process";
import { isWin } from "./binary.mjs";

const VERSION_TTL_MS = 10 * 60_000;
const versionCache = new Map(); // binKey -> { ts, version }
const pendingVersionProbes = new Set();

function versionCacheKey(binInfo) {
  if (!binInfo?.command) return "";
  return `${binInfo.command}::${(binInfo.prefixArgs || []).join(" ")}`;
}

export function clearVersionCache() {
  versionCache.clear();
}

export function getCachedVersion(binInfo) {
  const key = versionCacheKey(binInfo);
  if (!key) return null;
  const hit = versionCache.get(key);
  if (hit && Date.now() - hit.ts < VERSION_TTL_MS) return hit.version;
  return null;
}

export function probeVersion(binInfo) {
  if (!binInfo) return "";
  const cached = getCachedVersion(binInfo);
  if (cached !== null) return cached;
  try {
    const out = execFileSync(binInfo.command, [...(binInfo.prefixArgs || []), "--version"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      shell: binInfo.useShell,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const firstLine = (out || "").trim().split(/\r?\n/)[0] || "";
    const version = firstLine.slice(0, 80);
    versionCache.set(versionCacheKey(binInfo), { ts: Date.now(), version });
    return version;
  } catch {
    return "";
  }
}

function probeVersionAsync(binInfo) {
  return new Promise((resolve) => {
    if (!binInfo?.command) return resolve("");
    const key = versionCacheKey(binInfo);
    const args = [...(binInfo.prefixArgs || []), "--version"];
    const useShell = Boolean(binInfo.useShell) && isWin;
    const quote = (v) => `"${String(v).replace(/"/g, '""')}"`;
    const command = useShell ? process.env.ComSpec || "cmd.exe" : binInfo.command;
    const execArgs = useShell ? ["/d", "/s", "/c", `"${[quote(binInfo.command), ...args.map(quote)].join(" ")}"`] : args;
    execFile(
      command,
      execArgs,
      {
        encoding: "utf8",
        timeout: 6000,
        windowsHide: true,
        ...(useShell ? { windowsVerbatimArguments: true } : {}),
        shell: false,
      },
      (err, stdout) => {
        const version = err ? "" : (String(stdout || "").trim().split(/\r?\n/)[0] || "").slice(0, 80);
        if (key) versionCache.set(key, { ts: Date.now(), version });
        resolve(version);
      }
    );
  });
}

export function queueAsyncVersionProbes(items, onVersionsReady) {
  const toRun = items.filter((item) => {
    const key = versionCacheKey(item?.bin);
    return key && !pendingVersionProbes.has(key);
  });
  if (!toRun.length) return;
  for (const item of toRun) pendingVersionProbes.add(versionCacheKey(item.bin));
  Promise.allSettled(
    toRun.map(async (item) => {
      const key = versionCacheKey(item.bin);
      try {
        const ver = await probeVersionAsync(item.bin);
        if (ver) {
          item.target.version = ver;
          return true;
        }
        return false;
      } finally {
        pendingVersionProbes.delete(key);
      }
    })
  ).then((results) => {
    const anyChanged = results.some((r) => r.status === "fulfilled" && r.value);
    if (anyChanged && typeof onVersionsReady === "function") {
      try {
        onVersionsReady();
      } catch {}
    }
  });
}
