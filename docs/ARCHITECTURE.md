# A.stand 前后端架构与平级模块地图（权威地图）

账号行（#62）：`queue-key.mjs` 只处理可序列化的行键与公共展示去重，`queue-accounts.mjs` 负责旧记录解析、区域和当前角色预留集。UI/MCP 原样传队列键；模型目录与引擎拿基础模型 ID，配额、冷却、续接以计费槽位区分。会话归属绑定实际账号，队列展示只看选择，不受运行中替补影响。多条同模型行时，无账号的裸模型 ID 不可任意猜一个。

> 本文件锁定 **A.stand** 的前后端平级模块骨架、职责边界与扩展位。所有后续开发严格遵守**「平级排开不套娃、各模块守好职责不循环引用、全仓正式源码与样式文件遵循两档行数门禁（`guard_common.py` 默认 `>500` 行温和提醒不阻塞、`>800` 行硬阻塞，严禁为凑行数硬切碎片）」**原则。

---

## 2026-12-29 · 上下游适配边界

上游是调用 A.stand 的宿主，下游是受派单的执行器。两者沿用下表 8 块职责。同一 CLI 可有两个身份，权限、配置和连接不能混用。巡检入口见[上下游自动适配](workflows/auto-adapt.md)。

| 路径 | 共用能力 | 适配差异与边界 |
| --- | --- | --- |
| `daemon → core/upstream/index.mjs` | `clients.mjs` 管注册与握手，`clients-presets.mjs` 定义品牌与门铃能力。`upstream/wake-mode.mjs` 同时供真实 MCP 和自检使用，原调度路径仅兼容转出。 | Antigravity、Claude Code 支持终端门铃；服务端锁定 `batch` 聚合唤醒。其余默认 MCP 阻塞与轮询（默认最长 120 秒，长超时宿主最高可放宽至 800 秒），保留显式模式、等待参数与全局异步开关的既有优先级。 |
| `upstream-hosts/` | `catalog` 声明位置及传输形态，`manager` 发现宿主并协调 `markers` 校验和 `backup` 备份，`store/fs-utils` 原子发布。 | 仅接入页显式操作可写专属条目。自检只读已登记槽位、配置、握手时间与回环健康结果，核对数据目录，不创建注册表或补发令牌。 |
| `orchestrator → core/downstream/execution.mjs` 与 `engines/` | 声明协议与续接上限，解析 Windows 启动脚本并统一拉起子进程。`engines/base.mjs` 管一次性进程超时、输出排空和进程树回收，`acp-base/` 管长连接预算、握手与关闭。 | Codex app-server、Claude stream-json、DSH 和通用 ACP、Headless 各保留参数与响应差异。ACP 续接还需运行时支持，Headless 不接续。引擎不反调守护进程或业务调度。 |
| `core/downstream/catalog.mjs` 与 `cli-catalog/` | 合并静态清单与 `cli-registry` 校验后的自定义项，模型目录、分账号缓存和仪表盘共用去重及虚拟槽过滤。`quotas.mjs` 声明读数来源、多账号能力、区域、插件与账号校验。 | 原始模型 ID 不改写。额度读取器按来源在 `quotas/providers/index.mjs` 登记，主动探测与被动状态分开。快照及归并结果统一由 `quotas/schema.mjs` 按真实窗口判定 `dual_ring / single_ring / value_only / none`。 |

**网关重放边界。** 按 D12 和 #77 分开处理用户指定的同档 API 保底与普通队列顺延。同一模型 ID 可同时在两处出现，按 `fallbackChain` 判别路径。T4 和认证失败不触发专用保底。策略变更、固定会话、已观察到活动或部分输出、无法证实未执行的限额报错均禁止跨模型重放。

**豆包作为上游的评估。** 本机 `@bytedance/doubao-cli` 2.39.2 的随包 `resources/js_app/cli-help.txt` 列出 `doubao acp serve` 和 `doubao model list`。前者是向调用方提供 ACP 服务。随包存在 `doubao_mcp_helper.exe`，但帮助和安装说明没有给出用户可管理外部 MCP 服务器的稳定配置入口、鉴权传递或完成后自动唤醒契约。本轮保留下游 ACP，暂不加入一键接入清单，不调用私有助手。若后续厂商明确支持 MCP 客户端，先手动验证回环 HTTP 与独立令牌，或用受支持的 stdio 桥。核验 `initialize → tools/list → ask → poll`、等待超时与重连后再增补宿主声明，默认采用阻塞或轮询。

