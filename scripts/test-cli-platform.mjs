/**
 * CLI platform test suite — thin runner.
 *
 * The scenarios live under `tests/scenarios/cli-platform/`; this entry point
 * only wires them into one harness so the CLI contract
 * (`node scripts/test-cli-platform.mjs`) stays 100% backward compatible.
 */
import { createTestHarness } from "../tests/fixtures/test-harness.mjs";
import { runHandoffScenarios } from "../tests/scenarios/cli-platform/handoff.mjs";
import { runProxyEnvScenarios } from "../tests/scenarios/cli-platform/proxy-env.mjs";
import { runProfileScenarios } from "../tests/scenarios/cli-platform/profiles.mjs";
import { runStoreInstallScenarios } from "../tests/scenarios/cli-platform/store-install.mjs";
import { runHttpEndpointScenarios } from "../tests/scenarios/cli-platform/http-endpoints.mjs";
import { runVaultRotationScenarios } from "../tests/scenarios/cli-platform/vault-rotation.mjs";
import { runQuotaManifestScenarios } from "../tests/scenarios/cli-platform/quota-manifest.mjs";

const harness = createTestHarness({
  label: "CLI platform tests",
  successLabel: "CLI PLATFORM TESTS",
});

async function main() {
  const { test } = harness;
  await runHandoffScenarios({ test });
  await runProxyEnvScenarios({ test });
  await runProfileScenarios({ test });
  await runStoreInstallScenarios({ test });
  await runHttpEndpointScenarios({ test });
  await runVaultRotationScenarios({ test });
  await runQuotaManifestScenarios({ test });
  harness.printSummary();
}

main()
  .catch((err) => {
    console.error("Test harness failed:", err?.stack || err);
    process.exitCode = 1;
  })
  .finally(() => {
    harness.stopWatchdog();
    // Leaked timers, sockets or child processes would keep the process alive after the summary;
    // report them so a hanging run is visible instead of silent.
    harness.reportActiveResources();
  });
