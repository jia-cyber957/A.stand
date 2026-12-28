/**
 * Scenario: release metadata + update detection.
 *
 * The release payload must be sanitised (no script injection, bounded notes),
 * the CLI rows must cover the whole npm-backed manifest, and the asset picker
 * must select the exact OS/architecture.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkCliUpdates,
  checkUpdates,
  clearUpdateCache,
  getCachedCliUpdates,
  listCliInstallSources,
  safeUpdateUrl,
  selectReleaseAssets,
} from "../../../src/core/cli-install.mjs";
import { listCliManifests } from "../../../src/core/cli-catalog/manifest.mjs";
import { asset, downloadBase, releasePage } from "./helpers.mjs";

test("update checks expose both field names and safe release metadata", { timeout: 8_000 }, async (t) => {
  t.after(clearUpdateCache);
  clearUpdateCache();
  const release = {
    tag_name: "v2.1.0",
    body: `Changes\r\n<script>no</script>\u0000\u202e\n${"a".repeat(20_000)}`,
    html_url: releasePage,
    assets: [
      null,
      asset("A.stand-setup.exe", "http://github.com"),
      asset("A.stand-standalone.zip", "file:///downloads"),
      asset("A.stand-portable.zip", "https://user@github.com"),
      { name: "A.stand-standalone.zip", browser_download_url: `${downloadBase}/wrong.exe` },
      asset("A.stand-standalone.zip"),
      asset("A.stand-portable.zip"),
      asset("A.stand-setup.exe"),
      asset("A.stand-setup.exe.sig"),
    ],
  };
  const fetch = t.mock.method(globalThis, "fetch", async (url) => ({
    ok: true,
    json: async () => new URL(url).hostname === "api.github.com" ? release : { version: "3.1.0" },
  }));

  const updates = await checkUpdates({ currentVersion: "2.0.0", platform: "win32", arch: "x64", detectedEngines: {
    qoder: { installed: true, version: "3.0.0" },
    doubao: { installed: true, version: "3.1.0" },
  } });
  assert.equal(updates.app.hasUpdate, true);
  assert.equal(updates.app.updateAvailable, updates.app.hasUpdate);
  assert.equal(updates.app.currentVersion, "2.0.0");
  assert.equal(updates.app.latestVersion, "v2.1.0");
  assert.equal(updates.app.releaseUrl, releasePage);
  assert.ok(updates.app.releaseNotes.startsWith("Changes\n<script>no</script>\n"));
  assert.ok(updates.app.releaseNotes.length <= 12_000);
  assert.deepEqual(updates.app.assets, {
    portableZipUrl: `${downloadBase}/A.stand-portable.zip`,
    standaloneZipUrl: `${downloadBase}/A.stand-standalone.zip`,
    installerExeUrl: `${downloadBase}/A.stand-setup.exe`,
  });
  assert.deepEqual(updates.clis, updates.engines);
  assert.equal(updates.clis.find((cli) => cli.id === "qoder").hasUpdate, true);
  assert.equal(updates.clis.find((cli) => cli.id === "doubao").hasUpdate, false);
  assert.ok(updates.clis.every((cli) => cli.hasUpdate === cli.updateAvailable));
  assert.equal((await checkUpdates()).cached, true);
  assert.equal(fetch.mock.callCount(), 3);

  release.html_url = "http://github.com/example";
  release.assets = [asset("A.stand-setup.exe", "http://github.com")];
  const same = await checkUpdates({ currentVersion: "2.1.0", force: true });
  assert.equal(same.app.hasUpdate, false);
  assert.equal(same.app.releaseUrl, "");
  assert.equal(same.app.assets.installerExeUrl, "");

  fetch.mock.mockImplementation(async () => { throw new Error("offline"); });
  const offline = await checkUpdates({ currentVersion: "2.0.0", force: true });
  assert.equal(offline.app.latestVersion, "");
  assert.equal(offline.app.hasUpdate, false);
  assert.deepEqual(offline.clis, []);
});

test("CLI update check covers the full Wave-0 manifest with structured rows", { timeout: 8_000 }, async (t) => {
  t.after(clearUpdateCache);
  clearUpdateCache();
  const npmManifests = listCliManifests().filter(({ install }) => install.npmPkg);
  assert.ok(npmManifests.length > 4, "manifest must expose more than four npm-backed CLIs");
  const scriptManifest = listCliManifests().find(({ install }) => !install.npmPkg && /^irm\b/i.test(install.installCmd || ""));
  const detectedEngines = {};
  for (const manifest of npmManifests) detectedEngines[manifest.id] = { installed: true, version: "1.0.0" };
  if (scriptManifest) detectedEngines[scriptManifest.id] = { installed: true, version: "0.5.0" };

  const fetch = t.mock.method(globalThis, "fetch", async (value) => {
    if (String(value).includes("api.github.com")) {
      return { ok: true, json: async () => ({ tag_name: "v9.9.9" }) };
    }
    return { ok: true, json: async () => ({ version: "9.9.9" }) };
  });

  const result = await checkUpdates({ currentVersion: "1.0.0", force: true, detectedEngines });
  assert.equal(result.clis, result.engines);
  assert.ok(result.clis.length > 4);
  assert.equal(result.clis.filter((item) => item.source === "npm").length, npmManifests.length);
  for (const manifest of npmManifests) {
    const item = result.clis.find((row) => row.engineId === manifest.id);
    assert.ok(item, manifest.id);
    assert.equal(item.name, manifest.labelEn);
    assert.equal(item.currentVersion, "1.0.0");
    assert.equal(item.latestVersion, "9.9.9");
    assert.equal(item.hasUpdate, true);
    assert.equal(item.updateAvailable, true);
    assert.equal(item.inAppUpgradable, Boolean(manifest.install.inAppInstallable));
    assert.equal(item.source, "npm");
    assert.match(item.installCmd, /npm install -g/);
    assert.match(item.downloadUrl, /^https:\/\//);
  }
  if (scriptManifest) {
    const source = listCliInstallSources().find((entry) => entry.engineId === scriptManifest.id);
    assert.ok(source, scriptManifest.id);
    assert.equal(source.source, "script");
    assert.equal(source.inAppUpgradable, false);
    assert.match(source.installCmd, /^irm\b/i);
    // Script installers cannot be version-compared, so the update row stays npm-only.
    assert.equal(result.clis.some((row) => row.engineId === scriptManifest.id), false);
  }
  assert.equal(fetch.mock.callCount(), npmManifests.length + 1);

  // The freshly checked latest versions are shared with the upgrade queue for exact pinning.
  const cached = getCachedCliUpdates(detectedEngines);
  assert.ok(cached);
  assert.equal(cached.length, npmManifests.length);

  clearUpdateCache();
  const cliOnly = await checkCliUpdates({ detectedEngines, force: true });
  assert.equal(cliOnly.clis, cliOnly.engines);
  assert.ok(cliOnly.clis.length > 4);
});

test("release asset selection prefers the exact OS and architecture", () => {
  const releases = [
    "A.stand-setup.exe", "A.stand-standalone.zip", "A.stand-win-arm64-setup.exe",
    "A.stand-macos-x64-standalone.tar.gz", "A.stand-macos-arm64.dmg", "A.stand-linux-x64.deb",
    "A.stand-linux-x64.AppImage", "A.stand-win-x64-setup.exe", "A.stand-win-x64-standalone.zip",
    "A.stand-linux-arm64-portable.tar.gz", "A.stand-macos-arm64-standalone.tar.gz",
  ].map((name) => asset(name));
  assert.match(selectReleaseAssets(releases, "win32", "x64").installerExeUrl, /win-x64-setup\.exe$/);
  assert.match(selectReleaseAssets(releases, "win32", "arm64").installerExeUrl, /win-arm64-setup\.exe$/);
  assert.equal(selectReleaseAssets(releases, "win32", "arm64").standaloneZipUrl, "");
  assert.match(selectReleaseAssets(releases, "win32", "x64").standaloneZipUrl, /win-x64-standalone\.zip$/);
  assert.match(selectReleaseAssets(releases, "linux", "x64").nativePackageUrl, /linux-x64\.AppImage$/);
  assert.match(selectReleaseAssets(releases, "linux", "arm64").portableZipUrl, /linux-arm64-portable\.tar\.gz$/);
  assert.match(selectReleaseAssets(releases, "darwin", "arm64").nativePackageUrl, /macos-arm64\.dmg$/);
  assert.match(selectReleaseAssets(releases, "darwin", "arm64").standaloneZipUrl, /macos-arm64-standalone\.tar\.gz$/);
  assert.equal(selectReleaseAssets(releases, "darwin", "arm64").installerExeUrl, "");
});

test("update links require a valid HTTPS URL", { timeout: 1_000 }, () => {
  assert.equal(safeUpdateUrl(`${releasePage}?key=value#notes`), `${releasePage}?key=value#notes`);
  for (const value of [null, "http://localhost:42", "//github.com/a", "javascript:alert(1)",
    "file:///C:/setup.exe", "https:github.com", "https:///github.com", "https://[bad]",
    "https://github.com\\other", "https://user:pw@github.com", "https://github.com/\nsetup.exe",
    "https://github.com/\"", `https://github.com/${"x".repeat(2048)}`]) {
    assert.equal(safeUpdateUrl(value), "", String(value).slice(0, 60));
  }
});
