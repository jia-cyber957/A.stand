/**
 * CLI platform HTTP surface checks.
 *
 * Extracted from `scripts/test-cli-platform.mjs` so the file stays within the line budget and
 * so this case no longer depends on the machine it runs on:
 *   - engine detection is injected as a fixture (no `--version` probes of the host's real CLIs),
 *   - the install-kind contract is asserted through `resolveInstallKind()` with explicit env
 *     fixtures instead of the ambient `ASTAND_*` variables of the host.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createDaemonHttpServer, resolveInstallKind } from "../src/daemon/http-server.mjs";
import { RelayStore } from "../src/core/store.mjs";

// Fixture engines: one npm-backed CLI (so it produces an update row) and one script-installed CLI.
const FIXTURE_ENGINES = {
  qoder: { id: "qoder", installed: true, version: "1.0.0" },
  kiro: { id: "kiro", installed: true, version: "3.6.2" },
};

const INSTALL_KIND_ENV_KEYS = ["ASTAND_DESKTOP_SUPERVISED", "ASTAND_TAURI_MANAGED", "ASTAND_INSTALL_KIND"];

function request(port, method, urlPath, { token = "", body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: urlPath,
        headers: {
          ...(token ? { "X-Astand-UI-Token": token } : {}),
          ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, json, text });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** Run a callback with the A.stand install-kind environment pinned to a fixture. */
