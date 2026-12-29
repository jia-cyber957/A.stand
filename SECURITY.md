# Security Policy / 安全策略

A.stand brokers work between your Antigravity Lead Agent and external AI CLIs running locally on your machine. Its safety model rests on a small number of hard invariants. If you find a way to break one of them, please report it privately.

A.stand 在本机的 Antigravity 主 Agent 与外部 AI CLI 之间做任务转接。其安全模型由几条硬性不变量支撑。如果你发现了可以破坏其中任意一条的方式，请私下报告。

---

## 1. Zero-Mutation Guarantee / 零侵入保证

During **downstream job execution**, A.stand **never modifies or deletes** your external CLI runtime configuration files (such as those below; opt-in upstream MCP wiring is a separate, explicit flow described below):

在**下游派单执行期间**，A.stand **绝不修改或删除**外部 CLI 的运行配置文件（如下所列；显式授权的上游 MCP 接入属于独立流程，见下方说明）：

- `~/.codex/config.toml`
- `~/.dsh/` user config files
- `~/.claude/` user config files
- `~/.gemini/antigravity-cli/settings.json`

All job-execution runtime scoping uses ephemeral mechanisms only: per-process environment variables, ephemeral CLI session flags, and adapter overlay files that live **inside A.stand's private data directory** (`ASTAND_DATA_DIR`, `--data-dir`, or `$PLUGIN_DATA`, default `~/.astand`; legacy overlays live under `<DATA_DIR>/dsh-profiles/<id>/agent-relay-overlay.yml`). Note that upstream CLIs themselves still write their own normal session logs/caches under their standard runtime directories (e.g. `~/.codex/sessions`, `~/.dsh/sessions`, `~/.claude/`). Legacy Antigravity plugin uninstall npm scripts no longer exist: stop the daemon (or Quit from the tray) and remove A.stand's own data directory and desktop bundle manually to uninstall, and use the console's **Copy AI disconnect prompt** or controlled **Remove safely (`安全剥离`)** to detach a host.

所有派单执行期的隔离只使用临时机制：进程级环境变量、临时 CLI 会话参数，以及只存在于 **A.stand 私有数据目录**内的适配器覆盖文件（`ASTAND_DATA_DIR`、`--data-dir` 或 `$PLUGIN_DATA`，默认 `~/.astand`；旧覆盖文件位于 `<DATA_DIR>/dsh-profiles/<id>/agent-relay-overlay.yml`）。注：上游 CLI 在正常运行时仍会在其各自的标准目录（如 `~/.codex/sessions`、`~/.dsh/sessions`、`~/.claude/`）写入自身的会话日志与缓存。旧的 Antigravity 插件卸载脚本已不存在：卸载时手动退出托盘守护进程并移除 A.stand 自身数据目录与桌面程序即可；解绑上游请使用控制台的「AI 剥离 Prompt」或受控「安全剥离」。

> **Boundary with opt-in upstream host setup / 与显式上游接入配置的边界：** the guarantee above covers **downstream CLI execution configs**. Separately, connecting an upstream MCP host writes to *that host's* MCP/rules/Skills files — either by your host AI following the setup prompt, or only after you explicitly click **Configure** in One-click local AI host setup. Controlled setup touches only the `a-stand` MCP entry, the `<!-- a-stand:start -->` rules block, and `skills/a-stand/`, creates backups, and refuses conflicts. 上述零改写承诺针对**下游 CLI 执行配置**。上游宿主接入配置仅在宿主 AI 按接入 Prompt 执行、或你显式点击「一键配置」时进行，且只改 `a-stand` MCP 条目、标记规则块与 `skills/a-stand/`，自动备份并拒绝覆盖冲突。

> A report that shows A.stand directly modifying any of your external CLI configuration files is treated as a security vulnerability.

> 如果报告能证明 A.stand 直接修改了上述任一外部 CLI 配置文件，将被视为安全漏洞。

---

## 2. API Key Isolation / API Key 隔离

