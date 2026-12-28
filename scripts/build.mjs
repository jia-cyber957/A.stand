import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildEnvVars, buildEsbuildDefines, resolveBuildInfo } from "../src/core/build-info.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");

// Build identity is resolved once and baked into every bundle, so the console can tell two
// machines running the same package version apart.
const buildInfo = resolveBuildInfo({ rootDir: ROOT });
const buildDefines = buildEsbuildDefines(buildInfo);

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });

const BANNER = {
  js: 'import { createRequire as __arCreateRequire } from "node:module"; const require = __arCreateRequire(import.meta.url);',
};

// 1. Bundle the v2 resident daemon (Streamable HTTP MCP + local REST/SSE console API)
await esbuild.build({
  entryPoints: [path.join(ROOT, "src", "daemon", "index.mjs")],
  outfile: path.join(DIST, "daemon.mjs"),
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  sourcemap: false,
  banner: BANNER,
  define: buildDefines,
});

// 2. Bundle the stdio -> Streamable HTTP fallback bridge
await esbuild.build({
  entryPoints: [path.join(ROOT, "src", "bridge", "stdio-bridge.mjs")],
  outfile: path.join(DIST, "stdio-bridge.mjs"),
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  sourcemap: false,
  banner: BANNER,
});

// 3. Ship the zero-token doorbell waiter so the Lead Agent can run it from the installed plugin dir
const waitJobPath = path.join(DIST, "wait-job.mjs");
await esbuild.build({
  entryPoints: [path.join(ROOT, "scripts", "wait-job.mjs")],
  outfile: waitJobPath,
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
});
const waitJobText = fs.readFileSync(waitJobPath, "utf8");
if (!waitJobText.includes("process.exit(") || !waitJobText.includes("status.json")) {
  throw new Error("wait-job.mjs integrity check failed");
}

const workerPath = path.join(DIST, "worker-host.mjs");
await esbuild.build({
  entryPoints: [path.join(ROOT, "src", "core", "plugins", "worker-host.mjs")],
  outfile: workerPath,
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
});
if (!fs.existsSync(workerPath) || !fs.statSync(workerPath).size) {
  throw new Error("worker-host.mjs integrity check failed");
}

// Post-build integrity assertions for the v2 bundles.
const daemonText = fs.readFileSync(path.join(DIST, "daemon.mjs"), "utf8");
const bridgeText = fs.readFileSync(path.join(DIST, "stdio-bridge.mjs"), "utf8");
if (!daemonText.includes("ASTAND_DAEMON_READY") || !daemonText.includes("StreamableHTTPServerTransport")) {
  throw new Error("daemon.mjs integrity check failed");
}
if (!bridgeText.includes("X-Astand-Transport") || !bridgeText.includes("stdio-bridge")) {
  throw new Error("stdio-bridge.mjs integrity check failed");
}

// 4. Build the v2 Magpie-style standalone desktop console (dist/desktop.html)
if (fs.existsSync(path.join(ROOT, "scripts", "build-desktop-ui.mjs"))) {
  Object.assign(process.env, buildEnvVars(buildInfo));
  await import("./build-desktop-ui.mjs");
}

// The retired v1 sidebar plugin artifacts must never reappear in dist/.
for (const legacy of ["server.mjs", "console.html"]) {
  const stale = path.join(DIST, legacy);
  if (fs.existsSync(stale)) fs.rmSync(stale, { force: true });
}

console.log(
  `Built dist/worker-host.mjs, dist/wait-job.mjs, dist/daemon.mjs (${(fs.statSync(path.join(DIST, "daemon.mjs")).size / 1024).toFixed(1)} KB), ` +
  `dist/stdio-bridge.mjs (${(fs.statSync(path.join(DIST, "stdio-bridge.mjs")).size / 1024).toFixed(1)} KB)` +
  `${fs.existsSync(path.join(DIST, "desktop.html")) ? ` and dist/desktop.html (${(fs.statSync(path.join(DIST, "desktop.html")).size / 1024).toFixed(1)} KB)` : ""}` +
  ` — build ${buildInfo.display}`
);