## 2026-12-29 · 任务登记和恢复

- `core/orchestrator/admission.mjs` 供普通派单与 Codex 原生审查共用。初始状态落盘后，同步登记任务、占用写锁、释放队列和全局预留，再通知订阅者。写入任务按规范化工作目录互斥，启用工作树并行且识别到 Git 仓库时同时锁定仓库根目录。新建工作树与只读任务不占原目录的锁。
- `dispatch.mjs` 取检查点、请求和当前授权中的最严沙箱。只有通过 `thread/resume` 重新设置沙箱的 Codex 已获准恢复期降权。其余引擎需要降权时返回 `unsafe_resume`，保留原检查点。
- `core/store/job-files.mjs` 经 `fs-utils.mjs` 发布任务文件并处理崩溃恢复读写，`job-snapshots.mjs` 按文件标识维护有界快照索引。调度层决定保存和恢复时机、重建运行表并生成对外视图。

## 2026-12-13 · 角色与队列增量

- 渠道目录 → core/store/routing-policy.mjs：保底槽只存渠道模型 ID；手选挂载用 via:引擎:渠道模型ID。运行时按当前渠道重新解析，失效或被禁用则拒绝。收回、删除和历史队列的订阅身份互相隔离。
- core/orchestrator/dispatch.mjs、ask-turn.mjs → api-fallback.mjs：先做原有队列准入、账号及冷却判定。只有明确的限额或执行前限流才可使用预选 API，触发前重核渠道和策略。保留原任务、工作区、只读限制，记录 fallbackChain 和实际渠道；不会静默重放已执行的任务。
- engines/gateway/{mount,local,translate,streams}.mjs：每次手选挂载使用独立 CLI 进程、随机回环端口和短期令牌。OpenAI Chat/Responses、Anthropic Messages、Gemini generateContent 作为入站格式，出站要求 OpenAI Chat Completions 兼容渠道。覆盖文本、函数调用/结果、流式事件、错误脱敏；不承诺图片、任意服务端专属工具、缓存或多媒体无损转换。
- core/orchestrator/strategy-sync.mjs → daemon/mcp-tools/ask.mjs：新策略包含临时偏好和保底档位。原生审查和转发审查均核对版本；余额刷新不递增策略版本。
- desktop-ui/pages/roles 直接复用现有模型选择器；core/quotas/projection.mjs 汇合主窗与托盘，同账号同区域同读数，托盘再按在队身份去重取前四。

## 1. 整体架构（三端解耦 · 回环常驻）

```text
任意 MCP 宿主（Antigravity / Codex CLI / Claude Code / Cursor / WorkBuddy / VS Code ...）
  │  Streamable HTTP: http://127.0.0.1:3426/mcp  （独立 Bearer Token）
  │  或 stdio 桥接:   node dist/stdio-bridge.mjs --url ... --token ...
  ▼
桌面外壳（desktop/src-tauri/ · a-stand.exe，独立极薄一层）
  ├── Windows 系统托盘常驻、WebView2 窗口承载、内置自动更新（updater.rs）
  └── 托管本地 Node 守护进程（127.0.0.1:3426 · src/）
        ├── 后端 8 块平级模块（大门接口 / 调度与会话 / 数据仓库 / 供应商多账号与额度 / 技能扩展 / 统计诊断 / 引擎适配 / 插件系统）
        └── 前端 4 块平级区域（主壳 / 8 个平级页面 / 公共弹窗与组件 / 样式区）
```

