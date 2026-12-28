/**
 * Scenario: the desktop update modal + packaging surface.
 *
 * The modal must escape release text, only NSIS may offer "Update & Restart",
 * and the packaged resources must match the runtime resolution.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createUpdateActions, renderUpdateModal } from "../../../src/desktop-ui/modals/update-modal.js";
import { installerConfig, parsePackageOptions, zipFolder } from "../../../scripts/package-desktop.mjs";
import { downloadBase, releasePage } from "./helpers.mjs";

test("CLI update rows keep hasUpdate OR inAppUpgradable and drop dead entries", { timeout: 5_000 }, () => {
  // #31 — the old `hasUpdate && inAppUpgradable` filter hid CLI versions that are only
  // upgradable through the in-app command; the inverse filter must also hide dead rows.
  const html = renderUpdateModal({
    app: { currentVersion: "2.0.0" },
    clis: [
      { id: "codex", label: "Codex Visible", hasUpdate: true, inAppUpgradable: true, currentVersion: "1", latestVersion: "2" },
      { id: "junie", label: "Junie ScriptOnly", hasUpdate: true, inAppUpgradable: false, currentVersion: "0.1", latestVersion: "" },
      { id: "qoder", label: "Qoder NoNewVersion", hasUpdate: false, inAppUpgradable: true, currentVersion: "3", latestVersion: "3" },
      { id: "ghost", label: "Ghost DeadEntry", hasUpdate: false, inAppUpgradable: false },
    ],
  }, { esc: String, isEn: () => true, modalHeader: String, overlayShell: String });
  assert.match(html, /Codex Visible/);
  assert.match(html, /Junie ScriptOnly/);
  assert.match(html, /Qoder NoNewVersion/);
  assert.doesNotMatch(html, /Ghost DeadEntry/);
});

test("only NSIS offers Update & Restart, shows progress, and offers a download after failure", () => {
  const app = { hasUpdate: true, latestVersion: "v2.1.0", releaseUrl: releasePage, assets: {
    installerExeUrl: `${downloadBase}/A.stand-win-x64-setup.exe`,
    standaloneZipUrl: `${downloadBase}/A.stand-win-x64-standalone.zip`,
    portableZipUrl: `${downloadBase}/A.stand-win-x64-portable.zip`,
  } };
  const render = (installKind, installation, canInstallUpdate) => renderUpdateModal({ app, installKind, installation, canInstallUpdate }, {
    esc: String, isEn: () => true, modalHeader: String, overlayShell: String,
  });
  assert.match(render("nsis"), /Update & Restart/);
  assert.doesNotMatch(render("nsis"), /Installer \(setup.exe\)/);
  assert.doesNotMatch(render("nsis", undefined, false), /Update & Restart/);
  assert.match(render("nsis", { phase: "downloading", percent: 30 }), /<progress .*value="30"/);
  assert.match(render("nsis", { phase: "verifying", percent: 96 }), /install-app-update" disabled/);
  assert.match(render("nsis", { phase: "failed" }), /Installer \(setup.exe\)/);
  for (const kind of ["standalone-zip", "portable-zip", "dev"]) {
    assert.doesNotMatch(render(kind), /install-app-update/);
    for (const label of ["Green Portable", "Light Portable", "Release Page"]) assert.ok(render(kind).includes(label));
  }
});

test("double click sends one install request and polls until failure", async () => {
  let installation;
  const calls = [];
  const actions = createUpdateActions({
    getUpdates: () => ({ installation, app: { latestVersion: "v2.1.0" } }),
    setInstallation: (value) => { installation = value; },
    api: async (url, options) => {
      calls.push([url, options]);
      return { installation: url.endsWith("/install") ? { phase: "downloading" } : { phase: "failed" } };
    },
  });
  await Promise.all([actions.install(), actions.install()]);
  assert.deepEqual(calls, [
    ["/api/updates/install", { method: "POST", body: { version: "v2.1.0" } }],
    ["/api/updates/status", undefined],
  ]);
  assert.equal(installation.phase, "failed");
});

test("update modal escapes release text and renders available downloads and CLI updates", { timeout: 1_000 }, () => {
  const esc = (value) => String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
  const html = renderUpdateModal({
    app: { currentVersion: "2.0.0", latestVersion: "v2.1.0", hasUpdate: true,
      releaseNotes: "<script>alert(1)</script>", releaseUrl: `${releasePage}?a=1&b=2`,
      assets: { standaloneZipUrl: `${downloadBase}/A.stand-standalone.zip`, installerExeUrl: `${downloadBase}/A.stand-setup.exe` } },
    clis: [{ hasUpdate: true, label: "CLI <1>", currentVersion: "1", latestVersion: "2" }],
  }, { esc, isEn: () => true, modalHeader: esc, overlayShell: (inner) => inner });
  for (const snippet of ["2.0.0", "v2.1.0", "&lt;script&gt;", "CLI &lt;1&gt;", "?a=1&amp;b=2",
    "Installer (setup.exe)", "Green Portable (.zip)", "Release Page"]) assert.ok(html.includes(snippet), snippet);
  assert.doesNotMatch(html, /<script>|Light Portable/);
});

test("packaging options and installer resource paths match runtime resolution", { timeout: 1_000 }, () => {
  assert.deepEqual(parsePackageOptions([]), { withNode: false, zip: false, installer: false });
  assert.deepEqual(parsePackageOptions(["--installer", "--with-node", "--zip"]), { withNode: true, zip: true, installer: true });
  assert.throws(() => parsePackageOptions(["--unknown"]), /Unknown option/);
  const config = installerConfig(
    { "daemon.mjs": path.resolve("dist/daemon.mjs"), "plugin/rules/AGENTS.md": path.resolve("plugin/rules/AGENTS.md") },
    { "node.exe": path.resolve("dist-desktop/node.exe") }, "2.1.0",
  );
  assert.deepEqual(config, { version: "2.1.0", bundle: { resources: {
    "../../dist/daemon.mjs": "resources/daemon.mjs",
    "../../plugin/rules/AGENTS.md": "resources/plugin/rules/AGENTS.md",
    "../../dist-desktop/node.exe": "runtime/node.exe",
  } } });
});

if (process.platform === "win32") {
  test("ZIP generation handles literal paths and replaces an existing archive", { timeout: 15_000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-zip-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const folder = path.join(dir, "A.stand [light]");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "a-stand.exe"), "fake binary");
    const archive = path.join(dir, "A.stand-portable.zip");
    fs.writeFileSync(archive, "stale zip");
    await zipFolder(folder, archive);
    const entries = execFileSync("tar.exe", ["-tf", archive], { encoding: "utf8", timeout: 5_000 });
    assert.match(entries, /A\.stand \[light\]\/a-stand\.exe/);
    assert.equal(fs.existsSync(`${archive}.tmp.zip`), false);
  });
}
