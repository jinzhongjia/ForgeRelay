# 调试数据拉取（pnpm data:pull）

把 Hub 的运行数据（设备、仓库、触发运行、执行、审计等）用只读 API Key 拉回本机，
存成一份可离线查询的 SQLite 快照，方便排查问题、统计和写复盘。服务端只通过
`GET /panel/api/debug/tables` 与 `GET /panel/api/debug/snapshot` 两个端点导出数据
（列白名单见 `docs/auth-plan.md` §6、`src/panel/api/debug.ts`），本机脚本是
`scripts/data-pull.mjs`（`pnpm data:pull`）。

## 1. 在面板创建 API Key

1. 登录面板，打开「账户」页（`/panel/account`）的「API 密钥」卡片。
2. 点击「创建 API 密钥」，填写名称（例如 `debug-pull`），在「有效期」下拉框选择
   1 小时 / 8 小时 / 1 天 / 7 天 / 30 天 / 90 天（默认 30 天），并输入一枚新鲜的
   验证器 TOTP 验证码（创建必须过 TOTP）。
3. 页面会一次性显示完整密钥（形态 `frk_…`）。**关掉对话框后无法再查看**，
   立刻复制保存到本机钥匙串（下一步）；不要写进聊天记录、截图或代码仓库。

该 Key 的作用域固定为 `debug:read`：只能 `GET /panel/api/debug/*`，
不能登录面板、不能改任何数据、在其他任何路径上一律 401。服务端只保存
Key 的 HMAC，数据库里没有明文。

## 2. 把 Key 存入 macOS 钥匙串

Keychain 中的服务名是 `forge-relay`、账号名是 `debug-api-key`，脚本按此读取：

```bash
# 交互输入，避免把明文留在 shell 历史里
read -s KEY
security add-generic-password -s forge-relay -a debug-api-key -w "$KEY"
unset KEY
```

也可以用「钥匙串访问」App 手动新建一条通用密码（服务 `forge-relay`、
账户 `debug-api-key`）。验证条目存在时**不要**直接运行
`security find-generic-password ... -w`（那会把明文打印到终端），用：

```bash
security find-generic-password -s forge-relay -a debug-api-key -w >/dev/null && echo ok
```

例外：环境变量 `FORGE_DEBUG_API_KEY` 优先级更高（设置了就用它、不读钥匙串），
主要供测试/CI 使用；日常使用后请确保它没有残留在 shell 环境里。

## 3. 拉取

```bash
pnpm data:pull
# 默认拉取 https://paseo-forge-relay.nvimer.org
FORGE_HUB_URL=https://paseo-forge-relay.nvimer.org pnpm data:pull
# 本地调试（wrangler dev）允许 http，仅限 127.0.0.1/localhost
FORGE_HUB_URL=http://127.0.0.1:8787 pnpm data:pull
```

脚本行为：

- 从钥匙串（或 `FORGE_DEBUG_API_KEY`）读 Key，**永不打印**；所有错误输出都会
  先把 Key 脱敏。远程地址必须是 https（http 只允许本机回环地址），防止明文发送。
- 先 `GET /panel/api/debug/tables` 拿表清单与行数，再对每张表用
  `GET /panel/api/debug/snapshot?table=...&limit=1000&cursor=...` 逐页拉完
  （服务端每 Key 限流 60 次/分钟，脚本遇 429 会按 `Retry-After` 等待并重试同一页）。
- 写到 `.debug-data/<UTC 时间戳>/`：
  - `snapshot.json`：全部表与行数据的 JSON 快照；
  - `hub.sqlite`：用 Node 26 的 `node:sqlite` 建库，schema 来自真实的
    `src/db/schema.ts` 的 `migrate()`（Node 类型剥离导入）：按真实列类型把
    每张导出表重建为恰好是 API 允许导出的列、删掉未导出的表，再写入行数据——
    因此本地文件里既没有被排除的表，也没有被排除的列（不是留空，是根本不存在）。
- 目录权限 0700、文件 0600；只保留最近 5 次拉取，旧的自动删除。
- `.debug-data/` 已在 `.gitignore` 中。注意快照里含 webhook payload、prompt、
  运行上下文等运行数据，仍按敏感数据对待：不要提交、不要随手分享整包文件。

本地集成测试覆盖：`pnpm e2e` 的 (s) 步会创建一枚 debug Key 并真实运行
`pnpm data:pull` 拉本地 `wrangler dev`，断言快照与 SQLite 里没有排除的表/列、
没有 daemon 凭证校验值、行数大于 0、权限正确。

