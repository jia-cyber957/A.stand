/**
 * Scenario: proxy environment hygiene.
 *
 * A dead loopback proxy must never leak into an engine process, and the
 * fingerprint that decides "did the proxy state change?" must stay stable for
 * an unchanged environment.
 */
import assert from "node:assert/strict";
import { proxyFingerprint, utf8EnvChecked } from "../../../src/engines/base.mjs";

export async function runProxyEnvScenarios({ test }) {
  await test("utf8EnvChecked strips dead loopback proxies but preserves live/non-loopback ones", async () => {
    const env = await utf8EnvChecked({
      ALL_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://203.0.113.1:3128",
      HTTP_PROXY: "http://proxy.example.com:8080",
    });
    assert.equal(env.ALL_PROXY, "", "dead loopback proxy must be stripped");
    assert.equal(env.HTTPS_PROXY, "http://203.0.113.1:3128", "non-loopback proxy must be preserved");
    assert.equal(env.HTTP_PROXY, "http://proxy.example.com:8080", "non-loopback host proxy must be preserved");
  });

  await test("proxyFingerprint changes when a proxy var flips and is stable otherwise", async () => {
    const base = {
      ALL_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://203.0.113.1:3128",
      HTTP_PROXY: "http://proxy.example.com:8080",
    };
    const baseline = proxyFingerprint(await utf8EnvChecked({ ...base }));
    assert.ok(baseline.includes("HTTP_PROXY="), "fingerprint must cover the proxy keys");

    const flipped = proxyFingerprint(
      await utf8EnvChecked({ ...base, HTTP_PROXY: "http://proxy.example.com:9090" })
    );
    assert.notEqual(flipped, baseline, "fingerprint must change when a proxy value flips");

    const flippedAgain = proxyFingerprint(
      await utf8EnvChecked({ ...base, HTTP_PROXY: "http://proxy.example.com:9090" })
    );
    assert.equal(flippedAgain, flipped, "fingerprint must be stable for identical proxy state");

    const restored = proxyFingerprint(await utf8EnvChecked({ ...base }));
    assert.equal(restored, baseline, "fingerprint must return to the baseline when proxies revert");

    const cleared = proxyFingerprint(await utf8EnvChecked({ ...base, HTTP_PROXY: "" }));
    assert.notEqual(cleared, baseline, "clearing a proxy var must change the fingerprint");
  });
}
