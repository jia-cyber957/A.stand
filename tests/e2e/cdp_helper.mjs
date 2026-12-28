/**
 * Minimal Chrome DevTools Protocol driver for the A.stand black-box QA suites.
 *
 * Zero dependencies: Node 24 ships both `WebSocket` and `fetch`. Discovers a locally
 * installed Chrome/Edge (override with QA_BROWSER_PATH), launches it headless on an
 * ephemeral debugging port with a throwaway user-data-dir, and exposes the page
 * primitives the QA scripts need. Only the browser process this driver spawned is ever
 * touched, and both its PID and its temp profile are registered the instant `spawn()`
 * returns so a watchdog firing mid-launch can still clean everything up.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LAUNCH_ARGS = (
  "--headless=new --remote-debugging-port=0 --no-first-run --no-default-browser-check --disable-gpu " +
  "--hide-scrollbars --mute-audio --disable-background-networking --disable-component-update " +
  "--disable-sync --disable-default-apps --no-pings --disable-features=Translate,OptimizationHints,MediaRouter"
).split(" ");

/** Browser PIDs / temp profiles owned by this driver, tracked from the spawn() call onwards. */
const spawnedPids = new Set();
const spawnedProfiles = new Set();

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** True when the OS still knows this PID. Signal 0 never signals, it only probes. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** Install locations derived from environment variables only — never a hardcoded user name. */
function browserCandidates() {
  const env = process.env;
  const out = [env.QA_BROWSER_PATH].filter(Boolean);
  for (const root of [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA]) {
    if (!root) continue;
    out.push(
      path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(root, "Microsoft", "Edge", "Application", "msedge.exe")
    );
  }
  return out.concat([
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/microsoft-edge",
  ]);
}

export function findBrowser() {
  return browserCandidates().find((c) => {
    try {
      return fs.statSync(c).isFile();
    } catch {
      return false;
    }
  });
}

async function readDevToolsPort(userDataDir, timeoutMs) {
  const file = path.join(userDataDir, "DevToolsActivePort");
  for (let deadline = Date.now() + timeoutMs; Date.now() < deadline; await sleep(120)) {
    try {
      const [port] = fs.readFileSync(file, "utf8").split(/\r?\n/);
      if (Number(port) > 0) return Number(port);
    } catch {
      /* not written yet */
    }
  }
  throw new Error(`Chrome did not publish DevToolsActivePort within ${timeoutMs}ms`);
}

function waitForExit(proc, timeoutMs) {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Kill only the process tree rooted at a PID this driver spawned. */
function forceKillOwnTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 5000 });
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

async function removeProfile(dir) {
  for (let i = 0; i < 8; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows can still hold profile files for a moment after the process exits. */
    }
    if (!fs.existsSync(dir)) return true;
    await sleep(250);
  }
  return !fs.existsSync(dir);
}

/**
 * Watchdog escape hatch: kill every browser this driver started and drop every temp
 * profile it created, even when `launchBrowser()` never got far enough to return.
 */
export async function forceCleanupAll() {
  const pids = [...spawnedPids];
  for (const pid of pids) forceKillOwnTree(pid);
  spawnedPids.clear();
  const profiles = [...spawnedProfiles];
  for (const dir of profiles) await removeProfile(dir);
  spawnedProfiles.clear();
  return { pids, profiles };
}