- API keys are written **only** to the plugin-private `secrets.json` (`<PLUGIN_DATA>/secrets.json`), written atomically with mode `0600` on POSIX (and stored under your OS user-profile directory on Windows; standard OS account permissions apply).
- Keys are never placed in `settings.json`, job logs, telemetry, the UI payload, or any file outside the plugin data directory. The UI only ever receives masked values (e.g. `sk-a••••1234`).
- **Origin-change re-entry**: editing a channel's Base URL to a different origin requires re-entering the API key. A saved key can never be silently replayed against a new endpoint.
- Keys are passed to engine child processes through per-process environment variables and are never persisted into external CLI configs.

- API Key **只会**写入插件私有的 `secrets.json`（`<PLUGIN_DATA>/secrets.json`），以原子方式写入，POSIX 平台设置 `0600` 权限（Windows 平台受当前用户目录权限保护）。
- Key 绝不会出现在 `settings.json`、任务日志、遥测数据、UI 数据载荷或插件数据目录之外的任何文件中；UI 只接收脱敏值（如 `sk-a••••1234`）。
- **跨源重填**：把渠道 Base URL 修改为不同源（origin）时，必须重新输入 API Key；已保存的 Key 绝不会被静默复用于新端点。
- Key 仅通过进程级环境变量传给引擎子进程，绝不写入外部 CLI 配置。

---

## 3. Sandbox & Git Worktree Boundaries (Per Engine) / 各引擎沙箱与 Git Worktree 边界

Roles identify responsibilities, not privileges. **Both Oracle and Hephaestus can modify files.** The ordinary policy is workspace-write with a shared write mutex. Do not depend on review prompts to enforce isolation. Explicit host sandboxes, OS permissions, credential boundaries and the separate Hephaestus-only elevated-access opt-in still apply. For a no-write audit use an independently enforced environment.

白泽也可以修改文件。需要严格只读时，请使用独立的宿主沙箱或操作系统权限，不要把角色名、审查指令或计划模式当成只读保障。

- The **Master Hard Switch** is enforced inside the MCP server: when OFF, all new delegations through `agent_relay_ask` (including `mode: "review"`) are hard-blocked and no new subagent jobs can be launched. A.stand exposes **7 MCP tools** (3 core: `agent_relay_ask` with `mode: "review"`, `agent_relay_poll`, `agent_relay_session`; 4 controlled management: `agent_relay_providers_and_queue`, `agent_relay_pricing`, `agent_relay_extensions`, `agent_relay_plugins`). Management tools enforce explicit guardrails: `agent_relay_providers_and_queue` writes require `expectedStrategyRevision` optimistic locking, `agent_relay_extensions` strips secret fields and never hard-deletes items, and `agent_relay_plugins` never installs/uninstalls plugins or exposes credentials. Explicit user-initiated UI checks such as **Test Connection**, **Fetch Models**, or quota reads still contact the selected CLI/endpoint when invoked.
- **Opt-in Git worktree isolation**: when **Git Worktree Parallel Writers** is enabled and the target is a Git checkout with an existing `HEAD`, a concurrent writer gets an isolated Git checkout at `<dataDir>/worktrees/<jobId>` on branch `astand/<jobId>`. Worktrees provide **Git checkout / branch isolation** (not an OS container). Clean worktrees with no local changes and no new commits are pruned automatically; dirty worktrees are retained for you to inspect, merge, and remove.
- Non-Git directories always fall back to the single-writer mutex.

