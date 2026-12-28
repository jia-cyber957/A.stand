/**
 * Scenario: the sanitized diagnostic bundle and the isolated plugin install.
 *
 * Steps 10-11 of the v2 daemon end-to-end suite:
 *   10. sanitized diagnostic bundle export (secrets excluded + redacted)
 *   11. official quota targets and isolated plugin install / credentials / refresh
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { standaloneTestEnv } from "../../fixtures/daemon.mjs";
import { waitFor, withTimeout } from "../../fixtures/http.mjs";
import { STEP_TIMEOUT_MS } from "./context.mjs";

export async function runDiagnosticsAndPlugins(ctx) {
  console.log("\n=== 10. Sanitized diagnostic bundle export (secrets excluded + redacted)");
  const fixtureJobId = "job_diagfixture";
  const fakeApiKey = ["sk", "diag", "leak", "test"].join("-") + "-" + Date.now().toString(36);
  const fakeClientToken = ["ast", "client", "diag", "leak"].join("_") + "_" + Date.now().toString(36);
  const jobsDir = path.join(ctx.dataDir, "jobs");
  const outputsDir = path.join(ctx.dataDir, "outputs");
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.mkdirSync(outputsDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobsDir, `${fixtureJobId}.status.json`),
    JSON.stringify({
      jobId: fixtureJobId,
      role: "hephaestus",
      modelId: "diag-model",
      engine: "codex",
      status: "failed",
      error: `upstream rejected credential apiKey=${fakeApiKey}`,
      startedAt: Date.now() - 1000,
      finishedAt: Date.now(),
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(jobsDir, `${fixtureJobId}.log`),
    [
      `Authorization: Bearer ${fakeApiKey}`,
      JSON.stringify({ apiKey: fakeApiKey, clientToken: fakeClientToken }),
      "normal diagnostic line",
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(jobsDir, `${fixtureJobId}.checkpoint.json`),
    JSON.stringify({ jobId: fixtureJobId, secret: fakeClientToken, note: "checkpoint" }),
    "utf8"
  );
  fs.writeFileSync(path.join(outputsDir, `${fixtureJobId}.txt`), `output token=${fakeClientToken}\n`, "utf8");
  fs.appendFileSync(
    path.join(ctx.dataDir, "telemetry.jsonl"),
    JSON.stringify({ ts: new Date().toISOString(), jobId: fixtureJobId, cacheReported: false, usageSkipReason: "no-projection-record", secret: fakeApiKey }) + "\n",
    "utf8"
  );
  const settingsFile = path.join(ctx.dataDir, "settings.json");
  const settingsOnDisk = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  settingsOnDisk.apiKey = fakeApiKey;
  settingsOnDisk.nested = { apiKey: fakeApiKey, keep: "safe" };
  fs.writeFileSync(settingsFile, JSON.stringify(settingsOnDisk, null, 2), "utf8");

  const noAuthExport = await ctx.request("POST", "/api/diagnostics/export", { body: { reveal: false } });
  assert.equal(noAuthExport.status, 401, `diagnostics export must require UI token, got ${noAuthExport.status}`);
  const exportRes = await withTimeout(
    ctx.request("POST", "/api/diagnostics/export", {
      headers: ctx.uiHeaders(),
      body: { reveal: false, maxJobs: 5 },
      timeoutMs: 30_000,
    }),
    30_000,
    "diagnostics export"
  );
  assert.equal(exportRes.status, 200, `diagnostics export failed: ${exportRes.status} ${exportRes.text.slice(0, 400)}`);
  assert.equal(exportRes.json.ok, true);
  assert.match(exportRes.json.fileName, /^Astand_diag_\d{4}-\d{2}-\d{2}_\d{6}\.zip$/);
  assert.equal(exportRes.json.zipPath, path.join(ctx.dataDir, "diagnostics", exportRes.json.fileName));
  assert.ok(fs.existsSync(exportRes.json.zipPath), "diagnostics zip was not created");
  assert.ok(exportRes.json.sizeBytes > 0, "diagnostics zip is empty");
  assert.ok(exportRes.json.includedJobs >= 1, "fixture job was not included");

  const extractDir = path.join(ctx.dataDir, "diag-extract");
  try {
    extractZip(exportRes.json.zipPath, extractDir);
    const files = walkFiles(extractDir);
    const names = files.map((file) => path.relative(extractDir, file).split(path.sep).join("/"));
    assert.ok(names.some((name) => name.endsWith("SECRETS_EXCLUDED.txt")), "SECRETS_EXCLUDED.txt missing");
    assert.ok(names.some((name) => name.endsWith("00-DIAGNOSTIC-SUMMARY.md")), "00-DIAGNOSTIC-SUMMARY.md missing");
    assert.ok(names.some((name) => name.endsWith(`${fixtureJobId}.log`)), "recent job log missing");
    assert.ok(names.some((name) => name.endsWith(`${fixtureJobId}.status.json`)), "recent job status missing");
    assert.ok(names.some((name) => name.endsWith("daemon-events.jsonl")), "daemon-events.jsonl missing");
    assert.ok(!names.some((name) => name.endsWith(`outputs/${fixtureJobId}.txt`)), "private job conversation output must be excluded");

    const text = files
      .filter((file) => /\.(md|txt|json|jsonl|log)$/i.test(file))
      .map((file) => fs.readFileSync(file, "utf8"))
      .join("\n");
    assert.ok(!text.includes(fakeApiKey), "raw API key leaked into the diagnostic bundle");
    assert.ok(!text.includes(fakeClientToken), "raw client token leaked into the diagnostic bundle");
    assert.ok(!/Bearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{16,}/.test(text), "unredacted Bearer credential leaked");

    const exportedSettings = JSON.parse(fs.readFileSync(files.find((file) => file.endsWith("settings.json")), "utf8"));
    assert.equal(exportedSettings.apiKey, undefined, "settings.json apiKey was not stripped");
    assert.equal(exportedSettings.nested?.apiKey, undefined, "nested settings apiKey was not stripped");
    assert.equal(exportedSettings.nested?.keep, "safe", "unrelated settings were dropped");

    const summary = fs.readFileSync(files.find((file) => file.endsWith("00-DIAGNOSTIC-SUMMARY.md")), "utf8");
    assert.match(summary, /# A\.stand Diagnostic Bundle/);
    assert.match(summary, /Cache turns unreported: [1-9]/);
    assert.match(summary, /Last failed \/ errored jobs[\s\S]*job_diagfixture/, "failed job missing from summary");
    const notice = fs.readFileSync(files.find((file) => file.endsWith("SECRETS_EXCLUDED.txt")), "utf8");
    assert.match(notice, /secrets\.json/);
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
  console.log(`   ok: ${exportRes.json.fileName} (${exportRes.json.sizeBytes} bytes, jobs=${exportRes.json.includedJobs}) zero secret leakage`);

  console.log("\n=== 11. Official quota targets and isolated plugin install / credentials / refresh");
  const headers = ctx.uiHeaders();
  const route = (method, resource, body) => ctx.request(method, resource, { headers, body });
  const unauth = await ctx.request("GET", "/api/plugins");
  assert.equal(unauth.status, 401);
  const official = await route("GET", "/api/quotas");
  assert.equal(official.status, 200);
  assert.ok(official.json.official.some((item) => item.provider === "codex" && item.source === "official_rpc"));
  assert.deepEqual(official.json.plugins, []);

  const source = path.join(ctx.dataDir, "e2e-plugin-source");
  fs.mkdirSync(source);
  const id = "e2e-quota";
  fs.writeFileSync(path.join(source, "plugin.json"), JSON.stringify({
    id, name: "E2E quota", author: "Fixture", version: "1.0.0", entry: "index.mjs", license: "MIT",
    allowedDomains: [], credentials: [{ id: "token", label: "Fixture token" }],
  }));
  fs.writeFileSync(path.join(source, "index.mjs"), `export async function quota(host) {
  const token = await host.credentials.get("token");
  if (!token || typeof process !== "undefined") throw Error("Plugin isolation fixture failed");
  return { plan: token, windows: [{ label: "Test allowance", used: 1, limit: 4 }] };
}`);
  const preview = await route("POST", "/api/plugins/preview", { path: source });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.json.plugin.hasCode, true);
  assert.equal((await route("POST", "/api/plugins/install", { previewToken: preview.json.previewToken })).status, 400);
  const install = await route("POST", "/api/plugins/install", { previewToken: preview.json.previewToken, confirmed: true });
  assert.equal(install.status, 201, install.text);
  const fixture = "isolated-e2e-credential-value";
  assert.equal((await route("POST", `/api/plugins/${id}/credentials/token`, { value: fixture })).status, 200);
  assert.equal((await route("POST", `/api/plugins/${id}/enable`, { enabled: true })).status, 200);
  assert.equal((await route("POST", `/api/plugins/${id}/refresh`, {})).status, 202);
  let plugin;
  await waitFor(async () => {
    const result = await route("GET", "/api/plugins");
    assert.equal(result.status, 200, result.text);
    assert.ok(!result.text.includes(fixture));
    [plugin] = result.json.plugins;
    return plugin && !plugin.running;
  }, 8000, "bundled plugin run");
  assert.equal(plugin.status, "ok");
  assert.equal(plugin.snapshots[0].windows[0].remainingPercent, 75);
  assert.equal(plugin.snapshots[0].advisoryOnly, true);
  const combined = await route("GET", "/api/quotas");
  assert.equal(combined.json.plugins[0].source, "plugin");
  assert.ok(!combined.text.includes(fixture));
  assert.equal((await route("DELETE", `/api/plugins/${id}`)).status, 200);
  assert.deepEqual((await route("GET", "/api/plugins")).json.plugins, []);
  console.log("   ok: preview approval, bundled JS worker, scoped encrypted credentials, advisory quota and uninstall");
}

/** Extract a zip archive with the platform's own tooling. */
function extractZip(zipPath, destDir) {
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
  const result =
    process.platform === "win32"
      ? spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `$ErrorActionPreference='Stop'; try { Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory(${quote(zipPath)}, ${quote(destDir)}) } catch { Write-Error $_; exit 1 }`,
          ],
          { encoding: "utf8", env: standaloneTestEnv(), timeout: 20_000, windowsHide: true }
        )
      : spawnSync("unzip", ["-q", zipPath, "-d", destDir], { encoding: "utf8", timeout: 20_000 });
  assert.equal(result.status, 0, `zip extraction failed: ${result.stderr || result.error || "unknown error"}`);
}

/** Every file below `dir`. */
function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}
