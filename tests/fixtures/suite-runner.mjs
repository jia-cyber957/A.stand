/**
 * Unified scenario runner shared by the A.stand end-to-end suites.
 *
 * A suite is an ordered list of scenarios; every scenario is a pure
 * `async (ctx) => void` step that mutates the shared context. The runner
 *
 *   * runs the scenarios strictly in order (the suites are stateful by nature),
 *   * bounds the whole run with one overall timeout,
 *   * records a PASS/FAIL row per scenario for the final summary, and
 *   * guarantees that the caller's `finally` block can still clean up.
 *
 * The runner never swallows a failure: the first failing scenario is re-thrown
 * so the suite keeps its original non-zero exit code.
 */
export async function runScenarioSuite({ scenarios, ctx = {}, overallTimeoutMs, label = "suite" }) {
  const results = [];
  const started = Date.now();
  let timer = null;
  const overall = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label}: overall timeout after ${overallTimeoutMs}ms`)),
      overallTimeoutMs
    );
  });
  try {
    await Promise.race([runAll(scenarios, ctx, results), overall]);
  } finally {
    clearTimeout(timer);
  }
  return { results, elapsedMs: Date.now() - started };
}

async function runAll(scenarios, ctx, results) {
  for (const scenario of scenarios) {
    const started = Date.now();
    try {
      await scenario.run(ctx);
      results.push({ name: scenario.name, ok: true, ms: Date.now() - started });
    } catch (err) {
      results.push({ name: scenario.name, ok: false, ms: Date.now() - started, error: err });
      throw err;
    }
  }
}

/** Print the per-scenario PASS/FAIL table used as the suite log summary. */
export function printScenarioSummary(results, successMessage) {
  console.log("\n--- scenario summary ---");
  for (const [index, result] of results.entries()) {
    const status = result.ok ? "PASS" : "FAIL";
    console.log(`${status}  ${index + 1}. ${result.name} (${result.ms}ms)`);
  }
  const failed = results.filter((item) => !item.ok).length;
  console.log(`--- ${results.length - failed}/${results.length} scenarios passed ---`);
  if (!failed && successMessage) console.log(successMessage);
}
