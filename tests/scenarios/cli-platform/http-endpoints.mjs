/**
 * Scenario: the live HTTP endpoints of the CLI platform.
 *
 * The endpoint coverage itself lives in `scripts/cli-platform-http-checks.mjs`
 * (shared with the other suites); this scenario only wires it into the
 * CLI-platform harness so the case shows up in the same PASS/FAIL table.
 */
import { runCliHttpEndpointTest } from "../../../scripts/cli-platform-http-checks.mjs";

export async function runHttpEndpointScenarios({ test }) {
  await runCliHttpEndpointTest({ test });
}
