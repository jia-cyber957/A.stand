/**
 * Scenario: the desktop updater's CI manifest verification.
 *
 * The updater must verify the release manifest signature and the SHA-256
 * checksum, refuse any redirect to a non-official host, and serialise the
 * native handoff behind the drain gate.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createDesktopUpdater } from "../../../src/daemon/http-server.mjs";
import { writeReleaseManifest } from "../../../scripts/package-desktop.mjs";

test("updater verifies CI manifest and SHA-256, serializes handoff, and rejects external redirects", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-update-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const payload = Buffer.from("sample installer bytes");
  const name = "A.stand-win-x64-setup.exe";
  const version = "v2.1.0";
  const repository = "jia-cyber957/A.stand";
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicDer = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  fs.writeFileSync(path.join(dir, name), payload);
  await writeReleaseManifest(dir, {
    tag: version, repository, publicKey: publicDer,
    signingKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  });
  const manifest = fs.readFileSync(path.join(dir, "latest.json"));
  const signature = fs.readFileSync(path.join(dir, "latest.json.sig"));
  const sha256 = crypto.createHash("sha256").update(payload).digest("hex");
  assert.equal(fs.readFileSync(path.join(dir, "SHASUMS256.txt"), "utf8"), `${sha256}  ${name}\n`);
  let attempt = "redirect";
  const fetch = t.mock.method(globalThis, "fetch", async (value, options) => {
    const url = new URL(value);
    assert.equal(options.redirect, "manual");
    if (url.pathname.endsWith("/latest.json")) {
      if (attempt === "redirect") return Response.redirect("https://example.com/latest.json");
      return new Response(manifest);
    }
    if (url.pathname.endsWith("/latest.json.sig")) {
      return new Response(attempt === "signature" ? Buffer.alloc(64) : signature);
    }
    assert.equal(url.hostname, "github.com");
    assert.equal(url.pathname, `/${repository}/releases/download/${version}/${name}`);
    return new Response(attempt === "sha256" ? Buffer.alloc(payload.length) : payload);
  });
  let drained;
  let handedOff;
  const gate = new Promise((resolve) => { drained = resolve; });
  let rejectHandoff = true;
  const updater = createDesktopUpdater({
    publicKey: publicDer, currentVersion: "2.0.0", platformKey: "win-x64", tempDir: dir,
    drain: () => gate,
    handoff: async (data) => {
      if (rejectHandoff) throw new Error("Native handoff rejected");
      handedOff = data;
    },
  });
  const waitFor = async (predicate) => {
    for (let i = 0; i < 250; i++) {
      if (predicate()) return;
      await delay(10);
    }
    assert.fail(`Unexpected state ${JSON.stringify(updater.status())}`);
  };
  for (const [mode, error] of [["redirect", /official release hosts/], ["signature", /signature is invalid/], ["sha256", /SHA-256/]]) {
    attempt = mode;
    assert.equal(updater.start(version), true);
    assert.equal(updater.status().phase, "downloading");
    assert.equal(updater.start(version), false);
    await waitFor(() => updater.status().phase === "failed");
    assert.match(updater.status().error, error);
    assert.equal(handedOff, undefined);
    assert.ok(!fs.readdirSync(dir).some((file) => file.startsWith("astand-update-")));
  }
  attempt = "ok";
  assert.equal(updater.start(version), true);
  await waitFor(() => updater.status().phase === "ready_to_restart");
  assert.equal(updater.start(version), false);
  assert.equal(handedOff, undefined);
  drained();
  await waitFor(() => updater.status().phase === "failed");
  assert.match(updater.status().error, /Native handoff rejected/);
  assert.equal(handedOff, undefined);
  assert.ok(!fs.readdirSync(dir).some((file) => file.startsWith("astand-update-")));

  rejectHandoff = false;
  assert.equal(updater.start(version), true);
  await waitFor(() => handedOff);
  assert.equal(updater.status().phase, "installing");
  assert.deepEqual(fs.readFileSync(handedOff.installer), payload);
  assert.equal(handedOff.sha256, sha256);
  assert.ok(fetch.mock.calls.every(({ arguments: [url] }) => new URL(url).hostname === "github.com"));
});