### 1.1 上游 MCP 暴露面（现网 7 工具）
| 工具 | 职责 |
| :--- | :--- |
| `agent_relay_ask` | 派发 `oracle`（审查）或 `hephaestus`（实现），均为可写互斥 / Git Worktree 并行任务；支持异步返回与门铃命令；含 `mode: "review"` 独立审查 |
| `agent_relay_poll` | 单/批量轮询或阻塞等待运行中任务（`waitSec: 0` 非阻塞透视） |
| `agent_relay_session` | `status` / `doctor` / `recover` / `ack` / `compact` / `fork` / `steer` / `interrupt` / `reset` |
| `agent_relay_providers_and_queue` | 供应商额度与队列调度（受控管理） |
| `agent_relay_pricing` | 模型单价与缓存倍率同步（受控管理） |
| `agent_relay_extensions` | 技能与扩展管理（受控管理） |
| `agent_relay_plugins` | 插件状态 / 测试 / 启停管理（受控管理） |

---

## 2. 后端平级模块地图（桌面外壳 + 8 块平级模块）

> 顶层保持现有目录与构建骨架不变，核心大文件已按以下 8 块平级职责组织为“薄入口 + 子目录模块”，遵循 **`>500` 行温和提醒 / `≤800` 行硬上限** 两档标准（数量固定为 8 块不无序膨胀，严禁为凑行数硬切碎片）。

| 序号 | 平级模块 | 目录 / 落位 | 职责边界 |
| :--- | :--- | :--- | :--- |
| 0 | **桌面外壳** | `desktop/src-tauri/src/{main,daemon,tray,updater}.rs` | 系统托盘常驻、守护进程拉起与优雅排空、窗口承载与内置更新（不放业务逻辑） |
| 1 | **对外大门与接口** | `src/daemon/{index,http-server,mcp-factory}.mjs`、`src/daemon/routes/`、`src/bridge/stdio-bridge.mjs` | 回环 HTTP 服务、Host/Origin 校验、Bearer/UI Token 鉴权、SSE 实时推送、按业务拆分的 HTTP 路由与 stdio 传话桥 |
| 2 | **任务调度与会话** | `src/core/orchestrator.mjs`（薄入口）+ `src/core/orchestrator/`、`src/core/{worktree,model-cooldown,gatekeeper}.mjs` | 总开关、并发准入、派单路由与智能选型、冷却与自动降级、会话隔离与崩溃恢复、Worktree 生命周期、异步余波接球与守门员 |
| 3 | **数据与配置仓库** | `src/core/store.mjs`（薄入口）+ `src/core/store/`、`src/core/{clients,constants,paths}.mjs`、`src/core/upstream/`、`src/core/upstream-hosts/` | 配置、密钥（`secrets.json`）、上游注册、任务与会话记录的统一原子读写落盘（其他模块不直接私写磁盘状态） |
| 4 | **供应商、多账号与额度** | `src/core/{cli-registry,cli-profiles,cli-login,cli-install,sqlite-snapshot}.mjs`、`src/core/quotas/`（`schema.mjs`、`registry.mjs`、`cache-store.mjs`、`scheduler.mjs`、`unified.mjs`、`plugin-bridge.mjs`、`providers/*.mjs`） | 21 个引擎（3 个特殊入口 + 18 个预设）（含 `agy`/`copilot`/`amp`/`grok`/`mimo`）、安装升级、登录流、多账号隔离与 L1→L7 脱敏卡片，以及 按账号身份接入的本体主动 / 被动额度 + 插件统一 `items[]` 汇聚接口、脱敏落盘缓存、双通道无感防封刷新调度与 WAL 零写盘快照（零改写外部原配置；MIT 复用登记 `docs/UPSTREAM.json`） |
| 5 | **技能与扩展** | `src/core/extensions.mjs`（按需拆子目录） | 专职面向 **AI（白泽/祝融）** 下发的子 Agent Skills / MCP / 未来代码级工作流模板、统一内部托管目录与沙箱只读白名单（Turn 1 注入预算上限） |
| 6 | **统计与诊断** | `src/core/{telemetry,doctor,diagnostics}.mjs` | 上游真实计费与 Prompt Cache 命中率统计、耗时账本、Environment Doctor、一键脱敏诊断包 |
| 7 | **各家引擎适配** | `src/core/downstream/`、`src/engines/{base,codex,claude-code,universal-acp,universal-headless}.mjs`、`src/engines/acp/` | 进程树强杀与死代理剥离、各协议 JSON-RPC / ACP / stream-json 驱动（只做协议适配与沙箱约束，不做上层业务策略） |
| 8 | **插件系统** | `src/core/plugins/`（加载器、清单校验、隔离 JS 子进程 `worker-host.mjs`、加密凭据库与域名白名单/代注入请求工具箱），用户插件落 `<dataDir>/extensions/plugins/`，仓库 `plugins/` 存 5 个 MIT 额度插件 | 一级独立插件底座：承载私有渠道额度适配（`workbuddy-quota`/`qoder-quota`/`codearts-quota`/`doubao-quota`/`minimax-credits`，本地便携版按摘要校验后捆绑，安装版须显式选择 `--with-quota-plugins`，不改变公开安装版默认策略）、未来软路由式独立插件子页面与可选外围小工具；凭据与核心调度完全隔离，额度强制 `advisoryOnly: true` 仅展示 |

