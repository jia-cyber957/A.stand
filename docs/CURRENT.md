# A.stand v2 — Current Public Release Status

- **Version**: `2.0.0` (updated 2026-12-28)
- **Runtime**: Local Streamable HTTP daemon (`127.0.0.1:3426`) + Tauri 2 Windows tray desktop console

## Highlights in This Release

- **7-Tool MCP Surface**: 3 core task tools (`agent_relay_ask` with `mode: "review"`, `agent_relay_poll`, `agent_relay_session`) + 4 controlled management tools (`agent_relay_providers_and_queue`, `agent_relay_extensions`, `agent_relay_plugins`, `agent_relay_pricing`).
- **Adaptive Process Budget & OS Memory Watermark Guard**: Dual-lane process pool isolating business slots from background probes, tiered TTL eviction, per-CLI concurrency caps, and OS memory watermark backpressure.
- **Hardened Resume & Receipt Contracts**:
  - Resuming a job (`resumeJobId`) computes the strictest sandbox intersection of checkpoint, explicit `sandbox` parameter, and global authorization.
  - Non-Codex and mounted review runs preserve explicit `commit` (`sha`) and `baseBranch` (`branch`) targets in the review prompt.
  - `result_ack` receipts track `outputVersion` so post-ack background output increments re-surface as unread until acknowledged.
- **Quota & Multi-Account Isolation**: Unified circular quota widget across console and tray, multi-account profile isolation, and single-source CLI manifest.

## Verification

- `npm run build`
- `npm run check:guard` (`REPO_GUARD_OK`)
- `npm run test:v2`
