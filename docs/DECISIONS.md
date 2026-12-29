# A.stand 生效架构决策记录

## 2026-12-28 · 队列条目并发、低内存保护开关与单模型顺延边界（#76、#77、#78）
- **#76 按队列条目计并发**：`maxConcurrencyPerCli`（保留原字段名兼容旧配置）与 `cliConcurrencyLimits` 统一按「角色与队列」中每个独立模型条目（`entry:<queueKey|id>`）计数，不再把同一 CLI 或渠道下的不同队列条目合并限流；`cliConcurrencyLimits` 仅识别独立条目键（`bucket.key` / `queueKey` / `modelId`），旧渠道/CLI 覆盖键（`channel:<id>` / `cli:<engine>` / `<engine>`）不再生效，未命中条目键时回落当前激活策略的 `maxConcurrencyPerCli`（开关开启且为正整数时）。
- **#77 低内存保护默认关闭 + 本地资源错免连坐 + 队列顺延修订**：新增默认关闭的全局设置 `memoryProtectionEnabled`（`false`），避免低内存机器默认 30ms 秒拒；所有本机资源/预算/金库故障（`SYSTEM_MEMORY_PRESSURE`、`PROCESS_BUDGET_BUSY` 等）在内/外层账号代理中一律豁免，绝不计入模型连败熔断或冷却；对 D11 做出受控修订——当 `autoFallbackOnLimit !== false` 且为全新非固定会话（未传 `sessionId`/`resumeJobId`、未观测到任何工具活动或输出副作用、非 Codex 原生 `review`）时，若当前模型不可用或在执行前真实失败，自动按「角色与队列」顺序向下顺延至下一个满足白名单、渠道启用、账号可用、非冷却、非升级与条目并发上限的健康备选；`autoFallbackOnLimit: false`、固定会话、显式指向已冷却模型、已产生副作用的轮次以及 Codex 原生审查仍严格保持原有不跨模边界。
- **#78 多窗口共用 `clientId` 隔离**：每个 MCP HTTP 会话将独立 `mcpSessionId` 注入上下文，用于隔离同 `clientId` 多窗口的幂等键（`conversationId` 优先、`mcpSessionId` 兜底）、`status.activeJobs` 归属标记以及省略 `jobId` 的 `interrupt`/`steer` 作用域；`poll`/`recover`/`ack` 强制校验 `clientId` 归属防跨客户端读取；`asyncBackgroundMode` 异步回执显式提示通过 `agent_relay_poll`（或门铃）接回结果。

## 2026-12-13 · 当前账号队列／角色边界（#62、#63）
- 行键与模型 ID 分离。旧队列与旧绑定兼容读，不批量重写真实用户文件。候选替补排除当前角色同 CLI 所有显式账号及已证实的同计费身份；只有明确硬限额、可安全交接时才替换，不因鉴权失败、瞬态故障或已观察到的写入盲重放。
- 白泽不再等同于只读沙箱。两角色均默认工作区写权限；仍禁止按角色名称推导越权许可，历史仅授予祝融的完全访问授权不外推给白泽。旧版 #50 的按角色准入条款不再生效。

## D1. 桌面形态：Tauri 2 轻壳 + 复用 Node.js 核心（方案 A）
- **决策**：采用 `desktop/src-tauri`（Rust + WebView2 + `tray-icon`）拉起并托管打包后的 `dist/daemon.mjs`，关闭窗口隐藏至系统托盘，显式点击托盘退出才终止受管守护进程。
- **理由**：安装包极轻（`a-stand.exe` ~6.3 MB，整包 ~7.7 MB），同时 100% 复用 v1 已打磨稳定的引擎适配、Prompt Cache 遥测、Worktree 并行、门铃巡检与耗时账本，避免 Rust/Go 全量重写风险。

## D2. 上游接入协议：Streamable HTTP 主力 + `stdio-bridge.mjs` 兜底
- **决策**：守护进程暴露 `/mcp` Streamable HTTP（Bearer / `X-Astand-Token` 鉴权），同时附带零依赖 `dist/stdio-bridge.mjs` 将 `stdin/stdout` JSON-RPC 转发至同一 `/mcp` 端点；桥进程在 `stdin` EOF 时仅退出自身，绝不关闭守护进程。
- **理由**：Antigravity、Codex CLI、Claude Code、Cursor、WorkBuddy 均支持本地 HTTP；`stdio` 桥兜底可规避 Cursor 本地 HTTP 偶发 OAuth 弹窗及老旧 MCP 客户端限制。