async function withInstallKindEnv(env, fn) {
  const saved = new Map(INSTALL_KIND_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of INSTALL_KIND_ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export async function runCliHttpEndpointTest({ test }) {
  await test("install kind is derived from the fixture environment, never from the host", async () => {
    assert.equal(resolveInstallKind({}), "dev");
    assert.equal(resolveInstallKind({ ASTAND_DESKTOP_SUPERVISED: "0", ASTAND_INSTALL_KIND: "portable-zip" }), "dev");
    assert.equal(resolveInstallKind({ ASTAND_DESKTOP_SUPERVISED: "1", ASTAND_INSTALL_KIND: "portable-zip" }), "portable-zip");
    assert.equal(resolveInstallKind({ ASTAND_TAURI_MANAGED: "1", ASTAND_INSTALL_KIND: "standalone-zip" }), "standalone-zip");
    assert.equal(resolveInstallKind({ ASTAND_DESKTOP_SUPERVISED: "1", ASTAND_INSTALL_KIND: "nsis" }), "nsis");
    assert.equal(resolveInstallKind({ ASTAND_DESKTOP_SUPERVISED: "1", ASTAND_INSTALL_KIND: "unknown-edition" }), "dev");
  });

  await test("HTTP whitelist, account CRUD, login spec and update endpoints", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-http-cli-"));
    const store = new RelayStore(dir);
    const orchestrator = {
      store, // same RelayStore as HTTP handler; account hints inspect its whitelist
      subscribe: () => () => {},
      getDashboardState: async () => ({ settings: store.getPublicState(), engines: {}, cliAccounts: {}, cliInstalls: {} }),
      getPerfSummary: () => ({ total: 0 }),
      getJobDetail: () => ({ ok: false, error: "not found" }),
    };
    const clientRegistry = { subscribe: () => () => {}, listPublic: () => [] };
    let server;
    let detectCalls = 0;
    const originalFetch = global.fetch;
    global.fetch = async (url) => {
      const href = String(url);
      if (href.includes("api.github.com")) return { ok: true, json: async () => ({ tag_name: "v99.0.0" }) };
      return { ok: true, json: async () => ({ version: "7.7.7" }) };
    };
    try {
      await withInstallKindEnv({}, async () => {
        server = await createDaemonHttpServer({
          store,
          telemetry: { clear() {} },
          orchestrator,
          clientRegistry,
          port: 0,
          uiToken: "test-ui-token",
          desktopHtmlPath: path.join(dir, "desktop.html"),
          bridgeScript: path.join(dir, "bridge.mjs"),
          rulesFile: path.join(dir, "AGENTS.md"),
          skillsFile: path.join(dir, "SKILL.md"),
          version: "1.0.0",
          detectEngines: () => {
            detectCalls += 1;
            return FIXTURE_ENGINES;
          },
        });
        const token = server.uiToken;
        const port = server.port;

        const whitelist = await request(port, "POST", "/api/cli-engines/qoder/whitelist", {
          token,
          body: { modelIds: ["model-a", "model-a", "model-b"] },
        });
        assert.equal(whitelist.status, 200, whitelist.text);
        assert.deepEqual(whitelist.json.modelIds, ["model-a", "model-b"]);
        assert.deepEqual(whitelist.json.state.settings.cliModelWhitelist.qoder, ["model-a", "model-b"]);

        const created = await request(port, "POST", "/api/cli-engines/opencode/accounts", {
          token,
          body: { label: "Work account" },
        });
        assert.equal(created.status, 200, created.text);
        const profileId = created.json.profile.id;
        assert.equal(created.json.profiles.find((p) => p.id === profileId).label, "Work account");

        const listed = await request(port, "GET", "/api/cli-engines/opencode/accounts", { token });
        assert.equal(listed.status, 200, listed.text);
        assert.equal(listed.json.supportsMultiAccountIsolation, true);
        assert.equal(listed.json.profiles.length, 2);
        assert.ok(listed.json.account);
        assert.ok(!JSON.stringify(listed.json).match(/sk-[A-Za-z0-9_-]{8,}/));

        const patched = await request(port, "PATCH", `/api/cli-engines/opencode/accounts/${profileId}`, {
          token,
          body: { enabled: false, label: "Paused" },
        });
        assert.equal(patched.status, 200, patched.text);
        assert.equal(patched.json.profile.enabled, false);
        assert.equal(patched.json.profile.label, "Paused");

        const traversal = await request(port, "DELETE", "/api/cli-engines/opencode/accounts/..%2F..%2Fescape", { token });
        assert.ok(traversal.status >= 400, "path-like profile id must be rejected");

        const deleted = await request(port, "DELETE", `/api/cli-engines/opencode/accounts/${profileId}`, { token });
        assert.equal(deleted.status, 200, deleted.text);
        assert.equal(deleted.json.profiles.length, 1);

        const deleteDefault = await request(port, "DELETE", "/api/cli-engines/opencode/accounts/default", { token });
        assert.equal(deleteDefault.status, 200, deleteDefault.text);
        assert.equal(deleteDefault.json.unbound, true);
        assert.deepEqual(deleteDefault.json.profiles.map((profile) => profile.id), []);
        const afterUnbind = await request(port, "GET", "/api/cli-engines/opencode/accounts", { token });
        assert.equal(afterUnbind.status, 200, afterUnbind.text);
        assert.equal(afterUnbind.json.account, null);
        assert.deepEqual(afterUnbind.json.profiles, []);

        const disabledLogin = await request(port, "POST", "/api/cli-engines/opencode/login", {
          token,
          body: { profileId: "missing-profile", autoOpen: false },
        });
        assert.equal(disabledLogin.status, 400);

        const updates = await request(port, "GET", "/api/updates/check?force=1", { token });
        assert.equal(updates.status, 200, updates.text);
        assert.equal(updates.json.app.updateAvailable, true);
        assert.equal(updates.json.app.hasUpdate, true);
        assert.equal(updates.json.app.latestVersion, "v99.0.0");
        assert.deepEqual(updates.json.clis, updates.json.engines);
        assert.equal(updates.json.installKind, "dev");
        assert.equal(updates.json.canInstallUpdate, false);
        assert.ok(detectCalls > 0, "the injected detector must be used instead of a host-wide probe");
        // The update rows come from the fixture engines, not from whatever the host has installed.
        const qoder = updates.json.engines.find((engine) => engine.id === "qoder");
        assert.ok(qoder, "the fixture qoder engine must produce an update row");
        assert.equal(qoder.currentVersion, "1.0.0");
        assert.equal(qoder.latestVersion, "7.7.7");
        assert.equal(qoder.updateAvailable, true);
        assert.ok(!updates.json.engines.some((engine) => engine.id === "kiro"), "non-npm CLIs have no registry row");

        const updateStatus = await request(port, "GET", "/api/updates/status", { token });
        assert.deepEqual(updateStatus.json.installation, { phase: "idle", percent: 0 });
        const updateDenied = await request(port, "POST", "/api/updates/install", { token, body: { version: "v99.0.0" } });
        assert.equal(updateDenied.status, 409);

        const rejectedLink = await request(port, "POST", "/api/updates/open", {
          token,
          body: { url: "http://127.0.0.1:1234/file.exe" },
        });
        assert.equal(rejectedLink.status, 400);

        const cancelInstall = await request(port, "POST", "/api/cli-engines/qoder/install/cancel", { token });
        assert.equal(cancelInstall.status, 200);
        assert.equal(cancelInstall.json.cancelled, false);
      });
    } finally {
      global.fetch = originalFetch;
      try {
        await server?.close();
      } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
