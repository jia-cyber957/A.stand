import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
export const TIMEOUT = { timeout: 10_000 };
export const RESET = "2027-01-01T00:00:00Z";
export const manifest = {
  id: "quota-fixture", name: "Quota fixture", version: "1.0.0", author: "Test", license: "MIT",
  entry: "index.mjs", allowedDomains: ["quota.example.com", "other.example.com"],
  credentials: [
    { id: "token", label: "Quota token", domains: ["quota.example.com"] },
    { id: "plain", label: "Local token" },
  ],
};
export const fixtureSecret = "fixture-credential-with-distinctive-content";
export async function temp(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "astand-pool-c-"));
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

export async function waitFor(predicate, timeout = 6000) {
  const stop = Date.now() + timeout;
  while (Date.now() < stop) {
    if (await predicate()) return;
    await delay(30);
  }
  throw new Error("Plugin fixture did not settle within deadline");
}

