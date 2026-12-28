import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ClientRegistry } from "../src/core/clients.mjs";
import { compressArchive, exportSanitizedDiagnostics } from "../src/core/diagnostics.mjs";
import { runEnvironmentDoctor } from "../src/core/doctor.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-doctor-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function assertDoctor(report) {
  assert.equal(typeof report.ok, "boolean");
  assert.ok(["ok", "warn", "fail"].includes(report.status));
  assert.ok(Number.isFinite(Date.parse(report.generatedAt)));
  assert.equal(report.platform, process.platform);
  assert.equal(report.arch, process.arch);
  assert.equal(report.nodeVersion, process.version);
  assert.deepEqual(report.checks.map((check) => check.id), ["daemon", "clients", "roles", "engines"]);
  for (const { label, status, summary } of report.checks) {
    assert.ok(label && summary);
    assert.ok(["ok", "warn", "fail"].includes(status));
  }
}

test("Doctor reports read-only readiness with redacted details and a bounded deadline", async (t) => {
  const root = tempDir(t);
  const clientToken = "upstream-private-value";
  const apiKey = "api-credential-value";
  const cooldown = { reason: `password=${apiKey}` };
  const binary = path.join(root, process.platform === "win32" ? "cli.exe" : "cli");
  const api = { id: apiKey, mode: "api", baseUrl: "https://user:url-password@example.invalid/?token=query-token", apiKey };
  const cli = { id: "cli-model", mode: "cli", engine: "test-cli" };
  fs.writeFileSync(binary, "This Doctor fixture must never execute.", { mode: 0o700 });
  fs.writeFileSync(path.join(root, "clients.json"), JSON.stringify({
    clients: [{ status: "paused", enabled: false, token: clientToken }],
  }));
  const store = {
    dataDir: root,
    settings: { enabled: true, models: [api], customCliEngines: [
      { id: "test-cli", name: "Test CLI", command: binary, protocol: "headless", args: ["--token", clientToken] },
    ] },
    secrets: { clientTokens: { client: clientToken }, apiKeys: { channel: apiKey } },
    getRoleConfig: (role) => ({ queue: role === "oracle" ? [api] : [cli] }),
    getActiveCooldown: (id) => id === api.id ? cooldown : null,
  };
  const daemonInfo = { host: "127.0.0.1", port: 43210, startedAt: new Date(Date.now() - 12000).toISOString() };
  const before = fs.readdirSync(root);
  const report = await runEnvironmentDoctor({ store, daemonInfo, version: "doctor-test", timeoutMs: 1500 });
  assertDoctor(report);
  assert.equal(report.version, "doctor-test");
  assert.equal(report.ok, false);
  assert.deepEqual(fs.readdirSync(root), before);
  const [daemon, clients, roles, engines] = report.checks;
  assert.equal(daemon.details.pid, process.pid);
  assert.equal(daemon.details.port, 43210);
  assert.ok(daemon.details.uptimeSec >= 12);
  assert.equal(daemon.details.writable, true);
  assert.equal(clients.status, "warn");
  assert.deepEqual(clients.details, { total: 1, enabled: 0, paused: 1, connected: 0 });
  assert.deepEqual(roles.details.oracle, { configured: 1, resolved: 1, activeCooldowns: 1, exhausted: true });
  assert.equal(roles.details.hephaestus.exhausted, false);
  assert.deepEqual(engines.details.cli, [{ id: "test-cli", binaryFound: true, cachedStatus: null, activeCooldowns: 0 }]);
  assert.deepEqual(engines.details.apiChannels, [{
    id: "[REDACTED]", endpointConfigured: true, credentialsConfigured: true, activeCooldowns: 1, reachability: "unchecked",
  }]);
  for (const secret of [clientToken, apiKey, "url-password", "query-token"]) {
    assert.ok(!JSON.stringify(report).includes(secret));
  }

  const stat = fsp.stat;
  t.mock.method(fsp, "stat", (file, ...args) => file === root ? new Promise(() => {}) : stat(file, ...args));
  const start = performance.now();
  const bounded = await runEnvironmentDoctor({ store, timeoutMs: 25 });
  const elapsed = performance.now() - start;
  assert.match(bounded.checks[0].summary, /timed out/);
  assert.equal(bounded.checks[1].details.total, 1);
  assert.ok(elapsed >= 15 && elapsed < 1000, `Deadline took ${elapsed}ms`);
});

