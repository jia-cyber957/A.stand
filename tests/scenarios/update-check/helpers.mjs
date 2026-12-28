/**
 * Shared fixtures for the update-check suite: the release metadata fixture and
 * the small polling helper used by the upgrade-queue cases.
 */
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

export const releasePage = "https://github.com/example/a-stand/releases/tag/v2.1.0";
export const downloadBase = "https://github.com/example/a-stand/releases/download/v2.1.0";

export const asset = (name, base = downloadBase) => ({ name, browser_download_url: `${base}/${name}` });

/** Poll `predicate` until it holds; fails the case with a labelled timeout. */
export async function waitFor(predicate, label = "condition", timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

/** A deterministic upgrade target row for the CLI upgrade queue. */
export function upgradeTarget(engineId, overrides = {}) {
  return {
    engineId,
    name: `${engineId} CLI`,
    packageName: `@example/${engineId}`,
    allowScripts: [],
    source: "npm",
    currentVersion: "1.0.0",
    targetVersion: "2.0.0",
    installCmd: `npm install -g @example/${engineId}`,
    downloadUrl: "https://example.com/cli",
    inAppUpgradable: true,
    ...overrides,
  };
}