export async function launchBrowser({ width = 1600, height = 1000, timeoutMs = 30_000 } = {}) {
  const executable = findBrowser();
  if (!executable) throw new Error("No Chrome/Edge found. Set QA_BROWSER_PATH to a browser binary.");
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-qa-chrome-"));
  spawnedProfiles.add(userDataDir);
  const proc = spawn(executable, [...LAUNCH_ARGS, `--user-data-dir=${userDataDir}`, `--window-size=${width},${height}`, "about:blank"], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  // Register before anything can await, so a watchdog firing mid-launch still finds this PID.
  if (proc.pid) spawnedPids.add(proc.pid);
  let browserLog = "";
  proc.stdout.on("data", (chunk) => { browserLog += chunk.toString(); });
  proc.stderr.on("data", (chunk) => { browserLog += chunk.toString(); });
  proc.on("error", (err) => { browserLog += `\nspawn error: ${err.message}`; });

  let ws = null;
  const consoleErrors = [];
  const failedRequests = [];
  const pending = new Map();
  const waiters = new Map();
  let nextId = 0;

  const waitEvent = (name, waitMs) =>
    new Promise((resolve, reject) => {
      const entry = { resolve: (v) => { clearTimeout(timer); const l = waiters.get(name) || []; const i = l.indexOf(entry); if (i >= 0) l.splice(i, 1); resolve(v); } };
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${name}`)), waitMs);
      waiters.set(name, [...(waiters.get(name) || []), entry]);
    });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        pending.delete(id);
        reject(err);
      }
    });

  try {
    const port = await readDevToolsPort(userDataDir, timeoutMs);
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const target = targets.find((item) => item.type === "page");
    if (!target) throw new Error("Chrome exposed no page target");
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error(`CDP socket failed: ${browserLog.slice(-400)}`)), { once: true });
    });
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else entry.resolve(msg.result);
        return;
      }
      const p = msg.params || {};
      if (msg.method === "Runtime.exceptionThrown") {
        const d = p.exceptionDetails || {};
        consoleErrors.push({ kind: "exception", text: d.exception?.description || d.text || "unknown exception" });
      } else if (msg.method === "Runtime.consoleAPICalled" && p.type === "error") {
        consoleErrors.push({ kind: "console.error", text: (p.args || []).map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 500) });
      } else if (msg.method === "Network.responseReceived" && p.response.status >= 400) {
        failedRequests.push({ url: p.response.url, status: p.response.status });
      }
      for (const waiter of [...(waiters.get(msg.method) || [])]) waiter.resolve(p);
    });
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Network.enable");
  } catch (err) {
    forceKillOwnTree(proc.pid);
    spawnedPids.delete(proc.pid);
    if (await removeProfile(userDataDir)) spawnedProfiles.delete(userDataDir);
    throw err;
  }

  async function evalJson(expression, evalTimeoutMs = 20_000) {
    const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, timeout: evalTimeoutMs });
    if (res.exceptionDetails) {
      throw new Error(`eval failed: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    const value = res.result.value;
    return value === undefined ? null : JSON.parse(JSON.stringify(value));
  }

  async function waitFor(expression, waitMs = 15_000, intervalMs = 120) {
    const deadline = Date.now() + waitMs;
    let last = null;
    while (Date.now() < deadline) {
      last = await evalJson(expression);
      if (last) return last;
      await sleep(intervalMs);
    }
    throw new Error(`waitFor timed out after ${waitMs}ms: ${expression} (last=${JSON.stringify(last)})`);
  }

  async function navigate(method, params, navTimeoutMs = 30_000) {
    const loaded = waitEvent("Page.loadEventFired", navTimeoutMs);
    await send(method, params);
    await loaded;
  }

  async function clickEl(expr) {
    const rect = await evalJson(`(() => { const el = (${expr}); if (!el) return null; el.scrollIntoView({ block: "center", inline: "center" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
    if (!rect) throw new Error(`click target not found: ${expr}`);
    if (rect.w <= 0 || rect.h <= 0) throw new Error(`click target not visible: ${expr}`);
    const base = { x: rect.x, y: rect.y, button: "left", clickCount: 1 };
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
    await send("Input.dispatchMouseEvent", { ...base, type: "mousePressed", buttons: 1 });
    await send("Input.dispatchMouseEvent", { ...base, type: "mouseReleased", buttons: 0 });
  }

  /** Real mouse hover, so CSS `:hover` states (quota capsule tooltips) actually apply. */
  async function hoverEl(expr) {
    const rect = await evalJson(`(() => { const el = (${expr}); if (!el) return null; el.scrollIntoView({ block: "center", inline: "center" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
    if (!rect) throw new Error(`hover target not found: ${expr}`);
    if (rect.w <= 0 || rect.h <= 0) throw new Error(`hover target not visible: ${expr}`);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
  }

  const clickSelector = (selector, index = 0) => clickEl(`document.querySelectorAll(${JSON.stringify(selector)})[${index}]`);
  const clickText = (text, rootSelector = "body") =>
    clickEl(`[...document.querySelector(${JSON.stringify(rootSelector)}).querySelectorAll("button,a,summary,label,option,[data-action]")]
      .find((el) => el.getClientRects().length > 0 && (el.textContent || "").includes(${JSON.stringify(text)}))`);

  async function setInputValue(selector, value) {
    const ok = await evalJson(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
    if (!ok) throw new Error(`input not found: ${selector}`);
  }

  /** Emulate a real viewport size; the shipped CSS media queries react to it. */
  const setViewport = (w, h) =>
    send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });

  /** Tear down this browser and report what actually got cleaned. */
  async function close() {
    try {
      await Promise.race([send("Browser.close"), sleep(2500)]);
    } catch {
      /* browser may already be gone */
    }
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    let exited = await waitForExit(proc, 5000);
    if (!exited) {
      forceKillOwnTree(proc.pid);
      exited = (await waitForExit(proc, 3000)) || !pidAlive(proc.pid);
    }
    const profileRemoved = await removeProfile(userDataDir);
    spawnedPids.delete(proc.pid);
    if (profileRemoved) spawnedProfiles.delete(userDataDir);
    return { pid: proc.pid, exited, profileRemoved, profileDir: userDataDir };
  }
  return {
    executable, pid: proc.pid, consoleErrors, failedRequests,
    evalJson, waitFor, clickEl, clickSelector, clickText, hoverEl, setInputValue, setViewport, close,
    goto: (url, navTimeoutMs) => navigate("Page.navigate", { url }, navTimeoutMs),
    reload: (navTimeoutMs) => navigate("Page.reload", { ignoreCache: true }, navTimeoutMs),
  };
}