## D3. 上游初始化体验：通用注册码 + 一键 AI 接入 Prompt（替代首批硬编码适配器）
- **决策**：v2.0 不为各家 IDE 维护易碎的配置文件读写器，而是生成带 URL、Token、`stdio` 兜底命令与极简规则的一键 Prompt，由上游 AI 自行完成配置；首次 `initialize` 握手自动匹配内置品牌图标，允许手动改名与换图标。

## D4. Windows Tauri 编译目录默认隔离到 `%TEMP%\astand-tauri-target`
- **决策**：`scripts/package-desktop.mjs` 在 Windows 下未显式指定 `CARGO_TARGET_DIR` 时，默认指向 `%TEMP%\astand-tauri-target`。
- **理由**：规避 Windows Defender 受控文件夹访问在 `Desktop/` 下拦截 Cargo `build_script_build.exe` 调用 `rustc` 的环境坑，且支持秒级增量复用编译产物。

## D5. 门铃活配置动态重载 + 全局脱敏诊断日志体系
- **决策**：`scripts/wait-job.mjs` 轮询动态读取 `settings.json`（长任务巡检实时生效，显式 `--stall-sec` 仅在运行中配置变更后覆盖）；新增自动滚动的 `daemon-events.jsonl` 记录守护进程与上游通信事件，统一汇入设置页「一键导出脱敏诊断包」。

## D6. Worktree 安全双提交 + AOCI 索引维护
- **决策**：并行祝融只改工单内源码与测试，严禁触碰 `docs/` 与 `aoci*`；主 Agent 合并验收后先做 Commit #1（纯代码），再在同一基线统一更新 `docs/CURRENT.md` 与增量 AOCI 索引做 Commit #2。

## D7. 中途切换交接与全引擎统一上下文路径（2026-12-07 拍板）
- **决策**：① 所有引擎统一直接读取 `~/.astand/` 下真实路径，绝不往用户项目复制临时文件夹或改动用户 `.gitignore`/`.git/info/exclude`；② Codex 通过 `sandbox_workspace_write.writable_roots` 定向放开两个非密钥、非检查点子目录（托管技能目录 `~/.astand/extensions/skills/` + 纯文本交接副本目录 `~/.astand/handoff-logs/`，不含根目录 `secrets.json`、`worktrees/` 与守护进程信任的 `jobs/` 检查点），由提示词约束只读查阅；③ 中途 429/异常切模型时，原样传递原始 Prompt + 客观告知并附 `~/.astand/handoff-logs/<jobId>.log` 路径，不做小模型摘要、不禁止重写；前端任务图标直接用 `[前模型图标] → [后模型图标]` 展示接力，时间线原切换灰线支持点击展开看交接详情。

## D8. 全站 4 处统一额度微件与轻量化 3 时机刷新（2026-12-08 拍板）
- **决策**：① 后端 `GET /api/quotas` 下发 4 态 `displayMode`（`dual_ring` / `single_ring` 仅同时拿到剩余与总上限才画环 / `value_only` / `none`），前端仅在「左侧底栏 / Windows 托盘浮窗 / 模型供应商卡片与弹窗 / 角色与队列行与添加备选分组头」4 处复用（明确排除观测等统计页），供应商卡片与弹窗严禁画方框、统一圆形语言；② 额度刷新只走 3 时机（初次打开对齐双通道且覆盖全部已登录 CLI / 软件内安装登录后与 429·归零·报错立刻单刷 / 15～30 分钟低频安全保底 + 窗口重置补刷 1 次），日常调用优先靠本地缓存估算扣减，绝不做切窗 60 秒扫描或每次调用完就重刷。

