# 上下游自动适配

## 1. 触发口令

用户说「检验上下游」「跑一下上下游自动适配」「适配新 CLI」或同义请求时执行。默认交付是只读体检和修改建议。用户已明确要求实施时才进入相应改造范围。

## 2. 前置检查

在仓库根目录运行以下命令。记录当前分支、提交、工作区既有改动、Node 版本及本机发现的宿主和 CLI。保留用户现场，不切分支、不清理目录。Node 依赖不齐时记录受阻项目，继续能完成的静态核对。

```powershell
git status --short --branch
git log -n 3 --oneline
node --version
node scripts/check-adapters.mjs
```

脚本支持 `--json`，沿用 `ASTAND_DATA_DIR`、`PLUGIN_DATA` 或用户目录下的 `.astand`。只读已有配置与缓存，只向本机回环地址发健康检查，限制超时并禁止重定向。不新建客户端，不执行自定义命令，不发模型请求，不登录、不刷新额度、不修改任何配置。错误码 1 表示核验发现错误。未安装、无样本或服务未启动须在报告中单列。

## 3. 固定步骤

1. **上游逐家核对。** 以 `src/core/upstream/index.mjs` 为入口，遍历宿主清单。分别记录目录、MCP 条目、规则块、Skills、客户端启用状态、历史握手和当前回环健康结果。端口正确且数据目录身份相符才算本机服务可达。历史握手不能证明当前宿主在线。对照协议配置和显式覆盖，核对终端异步门铃或 MCP 阻塞与 `agent_relay_poll` 回收。配置冲突只给原因，不自动写入或剥离。
2. **下游逐家核对。** 对照 `src/core/cli-catalog/manifest.mjs`、自定义声明和本机可执行文件，核对命令、参数、协议、模型来源、会话续接与恢复降权。比较可得版本、分账号模型缓存及真实模型 ID，剔除旧虚拟槽，保留长数字、大小写及供应商前缀。渠道挂载与原生订阅分开核对。对用户点名的新 CLI，补看本机随包帮助、官方文档和已提供的握手样本，查证是否支持 MCP 客户端、ACP 服务端、模型枚举及凭据隔离。
   - **版本更新或模型样本缺失时单独核验。** 全量巡检只读，`scripts/check-adapters.mjs` 不启动真实 CLI。发现某个下游 CLI 已更新或缺少模型样本后，单独对该引擎执行一次「模型供应商 → 详情 → 重新获取模型」。也可通过已认证的本机守护进程调用 `POST /api/cli-engines/{engineId}/models/refresh`，两种方式选一种，禁止批量调用或用全局强制检测替代。该操作可能启动目标 CLI 并更新本地模型缓存。
   - 记录引擎、版本、耗时和有效模型数。须确认未超时、目标引擎匹配、`ok=true`、`status` 为 `updated` 或 `unchanged`、`count > 0`，且返回快照或详情中的当前账号有真实模型 ID。`unchanged` 表示本次确实查到同一批模型。失败、空结果或只看到旧缓存均不算通过。内置清单、无枚举能力、未安装、缺授权或无法连接时单列原因，继续检查其余项目。
3. **逐家核对额度和前端。** 对照 `cli-catalog/quotas.mjs` 的主动读取、被动状态、插件或人工提示，与 `quotas/providers/` 的实际注册逐一匹配。读取已有额度样本，检查提供方、区域、账号及渠道归属。用固定样本经过 `quotaSnapshot → unifiedQuotaItems → renderQuotaWidget` 校验双环、单环、零余额和无读数。只有真实百分比或有效分母能画环。缓存只能证明历史状态，不能断言厂商当前在线、授权有效或额度接口可用。
4. **隔离回归。** 使用仓库已有依赖和临时目录，执行下列测试。遇到异常记下范围，继续其他项。需要实时授权、付费、写入厂商目录或会触发自动升级的探测一律标为待验证，禁止为补齐结论绕过授权。

```powershell
node --test --test-timeout=90000 --test-concurrency=1 scripts/test-adapters.mjs scripts/test-cli-model-refresh.mjs scripts/test-upstream-hosts.mjs scripts/test-pool-a-49-adaptive-wake.mjs scripts/test-engine-pool-memory.mjs scripts/test-wave3a-acp-lifecycle.mjs scripts/test-resume-sandbox-tightening.mjs scripts/test-quota-capabilities.mjs scripts/test-quotas-ledger.mjs scripts/test-quota-widget-labels.mjs
```

5. **新增适配的标准增补清单。** 巡检阶段只列差距，收到「改」后按以下顺序实施。
   - 上游先确认厂商支持的 MCP 传输、配置位置和作用域，再增补 `upstream-hosts/catalog.mjs` 声明与 `clients-presets.mjs` 匹配。默认轮询，有可靠后台唤醒证据才声明门铃。复用配置校验、写前备份、原子替换和冲突熔断。用隔离样例验证配置、重复更新、安全剥离、握手及取回结果。
   - 下游先增补命令、参数、模型和隔离能力声明，再复用 `core/downstream/` 与 `engines/` 对应协议。按需增加厂商特有的解码、鉴权探测和只读额度提供方。声明不支持的能力，补模型缓存、账号隔离、超时回收、续接与四态投影回归。不向下游原配置写入适配参数。

## 4. 人工卡点

全程不设中途硬卡点。某家未安装、未登录、超时或证据不足，记录原因后继续核完其余上下游。全部跑完后一次性交付，等用户明确说「改」再动手改代码。

## 5. 输出与验收标准

用大白话分别列出上游和下游的「需要改」「不用改」「证据不足」清单。区分代码问题和本机配置问题，给出每项依据、影响、建议动作、检查总数与失败数。每个宿主和每个内置或有效自定义 CLI 都要有归属，缺少实测证据不标通过。报告只写必要版本、计数和状态，禁止带出 Token、授权头、账号明文、私有路径和自定义参数。最后再看一次 `git status --short --branch`，确认巡检未改动工作区。