> `upgrade-lock`（`src/core/cli-install/upgrade-manager.mjs` 使用的 `upgrade-lock.mjs`）为单进程内存锁边界：仅在当前 daemon 进程内互斥，不跨进程、不落盘。

### 2.1 CLI 额度分类、统一标准形态与归并契约（2026-12-11 拍板）
- **2026-12-13 接线核对**：逐引擎声明在 `src/core/cli-catalog/quotas.mjs`；`src/core/quotas/projection.mjs` 为主窗和托盘共用的只读展示入口。`hasOfficialQuota` 表示有本体读取路径，非账号已授权或厂商公开承诺。
- **3 类数据来源**（无可信来源则仅提示人工核对，不发起探测）：
  1. **本体读取**：`src/core/quotas/providers/` 按提供方解码（如 Codex、OpenCode Go、DeepSeek 直连余额、Copilot SDK、Claude 被动状态栏）。
  2. **纯插件口**：官方无公开 CLI 额度接口，全由独立插件通过宿主代签凭据复用查询并汇入总账（如华为云 CodeArts）。
  3. **原生 + 插件互补**：既有官方订阅口，又有非官方免费/购买积分（如 MiniMax：本体管 M Plan，插件补积分余额与到期批次；另有 Qoder、CodeBuddy/WorkBuddy、豆包的可选补充路径，不得跨账号或区域猜配）。
- **账号级唯一归并**：后端总账以 **`引擎 + 账号（主/备）+ 区域 + 通道`** 区分额度，同一已证明的身份不重复展示；第 3 类严格按 **「原生优先、插件兜底」** 融合（官方有有效套餐显官方，未订阅/为空时自动接插件结果）。
- **4 种统一标准输出形态**（前后端解耦，统一口径不各弄各的）：
  1. **双周期百分比**：能同时查到双窗口的总额与已用/剩余（如 Codex `5h + 7d`）；
  2. **单周期百分比**：**仅当**上游返回明确百分比或已知正总量与已用/剩余、可算出真实比例时归此类（如 Kiro / Grok / MiniMax 订阅 / WorkBuddy / Qoder）；
  3. **纯金额 / 纯积分数值**：仅能查到当前余额或积分数、无法算百分比时归此类（如 DeepSeek `¥`、Amp `$`、MiniMax 积分）；
  4. **无额度接口**：明确标 `unsupported`，不误报异常、不画假绿。
  - **通用可选「到期日 / 到期批次」附属字段**：不限于 MiniMax，凡金额、赠金（如 DeepSeek 新号赠金）或积分能查到到期日即统一挂出，查不到则省略。

---

## 3. 前端平级区域地图（`src/desktop-ui/` · React 19 + TypeScript + Vite 6 离线单包）

桌面控制台经 `scripts/build-desktop-ui.mjs`（Vite 6 + React 19 + TypeScript）离线编译为单一 `dist/desktop.html`（严格离线 CSP，无外链/CDN/eval），全部正式前端源码与样式文件遵循 **`>500` 行温和提醒 / `≤800` 行硬上限** 两档标准（按职责自然拆分，严禁硬切碎片）：

