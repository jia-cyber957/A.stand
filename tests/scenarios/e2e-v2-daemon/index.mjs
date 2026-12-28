/**
 * v2 daemon end-to-end suite — scenario registry.
 *
 * The suite is one long conversation with a single resident daemon, so the
 * scenarios run strictly in order and share one context object.
 */
import { runScenarioSuite } from "../../fixtures/suite-runner.mjs";
import { createContext } from "./context.mjs";
import { runStartupAndClients } from "./startup-and-clients.mjs";
import { runMcpTransport } from "./mcp-transport.mjs";
import { runExtensions } from "./extensions.mjs";
import { runDiagnosticsAndPlugins } from "./diagnostics-and-plugins.mjs";

export const V2_OVERALL_TIMEOUT_MS = 90_000;

/** Run the whole v2 daemon suite against an already started daemon. */
export async function runV2DaemonSuite({ dataDir, daemon, overallTimeoutMs = V2_OVERALL_TIMEOUT_MS }) {
  const ctx = createContext({ dataDir, daemon });
  const scenarios = [
    { name: "startup, ui-token auth and the client lifecycle", run: () => runStartupAndClients(ctx) },
    { name: "stdio-bridge transport, SSE events and client teardown", run: () => runMcpTransport(ctx) },
    { name: "skills & extensions CRUD and role prompt compilation", run: () => runExtensions(ctx) },
    { name: "sanitized diagnostics export and isolated plugin install", run: () => runDiagnosticsAndPlugins(ctx) },
  ];
  const { results } = await runScenarioSuite({
    scenarios,
    ctx,
    overallTimeoutMs,
    label: "v2 daemon e2e",
  });
  return { ctx, results };
}
