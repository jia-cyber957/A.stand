// Windows black-box check of the built UI with a loopback daemon, headless Edge and synthetic auth metadata.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { forceCleanupAll, launchBrowser, sleep } from "./cdp_helper.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const staging = path.join(repo, ".validation");
fs.mkdirSync(staging, { recursive: true });
const root = fs.mkdtempSync(path.join(staging, "rename-e2e-"));
const home = path.join(root, "home");
const data = path.join(root, "data");
const tmp = path.join(root, "tmp");
const bin = path.join(root, "bin");
const local = path.join(home, "AppData", "Local");
const roaming = path.join(home, "AppData", "Roaming");
const fakeAuth = path.join(local, "CodeBuddyExtension", "Data", "Public", "auth");
for (const dir of [data, tmp, bin, fakeAuth, roaming]) fs.mkdirSync(dir, { recursive: true });
const system = process.env.SystemRoot || "C:\\Windows";
const edge = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles].filter(Boolean)
  .map(dir => path.join(dir, "Microsoft", "Edge", "Application", "msedge.exe")).find(fs.existsSync);
assert.ok(edge, "Headless Edge must be installed");
const machine = Object.fromEntries(["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ALLUSERSPROFILE", "SystemDrive", "PROCESSOR_ARCHITECTURE"].filter(key => process.env[key]).map(key => [key, process.env[key]]));
const env = {
  SystemRoot: system, WINDIR: system, ComSpec: path.join(system, "System32", "cmd.exe"), PATHEXT: ".COM;.EXE;.BAT;.CMD",
  PATH: [bin, path.dirname(process.execPath), path.join(system, "System32")].join(path.delimiter),
  HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local, TEMP: tmp, TMP: tmp,
  XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local", "share"),
  ASTAND_DISABLE_AUTO_QUOTA: "1", ASTAND_DESKTOP_SUPERVISED: "1",
  NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1",
  NO_PROXY: "127.0.0.1,localhost", QA_BROWSER_PATH: edge,
};
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, machine, env);
delete process.env.HTTP_PROXY;
delete process.env.HTTPS_PROXY;

fs.writeFileSync(path.join(bin, "codebuddy.cmd"), '@echo off\r\necho CodeBuddy 1.0.0-test\r\n');
fs.writeFileSync(path.join(fakeAuth, "synthetic.info"), JSON.stringify({ uid: "99881234", type: "plus" }));

let daemon;
let browser;
let base;
let token;
let socket;
let closed;
const q = JSON.stringify;
const rename = '[data-action="cd-rename-profile"][data-profile="default"]';
const input = '[data-cd-rename-input="default"]';
const endpoint = "/api/cli-engines/codebuddy/accounts/default";
const pageExpr = sel => `document.querySelector(${q(sel)})`;

async function request(subpath, options) {
  const res = await fetch(base + subpath, { ...options, headers: { "X-Astand-UI-Token": token }, signal: AbortSignal.timeout(6000) });
  assert.equal(res.status, 200, "local request " + subpath);
  return res.json();
}

async function openModal() {
  const show = '[data-action="cd-open"][data-engine="codebuddy"]';
  await browser.waitFor("!!" + pageExpr('[data-action="nav"][data-page="providers"]'), 10000);
  await browser.clickSelector('[data-action="nav"][data-page="providers"]');
  await browser.waitFor("!!" + pageExpr(show), 10000);
  await browser.clickSelector(show);
  await browser.waitFor("!!" + pageExpr(rename), 10000);
}
function countPatches() {
  return browser.evalJson(`performance.getEntriesByName(location.origin + ${q(endpoint)}).filter(entry => entry.initiatorType === "fetch").length`);
}

let requestId = 0;
async function press(key, virtualCode) {
  for (const type of ["keyDown", "keyUp"]) {
    const id = ++requestId;
    const matched = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.removeEventListener("message", callback); reject(new Error("CDP input timeout")); }, 5000);
      const callback = (evt) => {
        const reply = JSON.parse(evt.data);
        if (reply.id !== id) return;
        clearTimeout(timer);
        socket.removeEventListener("message", callback);
        if (reply.error) reject(new Error(reply.error.message));
        else resolve();
      };
      socket.addEventListener("message", callback);
    });
    socket.send(JSON.stringify({ id, method: "Input.dispatchKeyEvent", params: { type, key, code: key, windowsVirtualKeyCode: virtualCode } }));
    await matched;
  }
}