test("Daemon Doctor is token protected and works through the existing MCP action", async (t) => {
  const root = tempDir(t);
  const store = new RelayStore(root);
  const telemetry = new TelemetryLogger(root);
  const orchestrator = new RelayOrchestrator(store, telemetry);
  const clientRegistry = new ClientRegistry(store, root);
  const upstream = clientRegistry.create({ label: "Doctor integration client" });
  const uiToken = "doctor-http-private-token";
  const daemon = await createDaemonHttpServer({ store, telemetry, orchestrator, clientRegistry, uiToken, port: 0 });
  const client = new Client({ name: "doctor-test", version: "1.0.0" });
  try {
    const url = `http://${daemon.host}:${daemon.port}/api/doctor`;
    for (const headers of [{}, { "X-Astand-UI-Token": "invalid" }]) {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 401);
      await response.json();
    }
    const response = await fetch(url, { headers: { "X-Astand-UI-Token": uiToken }, signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    const report = await response.json();
    assertDoctor(report);
    assert.equal(report.checks[0].details.port, daemon.port);
    assert.equal(report.checks[1].details.enabled, 1);
    assert.ok(!JSON.stringify(report).includes(uiToken));

    const transport = new StreamableHTTPClientTransport(new URL(daemon.mcpUrl()), {
      requestInit: { headers: { Authorization: `Bearer ${upstream.token}` } },
    });
    await client.connect(transport, { timeout: 5000 });
    const result = await client.callTool({ name: "agent_relay_session", arguments: { action: "doctor" } }, undefined, { timeout: 5000 });
    assertDoctor(result.structuredContent);
    assert.match(result.content[0].text, /Environment Doctor/);
    assert.equal(result.structuredContent.checks[0].details.port, daemon.port);
    assert.equal(result.structuredContent.checks[1].details.connected, 1);
    assert.ok(!JSON.stringify(result).includes(upstream.token));

    const exported = await fetch(new URL("/api/diagnostics/export", url), {
      method: "POST",
      headers: { "X-Astand-UI-Token": uiToken, "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(8000),
    });
    assert.equal(exported.status, 200);
    const dir = extractBundle(t, root, await exported.json());
    const summary = fs.readFileSync(path.join(dir, "00-DIAGNOSTIC-SUMMARY.md"), "utf8");
    assert.match(summary, /## Environment Doctor[\s\S]*1 enabled, 1 marked connected/);
  } finally {
    await client.close();
    await daemon.close();
    await orchestrator.shutdown();
  }
});

function extractBundle(t, root, bundle) {
  if (!bundle.zipPath) {
    t.after(() => fs.rmSync(bundle.dirPath, { recursive: true, force: true }));
    return bundle.dirPath;
  }
  const output = path.join(root, "extracted");
  fs.mkdirSync(output, { recursive: true });
  const options = { timeout: 5000, windowsHide: true };
  if (process.platform === "win32") {
    execFileSync("tar.exe", ["-xf", bundle.zipPath, "-C", output], options);
  } else {
    execFileSync("unzip", ["-q", bundle.zipPath, "-d", output], options);
  }
  // The bundle keeps one top-level folder named after the archive, on every platform.
  const prefixed = path.join(output, path.basename(bundle.zipPath, ".zip"));
  return fs.existsSync(prefixed) && fs.statSync(prefixed).isDirectory() ? prefixed : output;
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

test("Diagnostic export keeps full bug evidence, removes private data, and caps only runaway logs", async (t) => {
  const root = tempDir(t);
  const write = (file, content) => fs.writeFileSync(path.join(root, file), content);
  const nestedSecrets = Object.fromEntries([
    "apiKey", "api_key", "clientToken", "client_token", "accessToken", "refreshToken", "authToken",
    "secret", "password", "authorization", "token",
  ].map((key, i) => [key, { value: `private-value-${i}` }]));
  const privateBody = "Private Skill or Template body";
  const knownSecret = "opaque-configured-key";
  const secretFields = { nested: [{ ...nestedSecrets, evidence: "preserved" }], message: `Bearer ${knownSecret}` };
  const cleanFields = { nested: [{ evidence: "preserved" }], message: "Bearer [REDACTED]" };
  write("settings.json", JSON.stringify(secretFields));
  write("extensions.json", JSON.stringify({ version: 1, items: ["skill", "template", "mcp"].map((kind) => ({
    id: kind, kind, name: "Example", enabled: true, roles: ["oracle"], content: privateBody,
    args: ["--api-key", "other-private-value", "preserved-arg"], envKeys: ["EXAMPLE_API_KEY"],
  })) }));
  const event = JSON.stringify({ type: "client_handshake", ...secretFields });
  const repeated = `\r\n\r\n${JSON.stringify({ type: "detail", payload: "n".repeat(8192) })}`.repeat(1050);
  const last = '\r\n{"type":"final-event","firstAfterCrash":true}';
  write("daemon-events.jsonl", event + repeated + last);
  write("job-perf.jsonl", JSON.stringify(secretFields) + "\n");
  fs.mkdirSync(path.join(root, "jobs"));
  fs.mkdirSync(path.join(root, "outputs"));
  const normalLog = "begin\r\n" + "Full log detail 中文\r\n".repeat(70000) + "end\r\n";
  const MiB = 1024 * 1024;
  const atLimitLog = "L".repeat(8 * MiB);
  const runaway = "H".repeat(2 * MiB) + "DROP_THIS_MIDDLE" + "T".repeat(6 * MiB);
  const job = (id, age, status = "completed", log = normalLog) => {
    write(`jobs/${id}.status.json`, JSON.stringify({ status, ...secretFields }));
    write(`jobs/${id}.checkpoint.json`, JSON.stringify({ checkpoint: id, ...secretFields }));
    write(`jobs/${id}.log`, log);
    write(`outputs/${id}.txt`, "Private user conversation output");
    const at = new Date(Date.now() - age * 60_000);
    for (const suffix of [".status.json", ".checkpoint.json", ".log"]) {
      fs.utimesSync(path.join(root, "jobs", id + suffix), at, at);
    }
  };
  job("latest", 1);
  job("runaway", 2, "completed", runaway);
  job("less-recent-success", 3);
  job("failed", 20, "failed", normalLog + `Authorization: Basic custom-basic-credential\r\nraw ${knownSecret}\r\n`);
  job("interrupted", 25, "interrupted", atLimitLog);

  const doctorReport = {
    status: "warn", generatedAt: new Date().toISOString(),
    checks: [{ id: "clients", label: "Upstream clients", status: "warn", summary: "No upstream clients registered." }],
  };
  const bundle = await exportSanitizedDiagnostics({ dataDir: root, doctorReport, maxJobs: 4, extraSecrets: [knownSecret] });
  assert.equal(bundle.includedJobs, 4);
  const dir = extractBundle(t, root, bundle);
  const read = (file) => fs.readFileSync(path.join(dir, file), "utf8");
  assert.ok(!fs.existsSync(path.join(dir, "outputs")));
  assert.ok(!fs.existsSync(path.join(dir, "jobs", "less-recent-success.status.json")));
  assert.deepEqual(JSON.parse(read("settings.json")), cleanFields);
  assert.deepEqual(JSON.parse(read("job-perf.jsonl")), cleanFields);
  const exportedExtensions = JSON.parse(read("extensions.json"));
  for (const item of exportedExtensions.items) {
    assert.equal(item.contentLength, privateBody.length);
    assert.equal(item.enabled, true);
    assert.deepEqual(item.roles, ["oracle"]);
    assert.deepEqual(item.envKeys, ["EXAMPLE_API_KEY"]);
    assert.deepEqual(item.args, ["--api-key", "[REDACTED]", "preserved-arg"]);
    assert.ok(!Object.hasOwn(item, "content"));
  }
  assert.ok(!read("extensions.json").includes(privateBody));
  assert.equal(read("daemon-events.jsonl"), JSON.stringify({ type: "client_handshake", ...cleanFields }) + repeated + last);
  for (const [id, status] of [["latest", "completed"], ["runaway", "completed"], ["failed", "failed"], ["interrupted", "interrupted"]]) {
    assert.deepEqual(JSON.parse(read(`jobs/${id}.status.json`)), { status, ...cleanFields });
    assert.deepEqual(JSON.parse(read(`jobs/${id}.checkpoint.json`)), { checkpoint: id, ...cleanFields });
  }
  assert.ok(read("jobs/latest.log") === normalLog, "Normal log bytes changed");
  assert.ok(read("jobs/failed.log") === normalLog + 'Authorization: "[REDACTED]"\r\nraw [REDACTED]\r\n');
  assert.ok(read("jobs/interrupted.log") === atLimitLog, "The 8 MiB log changed");
  const capped = read("jobs/runaway.log");
  assert.ok(capped.startsWith("H".repeat(2 * MiB) + "\n[TRUNCATED:"));
  assert.ok(capped.endsWith("]\n" + "T".repeat(6 * MiB)));
  assert.ok(!capped.includes("DROP_THIS_MIDDLE"));
  assert.match(read("00-DIAGNOSTIC-SUMMARY.md"), /## Environment Doctor\n- Overall: warn[^\n]+\n- \[warn\] Upstream clients/);
  assert.match(read("SECRETS_EXCLUDED.txt"), /outputs\/\*\.txt.*skill\/template bodies/);
});

test("Diagnostic bundle export writes a self-contained archive for non-ASCII paths", async (t) => {
  const root = tempDir(t);
  const secret = ["sk", "export", "archive", "secret"].join("-");
  fs.writeFileSync(path.join(root, "settings.json"), JSON.stringify({ apiKey: secret, keep: "safe" }), "utf8");
  fs.mkdirSync(path.join(root, "jobs"));
  fs.writeFileSync(path.join(root, "jobs", "任务-中文.log"), "日志 中文 内容\n".repeat(20), "utf8");
  fs.writeFileSync(path.join(root, "jobs", "job_ascii.status.json"), JSON.stringify({ status: "failed" }), "utf8");

  const bundle = await exportSanitizedDiagnostics({ dataDir: root, maxJobs: 5 });
  assert.ok(bundle.zipPath && fs.existsSync(bundle.zipPath), "the archive must exist on disk");
  assert.ok(bundle.sizeBytes > 0, "the archive must not be empty");

  const dir = extractBundle(t, root, bundle);
  const files = walkFiles(dir);
  const names = files.map((file) => path.relative(dir, file).split(path.sep).join("/"));
  assert.ok(names.includes("00-DIAGNOSTIC-SUMMARY.md"), "the summary must be inside the archive");
  assert.ok(names.includes("jobs/任务-中文.log"), "non-ASCII entry names must survive the archive");
  const text = files
    .filter((file) => /\.(md|txt|json|jsonl|log)$/i.test(file))
    .map((file) => fs.readFileSync(file, "utf8"))
    .join("\n");
  assert.ok(!text.includes(secret), "secrets must stay redacted inside the archive");
});

test("Archiver failures report a redacted, length-limited summary instead of an empty message", async (t) => {
  const root = tempDir(t);
  const secret = ["sk", "archive", "failure", "secret"].join("-");
  let attempts = 0;
  await assert.rejects(
    () => compressArchive({
      // A missing staging directory makes the built-in writer fail, so the external archiver runs.
      stageDir: path.join(root, "missing-stage"),
      zipPath: path.join(root, "bundle.zip"),
      runExternal: async () => {
        attempts += 1;
        return {
          code: 1,
          stdout: "",
          stderr: `Compress-Archive: cannot archive path apiKey=${secret} ` + "x".repeat(4000),
        };
      },
    }),
    (err) => {
      assert.match(err.message, /^Compress-Archive failed: /);
      assert.ok(err.message.length <= 560, `the failure summary must be length limited (${err.message.length})`);
      assert.ok(err.message.includes("Compress-Archive"), "the archiver output must be surfaced");
      assert.ok(!err.message.includes(secret), "secrets must be redacted in the failure summary");
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );
  assert.equal(attempts, 1, "a hard archiver failure must not be retried forever");
});

test("External archiver retries a transient lock and then succeeds", async (t) => {
  const root = tempDir(t);
  const zipPath = path.join(root, "bundle.zip");
  let attempts = 0;
  const result = await compressArchive({
    stageDir: path.join(root, "missing-stage"),
    zipPath,
    runExternal: async () => {
      attempts += 1;
      if (attempts === 1) {
        return { code: -1, stdout: "", stderr: "", error: Object.assign(new Error("spawn failed"), { code: "EPERM" }) };
      }
      fs.writeFileSync(zipPath, "PK-fixture");
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(attempts, 2, "a transient lock must be retried once");
  assert.equal(result.ok, true);
  assert.ok(result.bytes > 0);
});

test("Built-in archiver is the primary path and needs no external process", async (t) => {
  const root = tempDir(t);
  const stage = path.join(root, "stage");
  fs.mkdirSync(stage);
  fs.writeFileSync(path.join(stage, "note.txt"), "content", "utf8");
  const zipPath = path.join(root, "bundle.zip");
  let externalCalls = 0;
  const result = await compressArchive({
    stageDir: stage,
    zipPath,
    runExternal: async () => {
      externalCalls += 1;
      return { code: 1, stdout: "", stderr: "must not be used" };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.compressor, "node");
  assert.equal(externalCalls, 0, "no external archiver may run when the built-in writer succeeds");
  assert.ok(fs.existsSync(zipPath));
});
