# MiniMax Credits

补齐 MiniMax Code 非订阅积分余额与到期批次的只读配套插件，与原生 `minimax.mjs`
（官方 M Plan 5h/7d）互补：原生有用量时优先显示，两者通过宿主 #39 契约按
「引擎 + 账号」归并；未订阅或原生无可用量时，本插件的积分余额接管显示。

## 数据来源（已证实协议路径）

适配自 MIT 开源实现 **dsh-connect-minimaxcode**
（<https://github.com/JeffTsuiCUG/dsh-connect-minimaxcode>，`src/credits.ts`，
核查版本 `0.12.1`，HEAD `eb84694bd98342d1fcdab5888882fe933ac0e2f6`，MIT，
Copyright (c) 2026 Jiafeng Xu；完整许可见随包 `LICENSE`）：

- 余额：`POST https://agent.minimax.cn/matrix/api/v1/commerce/get_membership_info`
  （body `{}`），取 `op_credit_summary.total_remaining_amount`。
  旧字段 `opcredit_balance` / `total_remains_credit` 已迁移账号恒为 0，仅在
  summary 整体缺失时回退，不参与已迁移账号的余额判定。
- 到期批次：`GET https://agent.minimax.cn/minimax-cloud/api/v1/credit/details?page_number=1&page_size=100`，
  取每笔 `details[]` 的 `remaining_amount` + `expire_at_ms`（仅剩余 > 0 且未到期）。
- 国际版主机 `agent.minimax.io` 与同一路径来自上游 `MINIMAX_ACCOUNT_HOSTS`
  常量映射；上游 README 明示国际版未经真机验证，本插件同样仅作代码路径，
  在整波真机预算中复核后才宣称可用。

## 凭据边界

- 仅经宿主精确 credential broker 读取已登录宿主 profile 的
  `~/.minimax/auth/prod/<cn|en>/mcode-public/auth.json` 中 OAuth access token；
  插件 worker 为 domain-scoped internal 槽位，**不可直读明文**、不可写入，
  宿主按域名精确注入 `Authorization: Bearer`。
- 只读：不登录、不续期、不回写 `auth.json` / `auth-state.json`，不改外部配置。
  Token 已过期时如实报未登录状态，请打开 MiniMax Code App 让其自行续期。
- 仅允许精确域名 `agent.minimax.cn` / `agent.minimax.io`，沿用宿主 TLS 校验、
  DNS 钉扎与同源重定向边界；凭据不进日志、快照、SSE/UI 或文档。

## 形态契约

- 余额走共享 `value_only`（纯积分，无可证总额不画百分比环）；
  到期日与多批次走 #39 共用 `expiresAt` / `expiryBatches` 字段。
- CN 槽位按 manifest `quotaBinding`（引擎 `minimax` + 宿主观测凭据摘要）与原生
  同账号归并；EN 读数在真机验证前保持独立 advisory 行，不冒充官方账号。
- 余额为 0 时如实显示 `0 credits`，不造假绿；无字段时报 `unknown`；
  401/403 报未登录；台账读不到只丢批次、不丢余额。