- **总硬开关**在 MCP server 内部强制执行：关闭时彻底拦截所有经 `agent_relay_ask` 发起的新任务委托（含 `mode: "review"`），不会派发任何子 Agent 任务。全套 MCP 共 **7 个工具**（3 核心 + 4 受控管理），受控管理接口带有硬护栏：队列写操作校验 `expectedStrategyRevision`、技能与扩展严格脱敏且只停用不硬删、插件管理绝不安装/卸载插件或读取凭据。（你在 UI 中主动点击的“测试连接 / 获取模型”或读取额度状态仍会按需联系对应端点。）
- **恢复沙箱与插件授权边界**：`resumeJobId` 续接取检查点、显式入参与当前授权的最严沙箱交集；非内置 Codex 引擎不支持续接时收紧沙箱，会在派单前拒绝并保留原检查点。插件安装与目录同步的权限授予绑定审阅时的包摘要与权限指纹，源文件改动后必须重新审阅，本地签名（`localSign`）等特殊权限须显式批准。
- **可选 Git worktree 隔离**：开启 **Git Worktree 并行写入** 且目标为已有 `HEAD` 的 Git 仓库时，并发写手获得位于 `<dataDir>/worktrees/<jobId>`、分支为 `astand/<jobId>` 的独立工作副本。Worktree 提供的是 **Git 检出与分支级隔离**（并非操作系统容器）。无改动且无新提交的 worktree 会自动清理；有改动的会保留供你审查、合并与清理。
- 非 Git 目录始终回退为单写手互斥。

---

## 4. Reporting a Vulnerability / 漏洞报告

**Please do not open a public issue for security problems.**

- **Preferred**: report privately via [GitHub Security Advisories](https://github.com/jia-cyber957/A.stand/security/advisories/new) *("Report a vulnerability" on the Security tab)*.
- **Alternative**: if you cannot use Advisories, contact the maintainer `@jia-cyber957` without disclosing any exploit details in a public issue.

Please include: affected version/commit, your OS and Node.js version, the external engine involved, reproduction steps, and (if possible) a minimal proof of concept.

**请勿为安全问题提交公开 Issue。**

- **首选**：[GitHub Security Advisories](https://github.com/jia-cyber957/A.stand/security/advisories/new)（仓库 Security 标签页中的 "Report a vulnerability"）。
- **备选**：如无法使用 Security Advisories，请在不公开任何漏洞细节的前提下联系维护者 `@jia-cyber957`。

请尽量提供：受影响版本/提交、操作系统与 Node.js 版本、涉及的外部引擎、复现步骤，以及（如可能）最小复现用例。

### Our Commitment / 我们的承诺

- We acknowledge reports within **72 hours** and aim to issue a fix or mitigation within **7 days** for confirmed issues.
- We will credit reporters in the advisory and release notes unless you prefer to remain anonymous.
- Please give us a reasonable window to ship a fix before any public disclosure.

- 我们会在 **72 小时**内确认收到报告，确认的问题争取在 **7 天**内给出修复或缓解方案。
- 除非你希望匿名，我们会在安全公告和发布说明中致谢报告者。
- 在公开披露前，请给我们合理的时间窗口发布修复。

---

## 5. Scope / 适用范围

**In scope**: A.stand's own code — the v2 daemon & MCP HTTP server (`src/daemon/*`), orchestrator, store/secrets handling, engine adapters (`src/engines/*`), the claim that the zero-mutation guarantee is upheld, secret leakage in UI payloads/logs, sandbox-flag bypasses, and worktree boundary escapes.

**Out of scope**: vulnerabilities in the upstream engines themselves (report those to OpenAI Codex, Anthropic Claude Code, DeepSeek Harness, and Google Antigravity respectively); the behavior of models you deliberately connect (prompt injection originating from repository content you give a subagent); and issues that require pre-existing full local access to the machine's user account.

**范围内**：A.stand 自身代码 —— v2 守护进程与 MCP HTTP 服务（`src/daemon/*`）、编排器、存储与密钥处理、引擎适配器（`src/engines/*`）、零侵入保证被破坏、UI 载荷或日志中的密钥泄漏、沙箱参数绕过、worktree 边界逃逸。

**范围外**：上游引擎自身的漏洞（请分别报告给 OpenAI Codex、Anthropic Claude Code、DeepSeek Harness、Google Antigravity）；你主动连接的模型的行为（例如来自仓库内容的提示注入）；以及需要预先获得本机用户账户完全访问权限才能触发的问题。

---

*This policy applies to all versions of A.stand distributed from [github.com/jia-cyber957/A.stand](https://github.com/jia-cyber957/A.stand). / 本策略适用于从 [github.com/jia-cyber957/A.stand](https://github.com/jia-cyber957/A.stand) 发布的所有版本。*
