/**
 * Minimal in-process test harness used by the CLI platform suite.
 *
 * The suite needs a bespoke harness (not `node:test`) because every case must
 * carry its own deadline and because the whole run is bounded by one global
 * watchdog. The harness never throws: a failing case is recorded and the run
 * continues, so one broken case still reports the rest.
 */
export function createTestHarness({
  label = "TESTS",
  successLabel = label,
  watchdogMs = 28_000,
  testTimeoutMs = 15_000,
} = {}) {
  const results = [];
  let currentTest = "(none)";
  const watchdog = setTimeout(() => {
    console.error(`GLOBAL TIMEOUT after ${watchdogMs}ms (running: ${currentTest})`);
    process.exit(1);
  }, watchdogMs);

  async function test(name, fn, { timeoutMs = testTimeoutMs } = {}) {
    const started = Date.now();
    currentTest = name;
    let timer = null;
    try {
      await Promise.race([
        fn(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`test timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
      results.push({ name, ok: true, ms: Date.now() - started });
      console.log(`PASS  ${name} (${Date.now() - started}ms)`);
    } catch (err) {
      results.push({ name, ok: false, ms: Date.now() - started });
      console.error(`FAIL  ${name}: ${err?.stack || err}`);
    } finally {
      if (timer) clearTimeout(timer);
      currentTest = "(none)";
    }
  }

  function printSummary() {
    const failed = results.filter((item) => !item.ok);
    if (failed.length) {
      console.error(`\n${failed.length}/${results.length} ${label} FAILED`);
      process.exitCode = 1;
    } else {
      console.log(`\nALL ${results.length} ${successLabel} PASSED`);
    }
  }

  function reportActiveResources() {
    // Leaked timers, sockets or child processes would keep the process alive after the summary;
    // report them so a hanging run is visible instead of silent.
    const leaked = (process.getActiveResourcesInfo?.() || [])
      .filter((resource) => !["TTYWrap", "StdoutWrap", "StderrWrap", "ProcessWrap", "PipeWrap"].includes(resource));
    console.log(`Active resources after the suite: ${leaked.length ? leaked.join(", ") : "(none)"}`);
  }

  return {
    test,
    results,
    printSummary,
    reportActiveResources,
    stopWatchdog: () => clearTimeout(watchdog),
  };
}
