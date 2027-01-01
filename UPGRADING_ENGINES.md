# Upgrading Engine Adapters

A.stand's downstream execution path is a **unified adapter contract**, not one isolated adapter per vendor. Presets are declarative metadata in `src/core/cli-catalog/manifest.mjs` (21 official CLI presets: 3 built-in + 18 extensible presets), executed through shared protocol drivers and common process/catalog/quota contracts.

If a vendor changes its CLI flags, ACP methods, output schema, or login files, locate the layer that owns the behavior below instead of adding one-off special cases across the UI.

## 1. Layer map: where each responsibility lives

| Layer / responsibility | Primary files | Notes |
| :--- | :--- | :--- |
| **Declarative CLI manifest** | `src/core/cli-catalog/manifest.mjs` | The 21 presets (`id`, `builtin`, `protocol`, `command`, `args`, `windowsPaths`, `readOnlyMode`, `writeMode`, `capabilities`, `install`, `login`, `probe`, `isolation`). Static data only — never read credentials or spawn CLIs here. |
| **Downstream execution contract** | `src/core/downstream/execution.mjs` | `executionCapabilities` (`supportsResume`, `supportsResumeSandboxTightening`), binary resolution helpers, Windows `.cmd` npm-shim unwrapping (`launchForShell`), and unified child spawning (`spawnCli`). |
| **Model catalog contract** | `src/core/downstream/catalog.mjs` · `src/core/cli-profiles.mjs` · `src/core/orchestrator/cli-model-probes.mjs` | `listCliAdapters` (presets + validated custom CLIs), `normalizeModelCatalog` (dedupe, legacy virtual-default filtering), per-account cache keys and `cli-models-cache.json`, bounded probe queue (max 2 concurrent) with manual in-flight join & prioritization. |
| **OpenAI Codex CLI (`app-server`)** | `src/engines/codex.mjs` · `src/engines/codex/*` | Native `codex app-server` JSON-RPC: connection, threads (`thread/start` / `thread/resume`), turns, steering, native `review/start`, `model/list`, rate limits, and account identity (`account-identity.mjs`). |
| **Anthropic Claude Code (`stream-json`)** | `src/engines/claude-code.mjs` | `claude -p --output-format stream-json --verbose` streaming JSON events, session resume, and usage counters. |
| **DeepSeek Harness (`dsh` ACP builtin)** | `src/engines/acp.mjs` · `src/engines/acp/*` | DSH-specific ACP integration: account/channel model discovery, launch overlay, projection cache, and turn usage. |
| **Universal ACP presets & custom ACP** | `src/engines/universal-acp.mjs` · `src/engines/universal-acp/*` · `src/engines/acp-base/*` | All other ACP presets (OpenCode, Qoder, MiniMax, Kimi, Junie, Kiro, CodeBuddy, Qwen, Gemini, Cursor, Doubao, Antigravity `agy acp`, Copilot, Grok, MiMo) and user-defined ACP CLIs. `acp-base/` owns transport framing, lifecycle, permissions, and the process budget pool. |
| **Headless presets & custom headless** | `src/engines/universal-headless.mjs` | Headless argv templates (e.g. `codearts run ... {prompt}`, `amp -x {prompt}`) and stdout completion. Headless CLIs do not support session resume or automatic model enumeration. |
| **Process budget & OS watermark** | `src/engines/acp-base/pool.mjs` · `src/core/system-budget.mjs` | Shared `business` / `probe` dual-lane pool, adaptive concurrency recommendation, and 15s `green`/`yellow`/`red` memory watermark sampling. |
| **Loopback gateway mounts** | `src/engines/gateway/*` | Mounts a user-picked API channel model onto an adapted CLI via a process-scoped loopback gateway and short-lived token. Never writes CLI config files. |
| **Quota readers & 4-mode projection** | `src/core/cli-catalog/quotas.mjs` · `src/core/quotas/providers/index.mjs` · `src/core/quotas/schema.mjs` · `src/core/quotas/merge.mjs` | Declares evidence/provider/region/plugin binding per engine; official probes, passive status-line readers, and plugin bindings merge into `dual_ring` / `single_ring` / `value_only` / `none`. |

> Google Antigravity **CLI** (`agy`) is an ACP downstream preset (`agy acp` via `universal-acp`), not a separate engine driver file. Legacy standalone Antigravity plugin install scripts were retired — A.stand builds with `npm run build` and connects to hosts over `/mcp` (or `dist/stdio-bridge.mjs`).

---

## 2. Contract invariants you must preserve

