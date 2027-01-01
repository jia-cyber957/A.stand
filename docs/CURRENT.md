# A.stand — Current Public Release Status

- **Version**: `2.1.0` (updated 2027-01-01)
- **Runtime**: Local Streamable HTTP daemon (`127.0.0.1:3426`) + Tauri 2 desktop console (React 19 + TypeScript + Vite 6 offline single bundle)

## Highlights in `2.1.0`

- **React 19 + TypeScript + Vite 6 Offline Desktop Console**:
  - All 8 desktop pages and the `360px` Windows tray popover are migrated to native React JSX and compiled by Vite 6 into a strict-CSP, zero-external-link `dist/desktop.html`, preserving all 36 light/dark theme tokens, the single global `#astand-tooltip-portal`, and the 4 shared circular quota widget surfaces.
- **3-Layer Concurrency Model & Bounded FIFO Queue**:
  - Unified global `maxConcurrency`, `defaultEntryConcurrency` (default `2`), and cross-role shared entry concurrency overrides (removing per-strategy concurrency settings).
  - Exposes live `freeSlots` and queues overflow requests in a bounded FIFO (20-slot) queue that automatically promotes waiting jobs as slots free up.
- **Wake-Mode & Long-Poll Hardening**:
  - Server-side wake grouping is locked to `batch` so upstream clients cannot override it.
  - Mode B (`mcp_long_poll`) supports extended blocking waits (up to `800s` for long-timeout hosts, `120s` default) with explicit anti-duplicate-dispatch guidance.
- **Doubao Soft Read-Only, Model Display Names & Managed Worktree Auto-Cleanup**:
  - Doubao CLI aligns with soft read-only fallback so Oracle remains usable without `-32602` rejections.
  - Internal model codenames map cleanly to real display names across UI and telemetry.
  - Terminal-state managed Git worktrees under `~/.astand/worktrees/` older than 24 hours are cleaned up silently in the background.
- **Multi-Account Plugin Credential Anchoring & Version Consistency Gate**:
  - Quota plugins anchor credentials per account and auto-match native signed-in CLI accounts to prevent overwrites across multi-account setups.
  - `scripts/check-release-version.mjs` verifies `2.1.0` alignment across `package.json`, `PLUGIN_VERSION`, `tauri.conf.json`, `Cargo.toml`, `Cargo.lock`, and release tags (`v2.1.0`).

## Verification

- `npm run build`
- `npx tsc --noEmit`
- `node scripts/check-release-version.mjs --tag v2.1.0`
- `npm run check:guard` (`REPO_GUARD_OK` + self-test 15/15)
- `node scripts/check-adapters.mjs`
- `npm run test:v2`
- `npm run test:e2e`
- `npm run test:quotas-plugins`
