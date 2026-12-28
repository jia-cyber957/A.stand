/**
 * Canonical filesystem anchors for the A.stand test suites.
 *
 * Every scenario module imports the paths from here instead of recomputing
 * `path.resolve(__dirname, "..")` — the suites now live under `tests/`, so the
 * repo root is two levels up from `tests/fixtures/`.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FIXTURES_DIR = path.dirname(fileURLToPath(import.meta.url));
export const TESTS_DIR = path.resolve(FIXTURES_DIR, "..");
export const ROOT = path.resolve(TESTS_DIR, "..");
export const SCRIPTS_DIR = path.join(ROOT, "scripts");

export const DAEMON_BUNDLE = path.join(ROOT, "dist", "daemon.mjs");
export const BRIDGE_BUNDLE = path.join(ROOT, "dist", "stdio-bridge.mjs");
export const DESKTOP_HTML = path.join(ROOT, "dist", "desktop.html");
export const WAIT_JOB_BUNDLE = path.join(ROOT, "dist", "wait-job.mjs");
export const WAIT_JOB_SRC = path.join(SCRIPTS_DIR, "wait-job.mjs");
/** The E2E entry point that re-enters the Codex fixture mode (`--codex-fixture`). */
export const E2E_TEST_ENTRY = path.join(SCRIPTS_DIR, "e2e-test.mjs");
