# A.stand v2 — Current Public Release Status

- **Version**: `2.0.0` (updated 2026-12-29)
- **Runtime**: Local Streamable HTTP daemon (`127.0.0.1:3426`) + Tauri 2 Windows tray desktop console

## Highlights in This Release

- **Model Providers 3-Group Layout & Targeted Single-CLI Refresh**:
  - CLI engines are organized into **In queue**, **Signed in** (split above/below a divider by live quota availability), and **Not signed in**, with OpenAI-compatible API channels below.
  - DeepSeek Harness (`dsh`) cards include queued channel-model counts; single-CLI targeted model discovery (`POST /api/cli-engines/{engineId}/models/refresh`) joins in-flight queries, prioritizes manual refreshes, retains good catalogs on failure, and reports truthful discovery outcomes.
- **Shared Bottom-Left & Tray Quota Widget**:
  - The main window's bottom-left queue quota widget and the compact `360px` Windows tray popover share the same 4-mode circular renderer, in-queue filtering, account+region deduplication, privacy masking, and light/dark theme behavior.
- **Minimalist Plugins List & Credential-Driven Management Drawer**:
  - Compact single-row local plugin list paired with a right-hand management drawer for OAuth/browser authorization, domain-scoped encrypted credentials, `.info` import, directory sync, and permission grants bound to reviewed package digests.
- **Unified Upstream / Downstream Adapter Contracts & Read-Only Audit**:
  - 8 built-in upstream host descriptors share read-only discovery, backup-and-conflict-guarded controlled configuration, and dual wake modes (`terminal_doorbell` vs `mcp_long_poll`).
  - 21 downstream CLI presets (plus custom ACP/headless and OpenAI-compatible API channels) share process execution, model catalog normalization, and quota projection, verifiable via read-only `node scripts/check-adapters.mjs`.
  - Queue failover and explicit T1–T3 API fallback are strictly separated; unsafe cross-model replay after strategy changes or partial side effects is blocked.
- **ACP Read-Only Admission, Hardened Resume & Unified Job Registration**:
  - ACP read-only turns skip redundant `session/set_config_option("mode", ...)` calls when `session/set_mode` already applied and no `mode` config option is advertised, preventing false read-only rejections on engines such as Doubao CLI.
  - Normal dispatch and native Codex review share job registration and workspace write locks; `resumeJobId` enforces the strictest sandbox intersection and rejects unsupported non-Codex resume downgrades before dispatch while preserving checkpoints.
  - Per-entry concurrency limits, optional low-memory protection toggle (`memoryProtectionEnabled`, default OFF), and per-window `mcpSessionId` isolation harden multi-window and multi-CLI concurrency.
- **7-Tool MCP Surface**:
  - 3 core task tools (`agent_relay_ask` with `mode: "review"`, `agent_relay_poll`, `agent_relay_session`) + 4 controlled management tools (`agent_relay_providers_and_queue`, `agent_relay_extensions`, `agent_relay_plugins`, `agent_relay_pricing`).

## Verification

- `npm run build`
- `npm run check:guard` (`REPO_GUARD_OK` + self-test 15/15)
- `node scripts/check-adapters.mjs`
- `npm run test:v2`
- `npm run test:e2e`
- `npm run test:quotas-plugins`