## 4. 查询

```bash
sqlite3 .debug-data/<时间戳>/hub.sqlite
```

常用查询（时间都是 epoch 毫秒）：

```sql
.tables
SELECT slug, status, connected, last_seen_at FROM daemons;
SELECT id, status, repo_full_name,
       datetime(created_at / 1000, 'unixepoch', 'localtime') AS created
FROM trigger_runs ORDER BY created_at DESC LIMIT 20;
SELECT action, actor, target,
       datetime(at / 1000, 'unixepoch', 'localtime') AS at
FROM audit_log ORDER BY id DESC LIMIT 50;
SELECT COUNT(*) FROM receipts WHERE status = 'dropped';
```

## 5. 排除的表与列（以及为什么）

原则：服务端用一张声明式列白名单导出。**新列默认不导出**，必须人工确认安全后
加进 `src/panel/api/debug.ts` 的白名单才行。以下内容永远不导出：

永远不导出的表：`accounts`、`recovery_codes`、`sessions`、`mfa_challenges`、
`api_keys`、`rate_limits`、`pending_setup`、`pending_totp`、`enrollment_tokens`、`pairing_keys`、
`token_leases`、`installation_token_cache`。
原因：密码哈希、验证码恢复码哈希、会话/MFA 挑战、API Key 哈希是登录凭据材料；
enrollment/pairing 的校验值与 token 缓存/租约是可被用来冒充设备或 GitHub App
的存活凭证。调试数据不需要它们。

不导出的列：

| 列 | 原因 |
| --- | --- |
| `daemons.credential_verifier`、`daemons.idempotency_key`、`daemons.machine_id` | 设备凭证校验值与注册幂等键，泄漏可冒充/重放配对 |
| `executions.completion_token_hash` | 执行完成凭证的哈希，不导出 |
| `executions.launch_intent` 里的 `env` 对象 | step 环境变量可能携带凭据；API 导出时会把 `env` 整个删掉，其余结构保留 |
| `executions.sent_prompt` | 按 issue #35 导出（只含 `{prefix, step, suffix}` 提示词文本，导出时重新序列化并丢弃其他字段；不含 env/token/MCP 请求头） |
| `pending_rpcs.payload` | RPC 请求载荷可能含敏感参数；只导出状态/响应等元数据 |
| `receipts.signature_hash`、`trigger_runs.review_key` | 签名与去重校验材料，无调试价值 |
| `trigger_runs.debounce_until`、`debounce_started_at`、`push_updated_at`、`push_before_sha`、`push_head_sha` | issue #32 PR 推送防抖/排序内部状态，默认不导出（等待时间通过面板 API 的 `debounceUntil` 条件暴露） |

`meta` 表只导出显式白名单的键（schema 版本、同步状态、下次同步/对账时间），
其余键一律不带出。每次导出调用都会写审计（`debug.export`，经 API Key 时
actor 为 `apikey:<prefix>`）。本地 `hub.sqlite` 在导出基础上更进一步：
被排除的表与列在本地文件中根本不存在（脚本用真实 schema 建库后删表/重建）。

## 6. 吊销与轮换

- 面板「账户」页「API 密钥」列表里点「吊销」即可（立即失效，之后用它拉取返回
  401），或等它到期（创建时必须从有效期下拉框选择；列表会把短于一天的有效期显示为
  小时/分钟，并把已过期密钥标为「已过期」）。吊销、创建、使用都写审计。
- 怀疑泄漏时先在面板吊销，再在钥匙串删除本地副本：
  `security delete-generic-password -s forge-relay -a debug-api-key`
- 轮换就是「建新 Key → 存入钥匙串 → 吊销旧 Key」，不需要改任何配置，
  因为脚本只认钥匙串里那一条当前 Key。

## 7. 常见失败

- `no debug API key found`：钥匙串里没有条目、也没有
  `FORGE_DEBUG_API_KEY`。按第 1、2 节创建并存入。
- `HTTP 401`：Key 过期、已吊销、复制不全，或连错了环境（拿生产 Key 拉本地）。
- `refusing to send ... over plaintext http`：远程地址用了 http；
  改为 https，本地地址只认 `127.0.0.1`/`localhost`。
- 拉取中途 429：脚本会自动等待重试；若反复出现，先确认没有其他进程在用
  同一枚 Key 高频拉取。
