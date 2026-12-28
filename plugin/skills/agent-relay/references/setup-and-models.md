# Setup, API Channels & Model Selection

Read this reference when the user asks how to install or log into `codex`, `claude-code`, `agy`, or `dsh`, when `dsh` reports a Node version problem, when configuring API channels, or when choosing model pairings. The Layer-2 summary lives in [../SKILL.md](../SKILL.md).

## 1. Transparent Setup & Engine Login

When the user asks how to install/configure Codex, Claude Code, Antigravity CLI, DeepSeek Harness (`dsh`), or asks **which models to pick for Oracle vs Hephaestus**:

1. Check live detection status via `agent_relay_session(action="status")` (the `engineStatus` field reports per-engine login/readiness), or read the **Models** tab in the desktop panel.
2. **Transparency & User Choice First**:
   - Never silently modify existing external CLI config files (`~/.codex/config.toml`, `~/.dsh/`, `~/.claude/`) and never silently download runtimes or global packages without asking.
   - Always explain clearly what is missing or incompatible, lay out concrete options, and let the user decide whether to run commands themselves or have you run them:
     - **Codex CLI**: `npm install -g @openai/codex` -> `codex login` (live models auto-discovered via `model/list`).
     - **Claude Code CLI**: `npm install -g @anthropic-ai/claude-code` -> `claude`.
     - **Antigravity CLI**: `agy`.
     - **DeepSeek Harness (API Key & OpenAI-compatible Proxy engine)**: `npm install -g @deepseek-ai/dsh@latest` (`@latest` is required because official releases use prerelease tags; A.stand syncs `~/.dsh/` read-only and uses `--patch` + `AGENT_RELAY_API_KEY` without mutating `~/.dsh/`).
     - **If `dsh` reports `node_too_old` (`Node < 24.9.0`)**: Explain transparently that `dsh` requires Node.js >= 24.9.0 and offer:
       - *Option A (Recommended)*: Upgrade system Node.js to Node 24 LTS.
       - *Option B (Isolated)*: Install a portable Node 24 runtime into `plugin_data/agent-relay/runtime/node24` (or set `AGENT_RELAY_DSH_NODE`).
   - **API Channels -> Models (Shared by DeepSeek Harness & optional Stall Gatekeeper AI)**:
     - In **Models -> + Add API Channel**, enter the provider/gateway Base URL + API Key (stored in private `secrets.json`), click **Fetch Models** (`GET /models`) to batch-import models, or enter model IDs manually.
3. **Model Pairing Recommendations (when user asks what to pick)**:
   - **Max Quota Saver**: Long-context API/proxy model via `dsh` for both `Oracle` & `Hephaestus` (95%–99% Prompt Cache), with `Codex` as fallback `②`.
   - **Balanced Quality & Cost**: Fast API/proxy model via `dsh` for parallel `Oracle` audits + `Codex` (`medium`/`high`) for `Hephaestus` coding (with `dsh` fallback).
   - **Max Cross-Model Quality**: Pair different model families between `Oracle` (review) and `Hephaestus` (coding), e.g., `Codex` + `Claude Code` or `DeepSeek`.
4. Unready harnesses are intentionally disabled in the **Team** picker and link directly to setup in the **Models** tab. Ask the user to click **Re-scan** after installing, upgrading Node, or logging in.

## 2. Model Selection, Cooldowns & Quota Exhaustion

- `selectionMode: "ordered"` follows the configured role queue. With `"smart"`, the lead can pass a configured `modelId` on a new `agent_relay_ask` call (including `mode="review"`), based on the task and the role's queue. Use the original model for a continuation. Account cooldowns and explicit queue account bindings apply to the selected model.
- See [Account cooldowns and rotation](./async-and-recovery.md#4-account-cooldowns-and-rotation) for same-model account rotation and next steps after a failed dispatch.
- If `agent_relay_ask` returns `[ALL_ENGINES_EXHAUSTED]`, **pause external delegation immediately**, display each model's reset time, and ask the user whether to turn off the A.stand switch (so you continue solo), top up/switch keys in the console, or wait for quota reset.

## 3. Persistent Role Rules

Settings ships with editable rules for both roles, applied on the first turn of a new session. Clearing and saving a role's rules disables them for that role.
