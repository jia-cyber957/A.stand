/**
 * Update-check test suite — thin runner.
 *
 * The `node:test` cases live under `tests/scenarios/update-check/`; importing
 * them here registers every case with the node test runner, so the CLI
 * contract (`node scripts/test-update-check.mjs`) stays 100% backward
 * compatible (same TAP output, same exit code).
 */
import "../tests/scenarios/update-check/release-metadata.mjs";
import "../tests/scenarios/update-check/upgrade-lifecycle.mjs";
import "../tests/scenarios/update-check/upgrade-routes.mjs";
import "../tests/scenarios/update-check/desktop-ui.mjs";
import "../tests/scenarios/update-check/updater.mjs";
import "../tests/scenarios/update-check/daemon-drain.mjs";