### Execution & resume capabilities
- `protocol` must be one of `app-server`, `stream-json`, `acp`, or `headless`, and `args` must actually launch that protocol (`check-adapters` validates this consistency).
- `supportsResume` is derived from protocol (`app-server`, `stream-json`, `acp` with `capabilities.sessions !== false`). ACP resume still requires the live agent to support `session/load` or resume at runtime; `headless` never resumes.
- **`supportsResumeSandboxTightening` is restricted to built-in Codex** (`protocol === "app-server" && id === "codex" && builtin === true`). Custom CLI descriptors can never opt themselves into permission-tightening on resume. Non-Codex resume that would tighten sandbox (e.g. `danger-full-access` checkpoint → `workspace-write`) is rejected before dispatch with `unsafe_resume` (`[RESUME_SANDBOX_UNSUPPORTED]`).
- `capabilities.readOnlyTerminal` is granted **only** when read-only mode is an enforced contract (`read-only` / `plan` sandbox). Do not set it on a `"default"` or unenforced `plan` mode (see CodeBuddy and Amp manifest comments).

### Model discovery & single-CLI refresh
- Canonical model IDs are `cli:<engine>:<realModel>` (vendor model IDs preserved verbatim, including case and `:`, after the engine prefix). Never introduce synthetic `*-default` or `cli:<engine>:default` virtual slots.
- `refreshCliModels` (`POST /api/cli-engines/{engineId}/models/refresh`) refreshes only the selected engine and its active enabled account:
  - Status outcomes must remain truthful: `updated` / `unchanged` (with `count`), `builtin` (engines in `CLI_DEFAULT_MODELS_MAP`), or non-OK statuses `empty` (keep previous list), `timeout`, `busy` (`PROCESS_BUDGET_BUSY` / pending account key), `login_required`, `unavailable` (not installed or Node too old), `unsupported` (headless), `superseded` (account/config changed mid-probe).
  - In-flight manual callers join the same account-scoped promise; manual requests call `prioritize()` to jump ahead of queued background probes while keeping FIFO among manual requests. Account or executable changes must never return the old account's models to the new caller.

### Honest quotas & process budget
- Only real percentage windows with a denominator produce rings (`dual_ring` / `single_ring`); balances without a total render `value_only`; unsupported/unsubscribed/missing data stays `none`. Never convert raw token counts into percentages.
- Probes acquire `lane: "probe"` on the shared `processBudget` and must defer under yellow/red memory watermarks. Jobs acquire `lane: "business"` (default) and respect per-entry concurrency limits and `memoryProtectionEnabled` (default OFF). Local resource/budget faults must keep their `status`/`code` (`SYSTEM_MEMORY_PRESSURE`, `PROCESS_BUDGET_BUSY`) so orchestrator failure classification can exempt them from model cooldowns.

---

## 3. When an upstream CLI changes its interface

1. **Run the read-only adapter audit first** (local evidence only — never registers clients, launches vendor CLIs, refreshes quotas, or writes configs; exits `1` on hard contract errors, supports `--json`):
   ```bash
   node scripts/check-adapters.mjs
   ```
2. **Run the built-in protocol contract check**:
   ```bash
   npm run check:contracts
   ```
3. **Export upstream schemas if needed.** For Codex CLI, export the exact JSON-RPC schema from your local binary into a temporary directory (and delete it afterwards):
   ```bash
   codex app-server generate-json-schema --out ./tmp-schema
   ```
   For ACP CLIs, capture the `initialize` capabilities response (`agentCapabilities.loadSession`, model/session flags, permission modes) against an isolated test profile.
4. **Change only the owning layer(s)** identified in Section 1 — manifest metadata, the relevant driver under `src/engines/`, or a quota reader under `src/core/quotas/providers/`. UI, session persistence, and telemetry consume the shared contract and should remain untouched for routine flag/schema changes.
5. **Rebuild and verify with explicit timeouts**, using disposable test data directories and cleaning up every child process you spawn:
   ```bash
   # Build dist/daemon.mjs, dist/stdio-bridge.mjs, dist/wait-job.mjs, dist/desktop.html
   npm run build

   # Re-run contract + read-only adapter checks
   npm run check:contracts
   node scripts/check-adapters.mjs

   # 7-tool MCP surface + review fold-in regression (in-process, port 0, 30s watchdog)
   node --test scripts/test-mcp-7-tools.mjs

   # daemon E2E or full black-box E2E (use bounded runner timeouts)
   npm run test:v2
   npm run test:e2e
   ```

User data under the runtime data directory (`ASTAND_DATA_DIR` or `--data-dir`, default `~/.astand` / `$PLUGIN_DATA`) is preserved across rebuilds — never delete or rewrite a user's real data directory during adapter verification.
