/**
 * A.stand end-to-end suite — thin runner.
 *
 * The scenarios live under `tests/scenarios/e2e-test/`; this entry point only
 * owns the process lifecycle (mode dispatch, overall timeout, child cleanup)
 * so the CLI contract (`node scripts/e2e-test.mjs`, `npm run test:e2e`)
 * stays 100% backward compatible.
 *
 * Modes:
 *   --codex-fixture   run the deterministic Codex app-server stub
 *   --worktree-only   run only the git worktree scenario
 */
import { cleanupChildren } from "../tests/fixtures/daemon.mjs";
import { runCodexFixture } from "../tests/fixtures/mock-cli.mjs";
import { printScenarioSummary } from "../tests/fixtures/suite-runner.mjs";
import { E2E_OVERALL_TIMEOUT_MS, runE2ESuite } from "../tests/scenarios/e2e-test/index.mjs";
import { runWorktreeScenario } from "../tests/scenarios/e2e-test/worktrees.mjs";

async function main() {
  const { results } = await runE2ESuite({ overallTimeoutMs: E2E_OVERALL_TIMEOUT_MS });
  printScenarioSummary(results, "\nALL E2E TESTS PASSED!");
}

const run = process.argv.includes("--codex-fixture") ? runCodexFixture
  : process.argv.includes("--worktree-only") ? runWorktreeScenario : main;

if (run === main) {
  const overallTimer = setTimeout(() => {
    console.error(`\nFATAL: overall timeout after ${E2E_OVERALL_TIMEOUT_MS}ms`);
    cleanupChildren();
    process.exit(1);
  }, E2E_OVERALL_TIMEOUT_MS);
  overallTimer.unref?.();
  Promise.resolve()
    .then(run)
    .then(() => {
      clearTimeout(overallTimer);
      cleanupChildren();
      process.exit(0);
    })
    .catch((err) => {
      console.error("E2E TEST FAILED:", err);
      clearTimeout(overallTimer);
      cleanupChildren();
      process.exit(1);
    });
} else {
  Promise.resolve().then(run).catch((err) => {
    console.error("E2E TEST FAILED:", err);
    process.exit(1);
  });
}