| 区域 | 目录 / 落位 | 职责范围 |
| :--- | :--- | :--- |
| **1. 主壳与状态上下文** | `src/desktop-ui/react/{main.tsx,App.tsx}`、`src/desktop-ui/react/{context,hooks,lib}/`、`template.html` | 左侧导航、顶栏、全局总开关、主题与双语切换、SSE/状态同步、页面路由与托盘浮窗（`/?view=tray-popover`） |
| **2. 8 个平级页面** | `src/desktop-ui/react/pages/`（`ClientsPage`、`ActivityPage`、`RolesPage`、`ExtensionsPage`、`ProvidersPage`、`ObservabilityPage`、`PluginsPage`、`SettingsPage` 等） | 与软件左侧 8 个菜单一一对应：已接上游、实时任务、角色与队列、技能与扩展、模型供应商、观测（用量与链路）、**插件**、全局设置 |
| **3. 公共弹窗与组件** | `src/desktop-ui/react/components/`、`src/desktop-ui/react/modals/` | 唯一全局 `#astand-tooltip-portal`、四处共享圆形额度微件、CLI 安装/升级弹窗、账号与模型详情弹窗、策略编辑弹窗、批量导入 Skill 弹窗等复用模块 |
| **4. 样式区** | `src/desktop-ui/styles/*.css`（基础深浅配色令牌、公共组件样式、各页面专属样式；编译时自动拼入离线单包） | 完整保留 36 份深浅双主题令牌与视觉外观，打包产物保持离线单文件且零外链 |

---

## 4. 配套规则、目录卫生与发布管线

- **宿主配套规则与 Skill**：`plugin/rules/AGENTS.md`（常驻委托门禁与三梯队动态选型）+ `plugin/skills/agent-relay/{SKILL.md,references/*.md}`（3 层按需作战手册）。
- **项目目录分层**：`docs/`（架构、产品、红线、决策与固定巡检流程）· `AGENTS.md`（协作与文档导航）· `scripts/`（构建、打包、版本一致性校验、零 Token 门铃 `wait-job.mjs`、适配器只读巡检与回归测试）· `plugins/`（5 个 MIT 额度参考插件，默认不打入公开安装版）。
- **构建与多平台发版**：
  - `npm run build`：esbuild 打包 `dist/{daemon.mjs,stdio-bridge.mjs,wait-job.mjs,worker-host.mjs}`，Vite 6 + React 19 + TypeScript 打包离线单文件 `dist/desktop.html`；
  - `npm run package:desktop -- --with-node --zip --installer`：组装 Windows 独立绿色版 / 轻量便携版 / NSIS 安装器；
  - `.github/workflows/release.yml`：推送 `v*` 标签自动校验版本一致性（`scripts/check-release-version.mjs`）并触发 Windows / macOS / Linux 三端矩阵构建，附 `latest.json`、`latest.json.sig` 与 `SHASUMS256.txt` 发布至 GitHub Releases。

---

## 5. 安全、零侵入与测试底线

1. **零改写与密钥隔离**：只读外部 CLI 配置（Kiro SQLite 采用临时目录一致性快照只读，严禁在源目录产生 `-wal`/`-shm`）；**彻底放弃内置 WebView2 网页 Cookie 与手动粘贴 Cookie 方案**；API Key 存本机 `secrets.json`（`0600`），插件凭据独立 AES-256-GCM 存 `<dataDir>/extensions/plugins-secrets.json`（带域名约束的凭据由宿主代注入，worker 不可直读明文），绝不入库或进诊断包。
2. **工作区与零项目复制传递**：两个角色都默认 `workspace-write` + 同目录写互斥（Worktree 并行与完全访问需显式开启；受管 `~/.astand/worktrees/` 终态超 24h 自动静默自洁）。**跨引擎上下文/技能/交接日志传递原则（2026-12-07 拍板）**：绝不往用户项目目录复制或写入临时文件夹；非 Codex ACP 引擎直接读取 `~/.astand/` 路径；Codex 通过 `sandbox_workspace_write.writable_roots` 定向放开两个非密钥、非检查点子目录（`~/.astand/extensions/skills/` 与纯文本交接副本 `~/.astand/handoff-logs/`，不含根目录 `secrets.json`、`worktrees/` 与守护进程信任的 `jobs/` 检查点）。
3. **验证与门卫**：提交与发版前跑通 `npm run build`、`npx tsc --noEmit`、`node scripts/check-release-version.mjs`、`npm run check:guard`、`node scripts/check-adapters.mjs`、`npm run test:v2` 与 `npm run test:e2e`，确保零隐私泄露、零断链、零循环依赖。