## D9. A.stand MCP 7 接口边界与「人的控制权 > AI」（2026-12-08 拍板终版）
- **决策**：精简原有核心接口为 3 个（删除独立的 `agent_relay_review` 并入 `agent_relay_ask(mode: "review")` 保留 Codex 原生 `review/start` 审阅收益，保留 `agent_relay_poll` 与 `agent_relay_session`），新增 4 个受控管理与同步接口，**全套合计 7 个 MCP 接口**：
  1. **供应商/账号额度与队列调度**：查询本机已安装 CLI、已登录账号、实时额度与**仅用户手动勾选启用的模型清单**（附引导用户勾选提示），支持更新白泽/祝融队列顺序、模型配置与指定具体账号；
  2. **模型单价与缓存倍率同步**：查询**全部已发现模型**（含未勾选启用）的当前定价与倍率，支持批量写回 `输入 / 输出 / 缓存 / 倍率`；
  3. **技能与扩展管理（子 Agent Skills / 子 Agent MCP / 模板）**：支持查询、启停、调角色（白泽/祝融）与挂载模式（自动推荐 / 常驻注入 / 按需读路径）、本机路径导入或新建/更新；凭据/Token 脱敏绝不回传，不提供静默硬删除（仅停用）；
  4. **插件状态、测试与启停管理**：支持查询已装插件列表/启停/允许域名/`lastError`、切换启停、触发「测试插件」与「刷新配额」；严禁静默安装陌生 JS 插件、卸载插件或读取/导出插件明文凭据。
- **通用禁令**：绝不向 MCP 开放 CLI 安装、账号删除或任何明文密钥读取能力。

## D10. 第三方 API 默认宿主口径与 Meta Muse Code 暂不适配（2026-12-08 拍板）
- **决策**：① 自定义第三方 API 渠道统一通过 DeepSeek (`dsh`) 引擎承载调用，并在 `+ 添加 API 渠道` 弹窗中明确说明，避免用户误以为可挂载到 WorkBuddy 等其他 CLI；② Meta Muse Code 因 Windows 沙箱会在系统登录屏创建 `muse-sbx-r1` / `muse-sbx-u1` 本地账号，当前暂不适配；其余 21 个现有 CLI 暂全保留待实测。

## D11. 彻底砍掉「跨模型自动降级」+ 合并门铃早醒 + 推理参数降噪与首选可删（2026-12-08 拍板）
- **决策**：
  1. **只保留「同模型多账号轮换」，彻底禁止「跨模型自动降级」**：同一模型下配置多账号时，遇 429 限流 / 401 失效允许账号内自动顺延切号（同模型零质量损失）；一旦该模型及其全部可用账号均不可用或报错，**严禁后台偷偷跨模型降级成队列里的其他模型顶包**，直接标记冷却并结束当前任务，将报错与最新可用额度/冷却快照交回主 Agent 自主决断换模型重派。
  2. **合并门铃任一失败立即提前唤醒（`scripts/wait-job.mjs`）**：多任务合并监听时，只要任一任务进入 `error / failed / interrupted` 终态，门铃立即输出全部任务当前状态（标清谁失败、谁仍在运行）并提前 `exit 1` 唤醒主 Agent，避免干等其余长任务；主 Agent 可用剩余运行中 `jobId` 重新挂铃。
  3. **不支持推理参数同模型静默重试 + 「角色与队列」① 首选可删除**：遇 `Invalid model reasoning` 等模型不支持推理档位报错时，先剥离推理参数**同模型**静默重试 1 次（绝不跨模型），仍失败直接报错唤醒主 Agent；前端「角色与队列」第 ① 行「首选」右侧补 `×` 删除按钮，删除后原第 ② 行自动递补为新 ① 首选。

## D12. 网关和明确授权的保底（2026-12-13，隔离验收）

1. 对 D10 的增量：自定义 API 保留 DSH 直用，另可由已适配的 CLI 通过进程专属的回环网关接入。挂载身份、渠道模型和订阅模型不可混同。入口只转发到此次明确绑定的渠道；不监听公网，不写 CLI 配置文件。
2. 对 D11 的唯一例外：新普通派单对同模型所有可用账号的限额证据成立时，才使用用户显式选择的 T1/T2/T3 API。不是队列下一名；不配、清除后、T4 或关闭保底时不换。401、登录失效、插件估算、手动冷却、熔断均不是跨模型依据。现有会话、检查点、软纠偏或可能执行过操作的轮次禁止重播。原生 Codex 审查保留原生语义。
3. 临时纸条只改变上游下一次取到的策略偏好，高于固定话术，低于权限约束；保存、替换、清空使策略版本更新。新默认定时报平安为 0，原有配置沿用；不以“无活动”等同“进程已死”。