async function setRename(value) {
  await browser.clickSelector(rename);
  await browser.waitFor(`document.activeElement?.matches(${q(input)})`, 5000);
  await browser.setInputValue(input, value);
}
async function expectName(value) {
  await browser.waitFor(`${pageExpr(rename)}?.querySelector(".truncate")?.textContent === ${q(value)}`, 10000);
}
try {
  daemon = spawn(process.execPath, [path.join(repo, "dist", "daemon.mjs"), "--port", "0", "--data-dir", data, "--print-ready"], {
    cwd: root, env, stdio: ["pipe", "ignore", "pipe"], windowsHide: true,
  });
  closed = once(daemon, "exit");
  closed.catch(() => {});
  let daemonErr = "";
  daemon.stderr.on("data", chunk => { daemonErr = (daemonErr + String(chunk)).slice(-1200); });
  for (let i = 0; i < 120; i++) {
    if (daemon.exitCode !== null) throw new Error("Isolated daemon exited (" + daemon.exitCode + "): " + daemonErr);
    try {
      const ready = JSON.parse(fs.readFileSync(path.join(data, "daemon.json"), "utf8"));
      assert.equal(ready.pid, daemon.pid);
      assert.equal(ready.host, "127.0.0.1");
      assert.ok(ready.uiToken && ready.port);
      base = "http://127.0.0.1:" + ready.port;
      token = ready.uiToken;
      break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await sleep(125);
  }
  assert.ok(base, "daemon ready");
  assert.ok((await request("/api/state")).settings, "daemon responds over explicit loopback");
  browser = await launchBrowser();
  const profile = fs.readdirSync(tmp).find(name => name.startsWith("astand-qa-chrome-"));
  assert.ok(profile, "isolated browser profile");
  const port = Number(fs.readFileSync(path.join(tmp, profile, "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]);
  const pages = await (await fetch("http://127.0.0.1:" + port + "/json/list", { signal: AbortSignal.timeout(5000) })).json();
  const page = pages.find(target => target.type === "page");
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await Promise.race([once(socket, "open"), sleep(5000).then(() => { throw new Error("CDP open timeout"); })]);
  await browser.goto(base + "/?uiToken=" + encodeURIComponent(token));
  await openModal();

  await browser.clickSelector('[data-action="cd-open-add-profile"]');
  await browser.waitFor("!!" + pageExpr(".cli-detail-add-form"), 5000);
  assert.equal(await browser.evalJson(`!!${pageExpr('.cli-detail-add-form input, [data-cd-field="profileLabel"]')}`), false);
  assert.equal(await browser.evalJson(`!!${pageExpr('[data-action="cd-save-profile"]')}`), true);
  await browser.clickSelector('[data-action="cd-cancel-add-profile"]');
  console.log("PASS pre-login note removed; create-and-sign-in remains");
  assert.equal(await browser.evalJson(`${pageExpr(rename)}?.querySelector(".truncate")?.textContent.includes("99881234")`), false);

  assert.equal(await countPatches(), 0);
  await setRename("QA Enter Name");
  await press("Enter", 13);
  await expectName("QA Enter Name");
  await sleep(350);
  assert.equal(await countPatches(), 1);
  console.log("PASS Enter saves once; editor removal does not double-submit");

  await setRename("QA Discarded Name");
  await press("Escape", 27);
  await expectName("QA Enter Name");
  assert.equal(await countPatches(), 1);
  console.log("PASS Escape cancels and leaves the dialog open");

  await setRename("QA Blur Name");
  await browser.clickSelector(".modal-title");
  await expectName("QA Blur Name");
  await sleep(350);
  assert.equal(await countPatches(), 2);
  console.log("PASS real mouse blur saves once");

  await browser.reload();
  await openModal();
  await expectName("QA Blur Name");
  assert.equal((await request("/api/cli-engines/codebuddy/accounts")).account.note, "QA Blur Name");
  assert.deepEqual(browser.consoleErrors, []);
  assert.deepEqual(browser.failedRequests.map(r => r.status), []);
  console.log("PASS reload shows persisted name; no browser errors or failed requests");
} catch (error) {
  if (browser) {
    const snapshot = await browser.evalJson("({nav: !!document.querySelector('[data-page=providers]'), modal: !!document.querySelector('.modal'), proto: location.protocol, chromeError: document.querySelector('.error-code')?.textContent || '', errCount: document.querySelectorAll('.fatal').length})").catch(() => null);
    console.error(JSON.stringify({ snapshot, consoleErrors: browser.consoleErrors, statuses: browser.failedRequests.map(row => row.status) }));
  }
  throw error;
} finally {
  socket?.close();
  if (browser) {
    const cleanup = await browser.close();
    assert.ok(cleanup.exited && cleanup.profileRemoved, "owned browser and temp profile cleaned");
  } else await forceCleanupAll();
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    if (base) await request("/api/quit", { method: "POST" }).catch(() => {});
    const result = await Promise.race([closed, sleep(5000).then(() => null)]);
    if (result === null) { daemon.kill(); await closed; }
    else assert.deepEqual(result, [0, null]);
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}
