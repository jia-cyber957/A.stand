/**
 * Pool A black-box QA — real daemon + real headless browser, zero paid API calls.
 *
 * Every assertion is a black-box observation of the shipped UI: real HTTP against a
 * throwaway daemon on an ephemeral port, real CDP mouse input, real reload() persistence
 * checks. No request interception, no mocked API, no relaxed thresholds.
 * Modules 1–3 live in qa_pool_a_roles.mjs, 5–7 in qa_pool_a_ext.mjs and 8–12 in qa_pool_a_v2.mjs; they all
 * receive the same primitives through `ctx`.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { forceCleanupAll, launchBrowser, pidAlive, sleep } from "./cdp_helper.mjs";
import { module5and6, module7 } from "./qa_pool_a_ext.mjs";
import { MASTER, module1, module2, module3 } from "./qa_pool_a_roles.mjs";
import { module8to12 } from "./qa_pool_a_v2.mjs";
import { module13 } from "./qa_pool_a_wave2.mjs";

const ALLOW_PAID = process.env.QA_ALLOW_PAID === "1";
if (ALLOW_PAID) throw new Error("qa_pool_a is a zero-cost suite: leave QA_ALLOW_PAID unset.");
const WATCHDOG_MS = Number(process.env.QA_WATCHDOG_MS || 180_000);
// The re-exec runs the WHOLE suite, whose own watchdog is WATCHDOG_MS. A fixed 30s outer
// timeout killed the entire package on Node < 22 before the inner watchdog could ever fire.
const REEXEC_TIMEOUT_MS = Math.max(WATCHDOG_MS + 30_000, 60_000);
// Node < 22 has no global WebSocket; re-exec once with the experimental flag instead of failing.
if (typeof WebSocket === "undefined" && process.env.QA_REEXEC !== "1") {
  const again = spawnSync(process.execPath, ["--experimental-websocket", ...process.argv.slice(1)], {
    stdio: "inherit",
    timeout: REEXEC_TIMEOUT_MS,
    env: { ...process.env, QA_REEXEC: "1" },
  });
  if (again.error?.code === "ETIMEDOUT") throw new Error(`qa_pool_a re-exec timed out after ${REEXEC_TIMEOUT_MS}ms`);
  process.exit(again.status ?? 1);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DAEMON = path.join(ROOT, "dist", "daemon.mjs");
if (!fs.existsSync(DAEMON)) throw new Error(`missing ${DAEMON}; run \`node scripts/build.mjs\` first`);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astand-qa-pool-a-"));
const paths = {
  dataDir: path.join(tmpRoot, "data"),
  skillsRoot: path.join(tmpRoot, "skills"),
  projA: path.join(tmpRoot, "qa-proj-alpha"),
  projB: path.join(tmpRoot, "qa-proj-beta"),
  projW: path.join(tmpRoot, "qa-worktree-origin"),
  pidFile: path.join(tmpRoot, "fake-cli.pids"),
  fakeHome: path.join(tmpRoot, "fakeHome"),
  fakeBin: path.join(tmpRoot, "fakeBin"),
};
const STATE_READY = `(() => { const el = document.querySelector('${MASTER}'); return !!el && !el.disabled; })()`;

// The daemon must not see this machine's real CLI installs, home directory or API keys: a single
// outbound call or real config read would invalidate the whole zero-cost/zero-outbound claim.
const STRIPPED_ENV = [
  "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "ANTHROPIC_API_KEY", "GH_TOKEN", "GITHUB_TOKEN",
  "ARKCLI_PROFILE", "CODEARTS_CLI_AK", "CODEARTS_CLI_SK", "JUNIE_API_KEY", "JUNIE_AUTH_TOKEN",
];

/** A zero-network `agy` stub, so the QA suite can assert the CLI tile deterministically. */
function writeIsolatedFixtures() {
  for (const dir of ["AppData/Roaming", "AppData/Local", ".config", ".local/share", ".codex", ".dsh", ".gemini", ".qwen", ".agy"]) {
    fs.mkdirSync(path.join(paths.fakeHome, dir), { recursive: true });
  }
  // A fake but well-formed agy OAuth file makes the offline stub look signed in, so the
  // provider card exposes its real detail entry point instead of only a sign-in CTA.
  fs.writeFileSync(path.join(paths.fakeHome, ".agy", "auth.json"), JSON.stringify({
    access_token: "qa-agy-access-token", refresh_token: "qa-agy-refresh-token",
    email: "qa-agy@example.com", expiry: new Date(Date.now() + 86400_000).toISOString(),
  }), "utf8");
  fs.mkdirSync(paths.fakeBin, { recursive: true });
  const writeStub = (name, body) => {
    const script = path.join(paths.fakeBin, `${name}.cjs`);
    fs.writeFileSync(script, body, "utf8");
    if (process.platform === "win32") {
      fs.writeFileSync(path.join(paths.fakeBin, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
    } else {
      const command = path.join(paths.fakeBin, name);
      fs.writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, "utf8");
      fs.chmodSync(command, 0o700);
    }
  };
  // `agy` doubles as the module-8 version tile and the module-13 dual-window quota probe.
  writeStub("agy", `
const args = process.argv.slice(2);
const version = "agy 1.5.1-qa";
if (args.includes("--version") || args.includes("-v")) { process.stdout.write(version + "\\n"); process.exit(0); }
if (args.some((a) => String(a).includes("/usage"))) {
  const now = Date.now();
  process.stdout.write(JSON.stringify({
    usage: { total_tokens: 0 },
    command: { data: { groups: [
      { label: "5h", buckets: [{ label: "5h", remaining_fraction: 0.82, reset_time: new Date(now + 3 * 3600e3).toISOString() }] },
      { label: "Weekly", buckets: [{ label: "Weekly", remaining_fraction: 0.64, reset_time: new Date(now + 5 * 86400e3).toISOString() }] },
    ] } },
  }));
  process.exit(0);
}
process.stdout.write(version + "\\n");
`);
  // Single real percentage window -> single_ring.
  writeStub("grok", `
const args = process.argv.slice(2);
if (args.includes("usage")) {
  process.stdout.write(JSON.stringify({ plan: "QA Plan", usedPercent: 40, resetsAt: new Date(Date.now() + 2 * 3600e3).toISOString() }));
  process.exit(0);
}
process.stdout.write("grok 1.0.0-qa\\n");
`);
  // Balance with no total limit -> value_only (never a fake ring).
  writeStub("amp", `
const args = process.argv.slice(2);
if (args.includes("usage")) {
  process.stdout.write("Signed in as qa@example.com\\nIndividual credits: $42.80 remaining\\n");
  process.exit(0);
}
process.stdout.write("amp 1.0.0-qa\\n");
`);
  // Installed npm-backed CLI: feeds the update modal row without any registry access.
  writeStub("codex", `
const args = process.argv.slice(2);
if (args.includes("--version")) process.stdout.write("codex-cli 0.0.0-qa\\n");
else if (args.includes("login")) process.stdout.write("Open https://example.com/qa-codex-login to continue\\n");
else process.exit(0);
`);
}

function isolatedDaemonEnv() {
  const home = paths.fakeHome;
  const env = { ...process.env };
  for (const key of [...STRIPPED_ENV, "ASTAND_DESKTOP_SUPERVISED", "ASTAND_INSTALL_KIND", "ASTAND_DATA_DIR", "ASTAND_PORT",
    "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "CODEX_HOME", "DSH_HOME",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "GEMINI_CLI_HOME", "QWEN_CODE_HOME", "PATH", "Path"]) {
    delete env[key];
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    CODEX_HOME: path.join(home, ".codex"),
    DSH_HOME: path.join(home, ".dsh"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    GEMINI_CLI_HOME: path.join(home, ".gemini"),
    QWEN_CODE_HOME: path.join(home, ".qwen"),
    HTTP_PROXY: "http://127.0.0.1:1",
    HTTPS_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "127.0.0.1,localhost",
    http_proxy: "http://127.0.0.1:1",
    https_proxy: "http://127.0.0.1:1",
    no_proxy: "127.0.0.1,localhost",
    // Node 24 fetch ignores proxy env vars unless this is set; the dead proxy guarantees the
    // update check can never reach GitHub/npm during the zero-outbound QA run.
    NODE_USE_ENV_PROXY: "1",
  });
  const systemRoot = process.env.SystemRoot || process.env.windir || "";
  const dirs = [paths.fakeBin, path.dirname(process.execPath)];
  if (process.platform === "win32") {
    // cmd.exe / taskkill must stay reachable; every real user CLI install path stays excluded.
    if (systemRoot) dirs.push(path.join(systemRoot, "System32"), path.join(systemRoot, "WindowsPowerShell", "v1.0"));
  } else {
    dirs.push("/usr/bin", "/bin");
  }
  env.PATH = dirs.filter(Boolean).join(path.delimiter);
  return env;
}

/* ------------------------------------------------------------------ daemon / http */

const ledger = [];
const failures = [];
let browser = null;
let daemon = null;
let base = "";
let uiToken = "";
let tornDown = false;
let report = null;

function check(id, title, ok, detail = "") {
  const line = `${id} ${title}${detail ? ` — ${detail}` : ""}`;
  if (ok) {
    ledger.push(line);
    console.log(`PASS ${line}`);
    return;
  }
  failures.push(line);
  console.log(`FAIL ${line}`);
  throw new Error(`QA assertion failed: ${line}`);
}

/* ------------------------------------------------------------------ daemon / http */

async function startDaemon() {
  writeIsolatedFixtures();
  daemon = spawn(process.execPath, [DAEMON, "--port", "0", "--data-dir", paths.dataDir, "--print-ready"], {
    env: isolatedDaemonEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let log = "";
  daemon.stdout.on("data", (chunk) => { log += chunk; });
  daemon.stderr.on("data", (chunk) => { log += chunk; });
  const file = path.join(paths.dataDir, "daemon.json");
  for (let i = 0; i < 240; i++) {
    if (fs.existsSync(file)) {
      const info = JSON.parse(fs.readFileSync(file, "utf8"));
      if (info?.port && info?.uiToken) {
        base = `http://127.0.0.1:${info.port}`;
        uiToken = info.uiToken;
        return;
      }
    }
    if (daemon.exitCode !== null) break;
    await sleep(150);
  }
  throw new Error(`daemon failed to start:\n${log.slice(-1200)}`);
}

async function api(urlPath, { method = "GET", body } = {}) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: {
      Accept: "application/json",
      "X-Astand-UI-Token": uiToken,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${urlPath} -> ${res.status} ${data?.error || ""}`);
  return data;
}

/** Streamable-HTTP MCP round trip for one `agent_relay_ask` call. */
async function mcpAsk(token, args) {
  const post = async (payload, sessionId) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2025-06-18",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`mcp ${payload.method} -> ${res.status} ${text.slice(0, 300)}`);
    return { sessionId: res.headers.get("mcp-session-id") || sessionId, text };
  };
  const init = await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "qa-pool-a", version: "1.0.0" } },
  });
  await post({ jsonrpc: "2.0", method: "notifications/initialized" }, init.sessionId);
  const call = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agent_relay_ask", arguments: args } }, init.sessionId);
  const sse = call.text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).pop();
  const rpc = JSON.parse(sse || call.text);
  if (rpc.error) throw new Error(`mcp tools/call error: ${JSON.stringify(rpc.error)}`);
  return rpc.result;
}

/* ------------------------------------------------------------------ browser glue */

const j = (expr) => browser.evalJson(expr);
const reload = async () => {
  await browser.reload();
  await browser.waitFor(STATE_READY, 20_000);
};
/** waitFor wrapper that reports the live modal text when a close-wait times out. */
const waitClosed = async (expr, waitMs, label) => {
  try {
    await browser.waitFor(expr, waitMs);
  } catch (err) {
    const dom = await j(`(document.querySelector('.modal')?.innerText || 'no modal').slice(0, 400)`);
    throw new Error(`${label}: ${err.message} | modal=${JSON.stringify(dom)}`);
  }
};
const openPage = async (page, readyExpr) => {
  await browser.clickSelector(`[data-action="nav"][data-page="${page}"]`);
  await browser.waitFor(readyExpr, 10_000);
};
const percentValues = () => j(`[...document.querySelectorAll('.kpi-value, .tag.green.nums')]
  .map((e) => e.textContent.trim()).filter((t) => t.includes('%')).map((t) => Number.parseFloat(t))`);
const theme = () => j(`document.documentElement.dataset.theme`);
/** Theme cycling re-renders the shell, which can swallow a click; retry until it really flips. */
const cycleTheme = async () => {
  const before = await theme();
  for (let i = 0; i < 4; i++) {
    if ((await theme()) !== before) return before;
    await browser.clickSelector('[data-action="cycle-theme"]');
    await sleep(400);
  }
  await browser.waitFor(`document.documentElement.dataset.theme !== ${JSON.stringify(before)}`, 5000);
  return before;
};

/* ------------------------------------------------------------------ module 4 */

async function module4() {
  await openPage("observability", `!!document.querySelector('.kpi-grid')`);
  const pcts = await percentValues();
  check("M4.1", "观测页无 >100% 异常值", pcts.every((v) => Number.isFinite(v) && v <= 100), JSON.stringify(pcts));
  const bad = await j(`document.querySelector('.content').textContent.match(/NaN|undefined|Infinity/g)`);
  check("M4.2", "页面无 NaN / undefined / Infinity 异常文案", bad === null, String(bad));

  const t0 = await theme();
  await cycleTheme();
  const t1 = await theme();
  await cycleTheme();
  const t2 = await theme();
  check("M4.3", "明暗主题切换生效且无控制台报错", t0 !== t1 && browser.consoleErrors.length === 0, `${t0} → ${t1} → ${t2}`);
}

/* ------------------------------------------------------------------ teardown / main */

async function teardown() {
  if (tornDown) return report;
  tornDown = true;
  report = { browser: null, daemonPid: null, sleeperPids: [], pids: [], profiles: [], notes: [] };
  try {
    if (browser) report.browser = await browser.close();
  } catch (err) {
    report.notes.push(`browser.close threw: ${err.message}`);
  }
  // Catches a browser that was spawned but never made it out of launchBrowser().
  const forced = await forceCleanupAll();
  report.pids.push(...forced.pids);
  report.profiles.push(...forced.profiles);

  report.daemonPid = daemon?.pid ?? null;
  const daemonAlive = Boolean(daemon && daemon.exitCode === null);
  if (daemonAlive) {
    try {
      if (process.platform === "win32") {
        // `/T` reaps the daemon AND every CLI descendant while the tree is still identifiable.
        // Killing only the parent would leave headless CLI children orphaned on Windows.
        spawnSync("taskkill", ["/PID", String(daemon.pid), "/T", "/F"], {
          stdio: "ignore", windowsHide: true, timeout: 15_000,
        });
      } else {
        daemon.kill("SIGTERM");
      }
    } catch {
      /* fall through to the SIGKILL fallback below */
    }
    for (let i = 0; i < 20 && daemon.exitCode === null; i++) await sleep(150);
    if (daemon.exitCode === null) {
      try {
        process.kill(daemon.pid, "SIGKILL");
      } catch {
        /* ignore */
      }
    }
  }
  for (let i = 0; i < 20 && report.daemonPid && pidAlive(report.daemonPid); i++) await sleep(150);

  let pids = [];
  try {
    pids = fs.readFileSync(paths.pidFile, "utf8").split(/\s+/).filter(Boolean);
  } catch {
    /* no sleeper was spawned */
  }
  for (const raw of pids) {
    if (!/^\d+$/.test(raw)) continue;
    report.sleeperPids.push(Number(raw));
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", raw, "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 5000 });
    else {
      try {
        process.kill(Number(raw), "SIGKILL");
      } catch {
        /* ignore */
      }
    }
  }
  for (let i = 0; i < 20 && report.sleeperPids.some(pidAlive); i++) await sleep(150);

  for (let i = 0; i < 8; i++) {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* retry */
    }
    if (!fs.existsSync(tmpRoot)) break;
    await sleep(250);
  }
  return report;
}

/** Hard proof that nothing this suite started or created survived the run. */
function verifyCleanup(rep) {
  const problems = [...rep.notes];
  const b = rep.browser;
  if (b) {
    if (!b.exited || pidAlive(b.pid)) problems.push(`browser pid ${b.pid} did not exit`);
    if (fs.existsSync(b.profileDir)) problems.push(`browser profile left behind: ${b.profileDir}`);
  }
  for (const pid of rep.pids) if (pidAlive(pid)) problems.push(`spawned browser pid ${pid} still alive`);
  for (const dir of rep.profiles) if (fs.existsSync(dir)) problems.push(`browser profile left behind: ${dir}`);
  if (rep.daemonPid && pidAlive(rep.daemonPid)) problems.push(`daemon pid ${rep.daemonPid} still alive`);
  for (const pid of rep.sleeperPids) if (pidAlive(pid)) problems.push(`job engine pid ${pid} still alive`);
  for (const [label, target] of [["dataDir", paths.dataDir], ["skillsRoot", paths.skillsRoot], ["tmpRoot", tmpRoot]]) {
    if (fs.existsSync(target)) problems.push(`${label} not removed: ${target}`);
  }
  return problems;
}

const watchdog = setTimeout(() => {
  console.error(`QA watchdog fired after ${WATCHDOG_MS}ms`);
  teardown().finally(() => process.exit(3));
}, WATCHDOG_MS);

const ctx = () => ({ browser, j, reload, openPage, check, api, mcpAsk, percentValues, cycleTheme, waitClosed, paths, sleep, base, uiToken });
const MODULES = [module1, module2, module3, module4, (c) => module5and6(c), (c) => module7(c), (c) => module8to12(c), (c) => module13(c)];
try {
  await startDaemon();
  browser = await launchBrowser({ width: 1600, height: 1000 });
  await browser.goto(`${base}/?uiToken=${encodeURIComponent(uiToken)}`);
  await browser.waitFor(STATE_READY, 20_000);
  for (const run of MODULES) {
    try {
      // Diagnostics only: a failed module can leave a modal open and cascade into the next one.
      if (process.env.QA_SOFT === "1" && (await j(`!!document.querySelector('.modal')`))) {
        await browser.clickSelector('[data-action="close-modal"]');
        await sleep(300);
      }
      await run(ctx());
    } catch (err) {
      if (process.env.QA_SOFT !== "1") throw err;
      failures.push(`${run.name} threw: ${err.message}`);
      console.log(`FAIL ${run.name} threw — ${err.message}`);
    }
  }
  check("Z.1", "浏览器控制台零报错（exception + console.error）", browser.consoleErrors.length === 0, JSON.stringify(browser.consoleErrors).slice(0, 500));
  check("Z.2", "零失败请求（HTTP >= 400）", browser.failedRequests.length === 0, JSON.stringify(browser.failedRequests).slice(0, 500));
  if (failures.length) throw new Error(`QA soft-mode failures: ${failures.length}`);
  // Cleanup must be proven clean BEFORE the all-passed marker is printed.
  const rep = await teardown();
  const problems = verifyCleanup(rep);
  check("Z.3", "自 spawn 进程与临时目录零残留", problems.length === 0,
    problems.join(" | ") || JSON.stringify({ browserPid: rep.browser?.pid, daemonPid: rep.daemonPid, sleepers: rep.sleeperPids.length }));
  clearTimeout(watchdog);
  console.log(`\n=== QA Pool A: ${ledger.length}/${ledger.length} PASSED ===`);
  console.log("QA_POOL_A_ALL_PASSED");
} catch (err) {
  clearTimeout(watchdog);
  console.error(`\nQA_POOL_A_FAILED: ${err?.stack || err}`);
  console.error(`browser consoleErrors=${JSON.stringify(browser?.consoleErrors || [])}`);
  console.error(`browser failedRequests=${JSON.stringify(browser?.failedRequests || [])}`);
  process.exitCode = 1;
} finally {
  await teardown();
}
