import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DOUBAO_QUOTA_URL } from "../quotas/providers/doubao.mjs";

export const DOUBAO_QUOTA_PLUGIN_ID = "doubao-quota";

const DOUBAO_CHAT_URL = "https://www.doubao.com/chat/";
const COOKIE_NAMES = new Set([
  "sessionid", "sessionid_ss", "sid_tt", "sid_guard", "uid_tt", "uid_tt_ss",
  "ttwid", "passport_csrf_token", "s_v_web_id",
]);

export function isTrustedDoubaoEntry(entry) {
  return entry?.manifest?.id === DOUBAO_QUOTA_PLUGIN_ID && entry.manifest.authorization === true &&
    ["2ba51755ee4435148df24ea800fb44cb8db90cd67945707244be144ea7caa1d8",
      "ec4336a450e9f6bc010b6547e3284a6cba4b2a981d6ae503e65bf8fa60d424a4"].includes(entry.digest);
}

export function findBrowserBinary(env = process.env, platform = process.platform) {
  const candidates = platform === "win32"
    ? [
        path.join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(env.ProgramFiles || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
        path.join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
        path.join(env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
      ]
    : platform === "darwin"
    ? [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      ]
    : ["/usr/bin/google-chrome", "/usr/bin/microsoft-edge", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return "";
}

export function formatDoubaoCookies(cookies) {
  const found = new Map();
  for (const item of Array.isArray(cookies) ? cookies : []) {
    const name = String(item?.name || "").trim();
    const value = String(item?.value || "").trim();
    const domain = String(item?.domain || "").toLowerCase();
    if (!COOKIE_NAMES.has(name) || !value || /[\r\n;\u0000-\u001f\u007f]/.test(value)) continue;
    if (domain && !["doubao.com", ".doubao.com", "www.doubao.com", ".www.doubao.com"].includes(domain)) continue;
    found.set(name, `${name}=${value}`);
  }
  if (!found.has("sessionid") && !found.has("sid_tt")) return "";
  return [...found.values()].join("; ");
}

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function fetchCdpWsUrl(port, signal) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal });
    if (!res.ok) return "";
    const json = await res.json();
    return typeof json?.webSocketDebuggerUrl === "string" ? json.webSocketDebuggerUrl : "";
  } catch {
    return "";
  }
}

async function readCdpDoubaoCookies(wsUrl, signal) {
  const WebSocketImpl = globalThis.WebSocket;
  if (typeof WebSocketImpl !== "function") return [];
  return new Promise((resolve) => {
    let settled = false;
    const finish = (cookies) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try { ws.close(); } catch {}
      resolve(cookies);
    };
    const onAbort = () => finish([]);
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => finish([]), 3500);
    let ws;
    try {
      ws = new WebSocketImpl(wsUrl);
    } catch {
      return finish([]);
    }
    ws.addEventListener("open", () => {
      try {
        ws.send(JSON.stringify({
          id: 1,
          method: "Storage.getCookies",
          params: {},
        }));
      } catch {
        finish([]);
      }
    });
    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data || ""));
        if (msg.id === 1) finish(Array.isArray(msg.result?.cookies) ? msg.result.cookies : []);
      } catch {
        finish([]);
      }
    });
    ws.addEventListener("error", () => finish([]));
    ws.addEventListener("close", () => finish([]));
  });
}

async function closeCdpBrowser(wsUrl) {
  const WebSocketImpl = globalThis.WebSocket;
  if (!wsUrl || typeof WebSocketImpl !== "function") return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 1200);
    let ws;
    try {
      ws = new WebSocketImpl(wsUrl);
    } catch {
      clearTimeout(timer);
      return resolve();
    }
    ws.addEventListener("open", () => {
      try { ws.send(JSON.stringify({ id: 99, method: "Browser.close", params: {} })); } catch {}
      setTimeout(() => { clearTimeout(timer); try { ws.close(); } catch {} resolve(); }, 300);
    });
    ws.addEventListener("error", () => { clearTimeout(timer); resolve(); });
    ws.addEventListener("close", () => { clearTimeout(timer); resolve(); });
  });
}

async function verifyDoubaoCookie(cookie, fetcher, signal) {
  try {
    const res = await fetcher(DOUBAO_QUOTA_URL, {
      method: "POST",
      redirect: "manual",
      credentials: "omit",
      signal,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0",
        Cookie: cookie,
      },
      body: JSON.stringify({ product_line: "membership" }),
    });
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    if (Number(json?.code) !== 0 || !json?.data || typeof json.data !== "object") return null;
    // Only the authenticated principal field can veto an explicitly chosen slot.
    // Cookie identifiers and billing/subscription IDs are not user IDs.
    const value = json.data.user_info?.user_id ?? json.data.user_id;
    return { uid: typeof value === "string" && /^\d{1,32}$/.test(value) ? value : "" };
  } catch {
    return null;
  }
}

/**
 * Opens an isolated browser window to `www.doubao.com/chat/` so the user can sign in once
 * (QR scan or phone). Reads only Doubao's sign-in cookies over localhost CDP, verifies them
 * against the official quota summary endpoint, stores them in the encrypted plugin vault,
 * and deletes the temporary browser profile immediately.
 */
export async function authorizeDoubaoWebSession({
  bindSession,
  signal,
  fetcher = globalThis.fetch,
  browserBinary = findBrowserBinary(),
  timeoutMs = 300_000,
} = {}) {
  if (!browserBinary) {
    return { status: "error", lastError: { code: "browser_unavailable" } };
  }
  const port = await pickFreePort();
  const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), "astand-doubao-auth-"));
  let child = null;
  let wsUrl = "";
  let exited = false;
  const deadline = Date.now() + timeoutMs;
  const cleanup = async () => {
    if (wsUrl) await closeCdpBrowser(wsUrl).catch(() => {});
    if (child && !exited) {
      try { child.kill(); } catch {}
      await delay(250).catch(() => {});
    }
    await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    child = spawn(browserBinary, [
      `--app=${DOUBAO_CHAT_URL}`,
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${port}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1080,760",
    ], { stdio: "ignore", windowsHide: false });
    child.on("exit", () => { exited = true; });
    child.on("error", () => { exited = true; });

    while (!signal?.aborted && !exited && Date.now() < deadline) {
      await delay(1200, undefined, { signal }).catch(() => {});
      if (signal?.aborted || exited) break;
      if (!wsUrl) wsUrl = await fetchCdpWsUrl(port, signal);
      if (!wsUrl) continue;
      const cookies = await readCdpDoubaoCookies(wsUrl, signal);
      const header = formatDoubaoCookies(cookies);
      if (!header) continue;
      const verified = await verifyDoubaoCookie(header, fetcher, signal);
      if (!verified || signal?.aborted) continue;
      const denied = await bindSession({ cookie: header, uid: verified.uid, signal });
      return denied ? { status: "error", lastError: { code: denied } }
        : { status: "ok", value: { authorized: true } };
    }
    if (signal?.aborted) return { status: "timeout", lastError: { code: "timeout" } };
    return { status: "error", lastError: { code: exited ? "auth_cancelled" : "timeout" } };
  } finally {
    await cleanup();
  }
}
