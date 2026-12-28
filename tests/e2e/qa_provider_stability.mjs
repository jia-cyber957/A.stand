/**
 * Local-only Edge + real daemon/router + built UI. The test mutates only the
 * fixture quota registry; every repaint is delivered via real SSE and HTTP GET.
 * Run with temporary .validation HOME/USERPROFILE and a restricted test PATH.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { launchBrowser, sleep } from "./cdp_helper.mjs";
const home = os.homedir();
if (!home.split(path.sep).includes(".validation") || process.env.HOME !== home ||
    process.env.QA_ALLOW_PAID !== "0") throw new Error("An isolated QA home is required");
const dataDir = path.join(home, "seat-test");
const bin = path.join(home, "bin");
const ids = ["amp", "qoder", "qoder-cn"];
function put(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof data === "string" ? data : JSON.stringify(data));
}
Object.assign(process.env, {
  ASTAND_DISABLE_AUTO_QUOTA: "1", ASTAND_DATA_DIR: dataDir,
  PATH: [bin, path.dirname(process.execPath), path.join(process.env.SystemRoot, "System32")].join(path.delimiter)
});
for (const cmd of ["amp", "qodercli", "qoderclicn"]) {
  put(path.join(bin, cmd + ".cmd"), "@echo off\r\necho 2.4.0\r\n");
}
put(path.join(home, ".local/share/amp/accounts.json"), {
  activeAccountId: "fixture", accounts: [{ id: "fixture", email: "example@example.invalid" }]
});
for (const id of ids.slice(1)) put(path.join(home, "." + id, ".auth", "user"), "fixture." + id);
put(path.join(dataDir, "cli-probe-cache.json"), {
  accounts: Object.fromEntries(ids.map(id => [id + "::default", { loggedIn: true, status: "ready" }])),
});
put(path.join(dataDir, "cli-models-cache.json"), {
  engines: Object.fromEntries(ids.map(id => [id, {
    models: [{ id: "cli:" + id + ":fixture", engine: id, isDefault: false, label: "Fixture" }]
  }]))
});
const { RelayStore } = await import("../../src/core/store.mjs");
const { RelayOrchestrator } = await import("../../src/core/orchestrator.mjs");
const { TelemetryLogger } = await import("../../src/core/telemetry.mjs");
const { ClientRegistry } = await import("../../src/core/clients.mjs");
const { PluginRegistry } = await import("../../src/core/plugins/index.mjs");
const { QuotaRegistry, officialQuotaTargets } = await import("../../src/core/quotas/registry.mjs");
const { quotaCacheKey } = await import("../../src/core/quotas/cache-store.mjs");
const { QuotaScheduler } = await import("../../src/core/quotas/scheduler.mjs");
const { createDaemonHttpServer } = await import("../../src/daemon/http-server.mjs");
const env = { ...process.env };
const store = new RelayStore(dataDir);
const telemetry = new TelemetryLogger(dataDir);
const orchestrator = new RelayOrchestrator(store, telemetry);
const clientRegistry = new ClientRegistry(store, dataDir);
const plugins = new PluginRegistry(dataDir, { doubaoStore: store, doubaoEnv: env });
const quotas = new QuotaRegistry({ context: { env, store, dataDir }, providers: {} });
const scheduler = new QuotaScheduler({ store, quotas, plugins, env, autoRefresh: false });
orchestrator.quotaScheduler = scheduler;
orchestrator.attachQuotaRegistry(quotas);
const targets = await officialQuotaTargets(store, env, home, t => ids.includes(t.provider));
assert.equal(targets.length, 3);
const seed = () => {
  for (const t of targets) {
    assert.equal(t.accountVerified, true, t.provider);
    const amount = t.provider === "qoder-cn" ? { remainingPercent: 70 } : { remaining: 2.5, unit: "USD" };
    assert.equal(quotas.save(t, { windows: [{ label: "Credits", ...amount }] }).usageKnown, true);
  }
};
seed();
const server = await createDaemonHttpServer({ store, telemetry, orchestrator, clientRegistry, plugins, quotas, port: 0,
  desktopHtmlPath: path.resolve(process.argv[2] || "dist/desktop.html") });
const url = "http://127.0.0.1:" + server.port;
let browser;
try {
  browser = await launchBrowser({ width: 1600, height: 1000 });
  await browser.goto(url + "/?uiToken=" + encodeURIComponent(server.uiToken));
  const nav = '[data-action="nav"][data-page="providers"]';
  await browser.waitFor("!!document.querySelector(" + JSON.stringify(nav) + ")", 20000);
  await browser.clickSelector(nav);
  await browser.waitFor('!!document.querySelector("[data-pv-node]")');
  await browser.evalJson(`(() => {
    window.seats = () => ${JSON.stringify(ids)}.map(id =>
      document.querySelector('[data-pv-node="card:' + id + '"]'));
    window.readSeats = () => seats().map(el => ({
      group: el?.parentElement.dataset.pvNode || null, amount: !!el?.querySelector(".pv-source-badge")
    }));
    return true;
  })()`);
  await browser.waitFor('readSeats().every(x => x.amount && x.group === "grid:signed-with-quota")', 14000);
  await sleep(300);
  await browser.evalJson(`(() => {
    window.anchors = seats().map(el => ({ el, group: el.parentElement, rect: el.getBoundingClientRect() }));
    window.fixed = () => seats().every((el, i) => {
      const old = anchors[i], box = el?.getBoundingClientRect();
      return old.el === el && old.group === el.parentElement && old.rect.x === box.x && old.rect.y === box.y;
    });
    return true;
  })()`);
  for (let i = 0; i < 3; i++) {
    for (const t of targets) quotas.discard(quotaCacheKey(t));
    server.broadcast("quotas_updated");
    await browser.waitFor("readSeats().every(x => !x.amount)");
    assert.equal(await browser.evalJson("fixed()"), true, "empty: same card, grid and coordinates");
    seed();
    server.broadcast("quotas_updated");
    await browser.waitFor("readSeats().every(x => x.amount)");
    assert.equal(await browser.evalJson("fixed()"), true, "restored: same card, grid and coordinates");
  }
  console.log("PASS Z1 Amp / Qoder / Qoder CN: 3 real SSE loss+refill cycles, same DOM seats and positions");
  const response = await fetch(url + "/api/cli-engines/qoder/accounts/default", {
    method: "DELETE", headers: { "X-Astand-UI-Token": server.uiToken }
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).unbound, true);
  await browser.waitFor('readSeats()[1].group === "grid:signed-out"');
  assert.equal(await browser.evalJson("readSeats()[1].amount"), false);
  assert.equal(await browser.evalJson("readSeats()[0].amount && readSeats()[2].amount"), true);
  assert.equal(browser.consoleErrors.length, 0);
  console.log("PASS Z2 Actual HTTP unbind moves Qoder only; 0 console errors");
} catch (error) {
  if (browser) console.log("seat states", await browser.evalJson("window.readSeats?.()").catch(() => null));
  console.error(error.message.replace(/uiToken=[^&\s]+/g, "redacted"), error.stack?.split("\n").slice(1, 4));
  process.exitCode = 1;
} finally {
  await browser?.close();
  scheduler.close();
  await server.close();
  await orchestrator.shutdown?.();
}
