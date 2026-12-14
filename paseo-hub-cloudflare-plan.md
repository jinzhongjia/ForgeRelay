# Paseo Hub 在 Cloudflare Workers 上的完整方案

## 0. 结论摘要

| 问题 | 结论 |
|---|---|
| 运行形态 | 无状态 Worker（面板/API/webhook 入口）+ Queue（持久化分发）+ D1（全部持久状态）+ 每台 daemon 一个**可休眠** Durable Object（只托管该设备的 WebSocket 连接） |
| 常开对象 | **0 个**。本方案只有 GitHub 入站触发，没有任何出站长连接需要守着 |
| DO 数量 | 3 台设备 = 3 个休眠 DO（或合并为 1 个，效果相同；分开是为了故障隔离） |
| Cloudflare 月成本 | **$5（已付的 Workers Paid，属固定共享成本）+ 边际 $0**。第 8 节定理 T10 给出含额证明 |
| 安全等级 | webhook HMAC-SHA256 验签（GitHub 协议固定，不可升级）；所有自选密码学一律 256 位安全等级：HMAC-SHA256 pepper 验证器、RS256 App JWT、TLS 1.3、面板由 Cloudflare Access + WebAuthn 把关、审计日志哈希链 |
| 管理面板 | 设备配对/权限、GitHub 连接与仓库订阅、收件规则（事件×仓库×发送者）、触发器编辑器（含模拟器）、活动、未匹配事件收件箱、安全中心、配额监控、备份恢复。第 6 节详细设计 |

范围约束（按需求方确认）：只服务自用；设备 3 台（Linux、Windows 等）；场景为 GitHub 的 issue / 评论 / PR 触发 → 派发到指定设备 → agent review 或修复并开 PR；不做 Slack/Discord；agent token 消耗不在本方案成本范围内。

---

## 1. 现有代码分析（移植的依据）

所有结论都以 `getpaseo/hub` 现有代码为准。关键组件与 Cloudflare 形态的映射：

| 现有组件 | 代码位置 | 现有机制 | Workers 替代 |
|---|---|---|---|
| HTTP 入口 | `src/index.ts:305-342`、`src/http/hub-server.ts`（`node:http` `createServer` + `listen` + SIGTERM 排空） | 常驻进程自监听 | Worker `fetch` 路由；静态资源走 Workers Static Assets（免费不限量）；TanStack 的 handler 本来就是 `fetch` 形态（`src/start-server.ts:24-29` 的 `default { fetch }`），直接复用逻辑 |
| Webhook 验签 | `src/triggers/github/webhook.ts:180-239` | 有界读取 1 MiB、HMAC-SHA256 + `timingSafeEqual`、头校验、Zod 解析；未配置 secret 时一律拒绝（503 fail-closed，`:69-72`） | 同算法用 WebCrypto 重写；逻辑分支逐条对应（见定理 S1） |
| 事件归一化与分类 | `webhook.ts:324-354`、`classification.ts` | 8 种语义事件：`issue_created`、`pull_request_created`、`pull_request_ready_for_review`、`pull_request_synchronized`、`issue_comment_created`、`pull_request_comment_created`、`issue_label_added`、`pull_request_label_added` | 纯函数原样移植到 Worker 入口 |
| 回执去重 | `src/db/schema.ts:76-86`（唯一键 `(organization_id, delivery_id)` 与 `signature_hash`）、`src/db/trigger-acceptance.ts:614-648`（`onConflictDoNothing` claim） | 事务内先 claim 回执，重投递只 replay 不重建 | D1 相同唯一键 + `INSERT OR IGNORE`（定理 T2） |
| 路由解析 | `trigger-acceptance.ts:92-163` | 按 connection + resource 路由到 project 的活动配置修订版 | D1 `project_trigger_routes` 表同构 |
| 触发器匹配与授权 | `src/triggers/github/match.ts:115-130`（无 allowlist 默认拒绝）、`src/config/compiler.ts:1458-1483`（保存期强制 `from_users`/`author_associations` 非空的编译期校验） | 双层 allowlist：保存期校验 + 运行期 `admitsActor` 默认拒绝 | 纯函数移植；面板复用同一 Zod schema（定理 S2） |
| 运行受理幂等 | `src/db/workflow-intake.ts:12,43-57`：`trigger_runs` 唯一键 `(receipt, project, trigger)`、`ON CONFLICT DO NOTHING`，steps/wakeups 同样幂等插入 | 三级幂等插入 | D1 相同唯一键（定理 T3） |
| 工作流引擎轮询 | `src/workflows/engine.ts:51,118`（250ms `setInterval`）、租约 30s（`:50`）、离线重试 30s（`:56`）、`waitingForDaemonId`（`schema.ts:587-597` 注释"持有连接的 worker 在下个 tick 认领"） | 轮询 + 租约的可靠派发语义 | Queue 消费触发 + DO Alarm 精确唤醒 + D1 wakeup 表保留租约语义；轮询取消，语义不变（定理 T6） |
| daemon 连接注册表 | `src/daemons/registry.ts`：内存 `Map`、`WebSocketServer({noServer:true})` + `handleUpgrade(request, socket: Duplex, head)`、代际 fencing（`:110,588-596`）、权限不符即关 4403（`:402-413`） | 单进程内存注册表 | 每 daemon 一个 DO：hibernatable WebSocket + DO SQLite 存代际与状态；桥接逻辑一一对应（定理 T7） |
| daemon RPC | `src/daemons/agents/index.ts:284-305`：随机 `requestId` + 30s 超时 pending 表；`create_agent` 带 `idempotencyKey`（`:159`） | 内存 Promise 等待回复 | 写前落盘 pending 记录 + 按 `requestId` 对账 + Alarm 超时（定理 T7） |
| 确定性执行 ID | `src/daemons/lifecycle.ts:1805-1826`：`executionId = UUIDv5式哈希(triggerRunId, revision, triggerName, stepRunId)`；`insertAgentExecutionIfAbsent` | 派发意图确定性 → 重试天然幂等 | D1 主键相同哈希（定理 T4） |
| daemon 侧创建去重 | `paseo` 仓库 `packages/server/src/server/creation/index.ts`：按 `(kind, key)` 指纹的 receipt 去重，同 key 同指纹返回同一 snapshot | daemon 侧 AgentsMgr 幂等创建 | 不变，两层幂等叠加（定理 T4） |
| 执行截止期 | `lifecycle.ts`：硬截止 + 空闲截止，每次事件刷新并重新布防（`armExecutionDeadline`、`refreshAgentIdleDeadline`），重启时 `recoverAgentExecutionDeadlines` 扫描恢复 | `setTimeout` 布防 | 截止时刻存 D1；DO Alarm 布防到最早截止；唤醒时扫描恢复（与现有恢复逻辑同构） |
| GitHub token | `src/auth/github.ts`：App JWT RS256（`:193-209`，10 分钟）、安装 token 缓存（`:57,74-92`，提前 60s 刷新）、scoped token（`:102-117`，限定 repo+权限）、撤销（`:119-127`） | 内存缓存 + 作用域 token | Worker 用 WebCrypto 签 RS256；token 缓存落 D1（过期校验与现有逻辑相同）；作用域不变（定理 S4） |
| token 租约与撤销重试 | `src/execution-authority/index.ts:77,285-353`：租约持久化、指数退避重试撤销、到达 `expiresAt` 后删除（`:330-332`） | 进程内定时器 + 重试时间持久化 | 租约存 D1，Cron/Alarm 按 `next_attempt_at` 重试——算法即现有算法，只是把"定时器"换成持久化时间（定理 S5） |
| 回帖与 reaction | `src/triggers/github/reply.ts`、`provider.ts`（Octokit） | 安装 token 发评论 | `fetch` 调 GitHub API（token 同上） |
| 嵌入式数据库 | `src/db/runtime/internal/embedded.ts`（PGlite 落盘）+ 文件锁 `data-directory-lock.ts` | 单进程独占目录 | D1（无需文件锁：靠唯一键与 DO 串行化） |

daemon 侧协议不变（`paseo` 仓库 `relationship-remote.ts`）：daemon 出站 `wss` 连 Hub 并排障——用 `Authorization: Bearer <credential>`、`x-paseo-daemon-id`、`x-paseo-session-protocol: 1` 头，每 10s ping、45s 无 pong 自断。Workers 侧 DO 的 hibernatable WebSocket 对入站 ping 由运行时自动响应或唤醒处理，延迟毫秒级，远小于 45s 超时。

---

## 2. 目标架构

```
                          ┌──────────── Cloudflare 账号（Workers Paid，固定 $5，与其他项目共享）─────────────┐
GitHub webhook ──▶ Worker │ POST /webhook                                                              │
 (HMAC 验签)              │   └─ D1 事务: 回执 claim（唯一键）+ outbox 行         ─┐                        │
                          │   └─ 入队 receiptId（at-least-once）                │                        │
                          │ Queue 消费者 Worker                                  ▼                       │
                          │   └─ 路由+分类+匹配（移植 match.ts/classification.ts）                          │
                          │   └─ D1: trigger_run/steps/wakeup 幂等受理（唯一键）                            │
                          │   └─ 按 daemon slug 找 DO：stub.dispatch(runId)  ──▶ DaemonDO[i]（可休眠）     │
                          │ 面板/API Worker（Cloudflare Access 保护）                                      │
                          │ Cron（每分钟）：outbox 补投、租约撤销重试、截止期扫描、回执保留清理、审计锚点      │
                          └─────────────────────────────────────────────┬───────────────────────────────┘
                                                                        │ wss（daemon 出站长连接，DO 托管）
                                          ┌─────────────────────────────┼─────────────────────────────┐
                                          │  DaemonDO[linux]   DaemonDO[windows]   DaemonDO[设备3]     │
                                          │  SQLite: 代际、pending 记录、待发任务游标                    │
                                          └─────────────────────────────┬─────────────────────────────┘
                                                                        ▼
                                                              设备上的 Paseo daemon
                                                              （agent 在此执行、跑测试、开 PR）
```

### 路由表

| 路由 | 处理 | 鉴权 |
|---|---|---|
| `POST /webhook` | GitHub webhook（限定来源 头+HMAC） | HMAC-SHA256（协议固定） |
| `GET/POST /api/daemons/enroll`、`PATCH/DELETE /api/daemons/{id}` | daemon 配对/改权限/吊销（与现有 `registration.ts`、`relationship-remote.ts` 契约一致） | 一次性 enrollment token（配对）/ daemon credential（其余） |
| `WS /api/daemons/socket` | daemon 长连接，转发到对应 DO | Bearer credential + daemon-id 头，DO 内验签比对 |
| 面板静态资源 + `/api/*`（server functions） | 管理面板 | Cloudflare Access 身份 + 组织 capability + CSRF（见第 5 节） |
| `/agent-executions/{id}/mcp` | agent 完成回调（`finish_execution` 等工具，与现有一致） | 按执行派生的 HMAC token（沿用 `completion-token.ts` 构造） |

### 关键流程（以"评论派发修复并开 PR"为例）

1. 你在某 issue/PR 评论（触发器过滤器匹配、发送者在 `from_users` 内）。
2. Worker 验签 → D1 claim 回执（唯一键）→ 同一事务写 outbox → 入队 → 回 GitHub 200。崩溃在任何一步之间：未回 200 则 GitHub 重投；已落库未入队则 Cron outbox 补投（定理 T5）。
3. Queue 消费者匹配触发器，在 D1 幂等受理 run（唯一键），steps + wakeup 落库。
4. 消费者按目标 daemon 调用其 DO 的 `dispatch(runId)` RPC（唤醒休眠 DO）。DO 从 D1 读执行意图 → 写 pending 记录 → 发 `create_agent`（`idempotencyKey = executionId`，确定性）→ 布防 Alarm。
5. daemon 离线时：任务停留在 wakeup 表 `waitingForDaemonId`，DO 在 daemon 重连的 `server_info` 到达时扫描补发；到硬截止仍未派发则由 Alarm/Cron 置 `timed_out`（有界终止，定理 T6）。
6. 执行期间每条 daemon 消息唤醒 DO 处理后继续休眠；空闲/硬截止由 Alarm 布防，到期置失败并触发回帖逻辑。
7. agent 完成、push 分支、开 PR 后回帖链接（Worker 用作用域安装 token 调 GitHub API）；token 租约在执行终态后由 Cron 撤销（指数退避，过期自动失效兜底）。
8. 新 PR 的 webhook 触发 review 触发器；按 `(repo, pr_number, head_sha)` 去重键受理，同一 SHA 只 review 一次（定理 T3 的扩展键）。

---

## 3. 数据模型（D1，子集同构移植）

只移植本场景需要的表，唯一键与现有 Postgres schema **逐一对应**——定理依赖的正是这些唯一键：

| 表 | 关键唯一键（与现有 schema 对应） | 说明 |
|---|---|---|
| `provider_event_receipts` | `UNIQUE(organization_id, delivery_id)`、`UNIQUE(signature_hash) WHERE NOT NULL`（`schema.ts:80-86`） | 回执；`payload` 存 JSON 文本 |
| `trigger_runs` | `UNIQUE(provider_event_receipt_id, project_id, configured_trigger_name)`（`schema.ts:471-475`） | 运行；另加 review 去重键 `UNIQUE(repo, pr_number, head_sha, trigger_name)`（部分索引，仅 review 类触发器写入） |
| `workflow_step_runs` | `UNIQUE(trigger_run_id, ordinal)`、`UNIQUE(agent_execution_id)`（`:559-563`） | 步骤 |
| `workflow_wakeups` | 主键 `trigger_run_id`；`waiting_for_daemon_id` 索引（`:584-597`） | 待派发标记与租约 |
| `agent_executions` | 主键 = 确定性执行 ID（`lifecycle.ts:1805`）；`completion_token_hash` 只存哈希 | 执行状态、截止期、launch intent（JSON） |
| `daemons` / `machines` | `UNIQUE(machine_id)`、`UNIQUE(organization_id, slug)`（`:666-668`）；`credential_verifier`（只存验证器） | 设备注册与权限 |
| `daemon_enrollment_tokens` | token 只存哈希 + 过期时间，消费即删行 | 配对一次性令牌 |
| `github_connections` / `github_repositories` | `UNIQUE(installation_id)`（`:986`）、`UNIQUE(connection_id, repository_id)` | 仓库订阅范围 |
| `project_trigger_routes` | `UNIQUE(...)` 形状键（`:245`） | repo → project/修订版路由 |
| `config_revisions`（合并 projects/revisions/triggers 八表为三表） | `(project_id, version)` 唯一（`:207`） | 触发器配置版本化（面板保存即新版本，恢复旧版 = 指过去版本） |
| `execution_leases` | 主键 `execution_id`；`next_attempt_at`、`expires_at`、`revoking` | GitHub token 租约与撤销重试（对应 `execution-authority`） |
| `installation_token_cache` | 主键 `installation_id`；`expires_at` | 安装 token 缓存（提前 60s 失效刷新，同现有逻辑） |
| `audit_log` | 主键递增序号；`prev_hash`、`chain_hash` | 审计哈希链（第 4.5 节） |
| `outbox` | 主键 `receipt_id`；`dispatched_at IS NULL` 部分索引 | 补投扫描 |

类型映射：`uuid→TEXT`、`timestamptz→INTEGER`（epoch ms）、`jsonb→TEXT(JSON)`、`boolean→INTEGER 0/1`。不需要 FK 级联与 advisory lock：并发由"唯一键 + D1 写串行化 + 每 daemon 状态归单个 DO 串行"三者覆盖（第 7 节公理 A2/A6）。

---

## 4. 安全设计

### 4.1 威胁模型与安全目标

要证明的边界（第 8 节定理 S1–S6 在此模型内成立）：

- **攻击者**：(a) 未认证的互联网攻击者（可任意发 HTTP/WS 请求、伪造 GitHub 事件）；(b) 非白名单的 GitHub 用户（可发真实 issue/评论/PR）；(c) 仅能读取 D1 备份的攻击者（离线爆破）；(d) 被吊销的旧 daemon 凭证持有者。
- **不在模型内**（必须明说，否则"证明"无意义）：Cloudflare 账号本身被攻陷、设备本机被攻陷、被白名单的本人账号被盗。后两类由平台与本人设备安全负责；Hub 的安全目标在"入站面不可伪造、不可越权派发、凭证泄漏半径最小"。
- **信任根**：Cloudflare 账号与 Access IdP、GitHub 官方端点、daemon 设备本地密钥。

### 4.2 密码学清单（自选算法一律 256 位安全等级）

| 用途 | 算法 | 参数 | 说明 |
|---|---|---|---|
| GitHub webhook 验签 | **HMAC-SHA256** | 密钥 32 字节 CSPRNG；`subtle.verify` 或常量时间比较 | GitHub 协议固定 `X-Hub-Signature-256`，没有更强可选项；防伪造靠 HMAC 的 EUF-CMA 安全性（定理 S1）。附带防重放：`delivery_id` 与 `signature_hash` 双唯一键（定理 T2） |
| daemon 凭证验证 | **HMAC-SHA256(pepper, credential)** 存验证器 | credential 为 32 字节随机；pepper 为 32 字节、只存于 Cloudflare Secret（与 D1 不同信任域） | 现有实现是裸 SHA-256 验证器（`registry.ts:662`）。升级为带 pepper 的 HMAC：D1 单独泄漏（情形 c）时，攻击者既无 pepper 也面对 256 位熵空间，离线验证概率 ≤ q/2²⁵⁶（定理 S3） |
| enrollment 一次性 token | 32 字节随机，库内只存 HMAC 验证器；10 分钟过期；消费事务内删除 | 单次配对码 | 与现有一致的两段式（enroll 时 daemon 提交自带 credential 与其验证器，Hub 只存验证器永不见明文） |
| 执行完成 token | **HMAC-SHA256(server_secret, executionId)** 派生（沿用 `completion-token.ts:4-6` 构造） | 库内只存其 SHA-256（现为裸哈希；在 pepper 方案下改为 HMAC 存储哈希） | agent 回调 `/agent-executions/{id}/mcp` 时常量时间比对；token 与执行一一绑定，跨执行不可复用（HMAC 输入含 executionId） |
| GitHub App JWT | **RS256**（RSASSA-PKCS1-v1_5 + SHA-256，WebCrypto `sign`） | GitHub 签发的 RSA 私钥（协议固定 RS256）；有效期 600s、`iat` 回拨 60s（与现有 `auth/github.ts:198-208` 一致） | GitHub 只接受 RS256，无升级空间；靠短有效期 + iss 最小声明补偿 |
| GitHub 安装 token | GitHub 签发，作用域 = 仓库白名单 × 权限白名单（`mintInstallationAccessToken`） | 最长 1 小时（GitHub 上限）；执行后主动撤销 | 最小权限由构造保证（定理 S4） |
| 传输层 | **TLS 1.3**（ECDHE + AES-256-GCM 或 ChaCha20-Poly1305） | 区域设置最低 TLS 1.2、优先 1.3；HSTS；面板域名再叠加 Cloudflare Access | daemon 的 `wss` 与所有 API 均在此之上；WS 握手另有 Bearer 验证（纵深防御） |
| 面板登录 | **Cloudflare Access + WebAuthn（FIDO2/passkey）** | IdP 侧 MFA；Worker 校验 Access JWT（JWKS 验签，RS256） | 系统内**不存任何密码**，消除口令存储与爆破面；这是"最高等级认证"在 Worker 上的正解 |
| 审计日志完整性 | **SHA-256 哈希链** | 每条 `chain_hash = SHA256(prev_hash ‖ canonical(record))`；每日 Cron 把链头写入外部锚点（私有 GitHub 仓库的一次提交） | 篡改不可检测的前提被锚点消除（定理 S6） |
| 会话 Cookie | `__Host-` 前缀、Secure、HttpOnly、SameSite=Lax | 变更类请求另加 Origin + 自定义头校验（同现有 `rejectCookieMutation`） | CSRF 纵深 |
| 随机数 | `crypto.getRandomValues`（≥256 位） | 所有 token/密钥 | 禁止可预测源 |

**明确禁用**（面板保存校验与代码评审清单中硬性拒绝）：MD5/SHA-1 做任何安全用途、ECB、<2048 位 RSA（GitHub 固定情形除外并记录例外）、自研加密、把明文凭证写入 D1/日志。

### 4.3 网络与平台层

- **无公共源站**：Hub 只存在于 Worker 路由后，没有可扫的公网 IP/端口；`wrangler` 部署即边界。
- **WAF + 速率限制**（Zone 规则）：`/webhook` 按 IP 限频但不做 IP 白名单硬拒绝（GitHub 官方 IP 段会轮换，硬白名单可用 GitHub `/meta` 的 hooks 段做定期校验的告警项，而非拦截项——签名才是主鉴权）；`/api/daemons/enroll` 严格限频（配对场景低频，高频即告警）；全局 Bot Fight / 托管 WAF 规则集开启。
- **DO 与 Queue 非网络可达**：外部只能经 Worker 路由进 DO（service binding 不是公共端点）。
- **Secrets 隔离**：pepper、completion secret、GitHub App 私钥、webhook secret 只存 Cloudflare Secrets；D1 里永远只有验证器/哈希/密文无关物。日志脱敏沿用现有 scrub 机制（`pool.ts` 的连接串 scrub 思路移植：所有日志过一遍密钥模式过滤）。
- **越权纵深**：每一次派发在 DO 内复查 daemon 状态仍为 `active` 且含 `hub.execute`（对应现有 `isDispatchable`，`registry.ts:609-611`），吊销即刻生效不依赖缓存。
- **spending limit**：给账号设 Workers/DO 花费上限告警 + 阻断（官方 spend management），防异常流量烧钱，也防共享配额被自己打穿（第 5 节面板展示用量告警）。

### 4.4 提示注入边界（Hub 代码证明不了的部分，明确划清）

外部文本（issue/评论）是不可信输入（现有安全文档同口径）。Hub 能保证的是：只有白名单发送者能触发（定理 S2）、token 作用域最小、review 类触发器默认 read-only 模式与 `contents: read`。prompt 注入若来自白名单账号，属"被授权者滥用"，由触发器模式（只读沙箱）与人工确认兜底——这一条不纳入可证范围，面板对每个触发器强制展示"此发送者可让 agent 做什么"的权限摘要。

### 4.5 审计

所有管理面变更（配对、吊销、改权限、改触发器、改白名单、轮换密钥、看板导出）写入 `audit_log`（哈希链）。验证按钮重算全链并与外部锚点链头比对。

---

## 5. 管理面板设计

登录：Cloudflare Access（WebAuthn）。单操作者自用，但按"所有者/管理员/只读成员"三角色设计权限矩阵，所有写操作要求 `manageResources` 能力 + CSRF 头 + 写审计。

### 5.1 页面结构

| 页面 | 功能 |
|---|---|
| **首页** | 设备在线状态卡（3 台：在线/离线、上次心跳）；今日派发次数、运行中任务、待派发（设备离线）队列深度；最近 10 次运行；未匹配事件数（角标提醒你去加规则）；**配额用量条**：Workers 请求、CPU、DO 请求/时长、D1 行数/存储占含额比例，≥70% 黄、≥90% 红（共享账号的保护栏） |
| **设备** | 见 5.2 |
| **GitHub 连接** | 见 5.3 |
| **收件规则**（订阅总览） | 见 5.4 |
| **触发器** | 见 5.5 |
| **活动** | 运行记录列表与详情；失败原因；一键重跑；导出 |
| **未匹配收件箱** | 被 drop 的回执（无路由/过滤不匹配）列表，含原因；每条可"以此事件新建触发器"或"把发送者加入某触发器白名单" |
| **安全中心** | 见 5.6 |
| **系统** | 保留策略（回执 7 天等）、存储用量、备份导出（D1 快照下载）/恢复说明、Cron 与 DO 对象清点、DLQ 与重放、spending limit 状态 |

### 5.2 设备页（配对与管理）

- **列表**：名称（slug，可重命名）、类型（Linux/Windows）、主机名、daemon 版本、权限徽章（`hub.execute` 有/无）、状态（在线/离线/已吊销）、最后心跳、绑定的默认仓库与 cwd、一键连接测试（经 DO 发 ping 并显示延迟）。
- **配对新设备**（向导三步）：
  1. 生成一次性配对码（32 字节随机，10 分钟过期，库内只存验证器；面板只显示一次明文，可复制命令：`paseo hub connect https://hub.你的域名 --enroll <code>`，与现有 CLI 契约一致，设备侧无需改动）；
  2. 在设备上执行，Hub 收到 enroll 后回显：设备 ID、建议 slug（主机名 slugify，同 `registration.ts:154`）、申请的权限列表；
  3. 确认页逐项勾选权限（默认只给 `hub.execute` 可选，预勾选需手动确认），确认后配对完成；超时未用任何配对码自动失效。
- **权限管理**：面板切换 `hub.execute`（调用现有 PATCH 契约），切换即时经 DO 断开/恢复派发资格；daemon 侧亦可 `paseo hub permissions revoke`（双向）。
- **吊销设备**：二次确认（输入设备名）→ 状态置 revoked → DO 立即以 4403 关闭其连接、后续握手 403（同 `registry.ts:268,648`）→ 审计留痕。支持"吊销全部设备凭证并重新配对"灾备按钮（仅所有者，输入短语确认）。
- **离线设备任务**：显示该设备名下的待派发队列（waitingForDaemon），可取消（置 run 为 rejected 留痕）。

### 5.3 GitHub 连接页（管"接收哪些仓库的 hook"）

- App 状态卡：App ID/slug、Webhook URL（`<origin>/webhook`，一键复制）、webhook secret 状态（已设置/未设置，掩码显示，只在设置时输入一次）、订阅事件清单勾选状态（Issues / Issue comment / Pull requests / Pull request review / Pull request review comment / Push，与 GitHub App 后台要求对应，并标注哪些语义触发器需要哪组事件）。
- **仓库订阅**：连接（安装）列表：账号、连接 slug、状态（active/suspended）、仓库树（搜索 + 全选/多选；安装范围以 GitHub App 安装时授权为准，面板只管理"本实例接收哪些仓库"的开关子集——未开启订阅的仓库事件在路由层直接 drop 并计入未匹配收件箱）。
- **同步**：一键从 GitHub 拉取安装的仓库清单刷新（对应现有 installation sync 逻辑）；最近投递健康度（成功/401 失败/重投次数）、失败事件的"重放"按钮（对回执重走消费者，幂等保证不重复建 run，见定理 T3）。
- **密钥轮换向导**：生成新 webhook secret → 提示去 GitHub App 后台同步更换 → 填回验证（用一条测试投递确认）→ 旧 secret 立即失效。

### 5.4 收件规则页（管"接收哪些外部 hook、哪些人")

这是回答你三个问题（哪些 hook、哪些仓库、哪些人）的核心页，一张矩阵表：

| 列 | 内容 |
|---|---|
| 事件 | 8 种语义事件（可多选） |
| 仓库 | 仓库多选（只列已订阅仓库） |
| 发送者 | `from_users` 标签输入（可从收件箱的真实发送者一键添加，含 GitHub 头像/登录名校验）或 `author_associations` 多选（OWNER/MEMBER/COLLABORATOR/CONTRIBUTOR…），二选一或叠加，**为空时保存被拒并红字提示"必须指定允许的发送者"**（与编译期硬校验同源） |
| 文本条件 | `contains` / `exclude_contains` / `pattern`（前缀） |
| 标签条件 | `label`（本次新增标签）/ `labels`（必须全含） |
| 目标设备 | daemon 下拉（只列已授予 `hub.execute` 的设备） |
| 启用 | 开关；停用即不再匹配（但回执仍留痕进收件箱） |

- **规则模拟器**：粘贴一条 webhook JSON（或选收件箱任意一条真实事件）→ 实时显示分类结果与命中/未命中的规则及原因（逐条过滤器判定，与 `match.ts` 同一函数）。这是"先验证再上线"的关键按钮。
- **快捷动作**：从未匹配事件一键"(发送者)加入白名单"、"为此仓库新建规则"。
- **默认拒绝总闸**：全部规则停用/删光时，Hub 进入纯接收留痕模式（回执照常落库进收件箱，零派发）。

### 5.5 触发器页（管"命中之后做什么"）

在收件规则之上叠加执行配置（与现有 YAML 字段一一对应，面板与 YAML 双向视图，保存即生成新配置版本，支持回滚到任意历史版本）：

| 分区 | 字段 |
|---|---|
| 事件与过滤 | 同 5.4（从规则页跳转携带预填） |
| 声目标 | daemon、cwd、worktree 模式（`branch-off` + 新分支命名模板） |
| Agent | provider、model、mode（含 read-only 选项的醒目标示）、thinking、provider options（JSON 高级编辑+校验） |
| GitHub 权限 | `contents`/`issues`/`pull_requests` 的 read/write 矩阵（按触发器最小化预设：review 默认 `contents:read + pull_requests:write`，修 PR 默认加 `contents:write`），仓库范围锁定为触发仓库（可扩展需二次确认） |
| 超时 | `max_runtime`、`idle_timeout`（面板按分钟选择投递到秒级字段）；硬顶保护：超过平台允许时长被拒并说明 |
| Prompt | 编辑器 + 变量插入器（`${{ paseo.context }}`、`${{ paseo.prompt }}` 等）+ 自动插入不可信输入定界模板的按钮；权限摘要条："此触发器可让 agent 在 X 设备上以 Y 模式读/写 Z 仓库" |
| 输出 | `reply` 工具上限/是否必需；reaction 开关 |
| 测试 | "用样本事件试跑（不派发）"显示编译后的完整 intent JSON；"真实试跑一次"（明确标注会真派发） |

### 5.6 安全中心页

- **安全检查清单**（逐项自动检测，红/绿状态）：webhook secret 已设置且 ≥32 字节；pepper/completion secret 已设置；Access 已启用且 WebAuthn 已绑定；所有外部触发器均有发送者白名单；所有 review 类触发器为只读模式或最小 GitHub 权限；无已吊销设备残留有效凭证；审计链验证通过（按钮触发全链重算比对锚点）；spending limit 已设置。
- **密钥轮换**：webhook secret（向导同 5.3）；pepper 轮换走双验证器窗口（新旧并存验证、后台重哈希迁移完成后下线旧值——因凭证是 256 位随机数，重哈希不可行，故改为"全部设备重新验证"的一次性轮换流程，面板列出待重验设备）；completion secret 版本化（新执行用新版，旧版仅验旧执行至其截止期）。
- **访问控制**：操作员列表（Access 邮箱）、角色矩阵（所有者/管理员/只读）、能力说明；API Key 管理（创建时明文只显示一次：名称、作用域、过期时间、上次使用、吊销按钮——对应现有 `api-keys.ts` 的哈希存储与常量时间比对）；CLI 登录审批（现有 `/cli-login` 流程，显示发起方与过期倒计时，批准/拒绝）。
- **防护状态**：近 24h webhook 401 次数、enroll 失败次数、WAF 拦截计数（读 Zone 分析 API 或近似展示为 Worker 侧计数器）、异常告警阈值设置（401 突增、配额 90% 时面板首页红条 + 可选邮件）。
- **审计日志**：可筛选列表（时间、操作者、动作、对象、链头哈希），导出 JSON；每次导出本身记一条审计。

### 5.7 权限矩阵（面板 API）

| 能力 | 所有者 | 管理员 | 只读成员 |
|---|---|---|---|
| 查看设备/规则/活动/安全状态 | ✓ | ✓ | ✓ |
| 配对/吊销设备、改设备权限 | ✓ | ✓ | ✗ |
| 改收件规则/触发器、轮换密钥 | ✓ | ✓ | ✗ |
| 吊销全部凭证、导出备份、改保留策略 | ✓ | ✗ | ✗ |
| API Key 管理 | ✓ | ✓ | ✗ |

所有写端点统一中间件顺序：Access JWT 验签 → 能力校验 → CSRF 校验（cookie 通道）→ 业务处理 → 审计写入。此顺序本身是定理 S5 的证明骨架。

---

## 6. 成本模型（只算 Cloudflare 侧）

前提：$5 Workers Paid 是为其他项目已付的固定共享成本（沉没成本），Hub 的边际成本看其对共享含额的占用。估算参数取宽松上限：每天事件 ≤1,000、每天派发 ≤100 次、每次运行 daemon 回传消息 ≤5,000 条（合并前）、面板请求 ≤5,000/天。

每月上界（30 天）：

- Workers 请求：`(1,000 webhook + 5,000 面板) × 30 = 180,000` ≪ 10,000,000 ✓
- DO 请求：`100 × 30 × 5,000 = 15,000,000` 条消息，按 20:1 折算 750,000 < 1,000,000 ✓（合并发送后实际再降一个数量级）
- DO 时长：休眠不计费；按每条消息处理 ≤10ms 的极宽假设，忙碌秒数 `15,000,000 × 0.01 = 150,000s`，折合 `×0.125 GiB = 18,750 GB-s` ≪ 400,000 ✓
- D1 写入行：按每条消息至多 1 行的宽假设 15,000,000 < 50,000,000 ✓；存储：回执保留 7 天 × 1,000/天 × ~2KB ≈ 14 MB，运行记录同量级 ≪ 5 GB ✓
- Queue ops：`1,000 × 30 × 3 = 90,000` ≪ 1,000,000 ✓
- 日志导入：50 GB 含额，个人量级远低于 ✓

**全部在含额内 → 边际成本 $0/月**（定理 T10 给出形式化推导）。敏感性：DO 请求是最先触顶的项，约在"每天派发 130 次 × 每次 5,000 条未合并消息"时触及含额；面板配额条（5.1）会在 70% 时告警，spending limit（4.3）兜底。

---

## 7. 形式化模型

### 7.1 平台公理（以 Cloudflare 官方语义为假设，只用文档明确保证的性质）

- **A1（DO 串行）**：同一 DO 的所有事件（RPC、WS 消息、Alarm）按到达顺序串行处理，处理不交叠。
- **A2（DO 存储持久）**：DO SQLite 的已提交事务在对象休眠/驱逐后依然存在；同事务原子。
- **A3（休眠 WebSocket）**：`acceptWebSocket` 的连接在对象休眠时由运行时保留；入站消息唤醒对象并按连接内顺序投递；出站可由 `getWebSockets()` 向任意一条连接发消息。
- **A4（Queue 至少一次）**：未确认的消息会被重投；可能重复投递；不依赖其顺序（消费者必须自己抗乱序与重复）。
- **A5（Worker 无状态）**：Worker 调用之间无内存保证；任何跨调用状态只能经 D1/Queue/DO。
- **A6（D1 唯一性与原子性）**：唯一索引在任何时刻至多一行；事务原子提交；写事务全局串行化（D1 的单写者模型）。
- **A7（Alarm 持久）**：DO Alarm 与 Cron 触发不因对象休眠而丢失（按计划时间唤醒）；Alarm 至多/至少的投递以官方语义为准，安全性不依赖其精确时刻，只依赖"配额内最终会触发"。
- **A8（时钟近似）**：各方时钟偏差有界（记 ε，秒级量级）；截止期判定留 ε 余量。

### 7.2 核心定义

- 事件 `e = (delivery_id, type, payload, signature)`；回执键 `K1(e) = (org, delivery_id)`；签名键 `Ksig(e) = SHA256(signature)`。
- 触发器 `t`，运行键 `K2(e,t) = (receipt_id(e), project, t.name)`；review 去重键 `K3 = (repo, pr_number, head_sha, t.name)`。
- 执行意图 `intent` 的确定性执行 ID：`execId(intent) = UUID5'(SHA256("paseo-durable-execution-v1" ‖ triggerRunId ‖ revision ‖ triggerName ‖ stepRunId))`，与现有 `lifecycle.ts:1805-1826` 逐字节一致。
- 派发谓词：`Dispatch(e, t, d) ≡ Verified(e) ∧ Routed(e) ∧ Match(e, t) ∧ AdmittedActor(e, t) ∧ t.enabled ∧ Registered(d) ∧ d.status = active ∧ hub.execute ∈ d.permissions`。其中 `Match` 为 `match.ts` 的过滤器合取（repo、pattern/contains/exclude、label/labels、connection）。

### 7.3 状态机（与现有表检查约束对应）

- 回执：`RECEIVED → ACCEPTED(routes) | DROPPED(reason)`，终态不变。
- 运行：`accepted/running → succeeded | failed | timed_out | rejected`，终态不变（对应 `schema.ts:493-510` 的 CHECK 约束）。
- 执行：`spawning → running → succeeded | failed`（含 deadline 触发的 timed_out 归入 failed 的 reason）。
- Pending RPC：`SENT → ANSWERED | TIMED_OUT | LOST`，且有收-free 的迟到回复丢弃规则。
- Token 租约：`ACTIVE → REVOKING → REVOKED`，外加 `expires_at` 到期自动失效（双层终止）。

---

## 8. 定理与证明

### T1（Webhook 真实性）　`Verified(e)` 为真 ⇒ e 由持有 webhook secret 的 GitHub 端生成（在 HMAC 不可伪造假设下）

**证明**：验签路径（移植 `webhook.ts:180-239` 的控制流）：先取 `X-Hub-Signature-256`，有界读体（1 MiB），计算 `HMAC_SHA256(secret, body)` 并与声称签名做常量时间比较，相等才进入解析与受理。伪造者成功需产生新消息的合法 MAC，成功概率受 HMAC-SHA256 的 EUF-CMA 界约束（可忽略）。未配置 secret 时 fail-closed 返回 503（`webhook.ts:69-72`），无绕行分支。∎

### T2（回执至多一次）　任意 `K1` 至多落一行回执；`Ksig` 唯一同理

**证明**：对第 n 次并发投递按 D1 写事务串行化顺序（公理 A6）归纳。基例：首个事务插入成功，行存在。归步：任意后续事务的 `INSERT OR IGNORE` 撞唯一键（现有 `claimProviderReceipt` 的 `onConflictDoNothing`，移植为 `INSERT OR IGNORE … RETURNING`），返回已存行（对应 `trigger-acceptance.ts:643-647` 的 replay 分支）。故重投递只 replay、绝不新建。∎

### T3（运行至多一次；函数幂等）　`createRun` 满足 `createRun ∘ createRun = createRun`

**证明**：运行键两级唯一：`K2` 与 review 的 `K3`。（现有 `workflow-intake.ts:12` 的 `ON CONFLICT (receipt, project, trigger) DO NOTHING`）。对同一输入第二次调用：runs 行已存在 → 返回既有行；steps 以 `(run, ordinal)` 再插入撞键 no-op（`:43-51`）；wakeup 以 run 为主键再插入 no-op（`:52-57`）。三级皆幂等，故 Queue 重投（公理 A4）、Cron outbox 补投、人工重放任意次，结果状态与一次调用相同。∎

### T4（Agent 至多生成一次/意图）

**证明**：分两层。(i) Hub 层：`execId` 是 intent 的确定性函数（第 7.2 节定义，与 `lifecycle.ts:1811-1825` 一致），D1 以其为主键 `insert-if-absent`；超时后凭同一 intent 恢复派发复用同一 ID（对应现有 `prepareClaimedDurableDispatch`，`lifecycle.ts:433-470`）。(ii) daemon 层：`create_agent` 携带 `idempotencyKey = execId`（`agents/index.ts:159`）；daemon 的创建子系统按 `(kind, key)` 指纹维护 receipts，同 key 同指纹的重复创建返回同一 snapshot、不新建 workspace/agent（`paseo` 仓库 `creation/index.ts` 的 receipt 机制）。组合：任意多次发送同一 intent，在设备上可观测的 agent 至多一个。崩溃点分情况：发送前崩溃 → 恢复路径重发同一键；发送后未收到 ack 崩溃 → 重发同键被 daemon 去重；已收到 ack 未落库崩溃 → 执行记录已在派发前 insert-if-absent 落库（先行写入），恢复时按记录续看。∎

### T5（不丢事件）　已验签事件要么被受理成回执，要么 GitHub 会重投；已受理回执要么入队，要么被 outbox 补投

**证明**：协议顺序：(1) 验签；(2) D1 事务{回执 claim + outbox 行}提交；(3) 入队（回执 ID）；(4) 返回 200。(2) 前崩溃 ⇒ 未回 200 ⇒ GitHub 按其策略重投（至少一次的投递语义由 GitHub 端保证）；(2)(3) 间崩溃 ⇒ outbox 行存在而 `dispatched_at` 为空 ⇒ Cron 每分钟补投（outbox 扫描是确定性全表条件扫描，迟早命中）；(3) 后崩溃 ⇒ Queue 至少一次投递（公理 A4）。消费者重复处理由 T3 吸收。Cron 本身失效的情形：扫描在任 later 时刻恢复即补投，无时间窗损失（outbox 行不过期）。∎

### T6（有界终止与最终派发）　每个被受理运行要么在截止期前派发到目标 daemon，要么在截止期到达时进入 `timed_out`

**证明**：运行在受理时写入 `deadline_at`（硬截止，沿用现有语义）并布防三重唤醒：消费者的立即派发尝试、DO Alarm（按 `waitingForDaemon` 的下一次重试/截止期布防）、Cron 每分钟的到期扫描（兜底，独立于单 DO）。定义势函数 = 未终态运行数。对任一运行：若目标 daemon 在窗口内上线（重连的 `server_info` 到达即唤醒其 DO，公理 A3），DO 扫描 wakeup 表中 `waitingForDaemonId = self` 的行并派发（对应现有 `workflow_wakeups` 的持有连接者优先认领语义，`schema.ts:587-591`）；否则在某次 Alarm/Cron 的到期扫描时按谓词 `now ≥ deadline_at` 置 `timed_out` 并回帖失败。每步严格减少"未派发且未到期"的不确定区间，截止期有限 ⇒ 必终止。设备永远不上线不构成活锁：任务在截止期被明确终止而非无限挂起。∎

### T7（Pending RPC 跨休眠正确性与陈旧代际 fencing）

**设计不变量**：(I1) 发送任何 RPC 前，pending 行已在 DO SQLite 事务中提交，含 `requestId`（随机 UUID）、`kind`、`execution_id`、截止时刻。(I2) socket 附着当前代际 `generation`（每次新连接在 DO 存储内单调递增，对应 `registry.ts:138` 的 `++generation`）。(I3) 回复处理只认 `(当前代际 ∧ pending 行存在 ∧ 状态=SENT)`；迟到回复（行已 `TIMED_OUT`）留 tombstone 到宽限期后丢弃。

**证明**：任意驱逐点分情况：(a) 写 pending 后、发送前被驱逐 ⇒ 唤醒后 Alarm 扫描到 SENT 且无出站记录（以"已发送时刻"列区分），重发同 `requestId`，daemon 按 `requestId` 语义回同一结果或按 execId 幂等（T4）；(b) 发送后、回复前被驱逐 ⇒ pending 行在存储中（公理 A2），回复消息唤醒 DO（公理 A3），载入行并按 `requestId` 匹配，状态机推进与不休眠情形同构；(c) 旧连接在代际被顶替后到达消息 ⇒ 附着代际 ≠ 当前代际，按不变量 I3 丢弃（对应现有 `receive()` 的代际检查，`registry.ts:368`）。(b) 的匹配唯一性：`requestId` 为 256 位随机（现为 UUID），碰撞概率可忽略；同一 `requestId` 不会对应两个 pending 行（主键约束）。∎

### S1（伪造入站不可派发）　未认证请求不能产生任何运行

**证明**：运行创建路径的五个合取项（第 7.2 节 `Dispatch` 谓词）逐一守门：`Verified` 由 T1；`AdmittedActor` 由 S2；`Registered ∧ active ∧ hub.execute` 由 DO 在派发瞬间对 D1 的复查（4.3 节），且注册表层对权限不匹配的会话直接关断（`registry.ts:402-413` 的移植语义）。任一不成立 ⇒ 该分支无副作用返回。由合取的否定：`¬Dispatch` 时无 run 行产生。∎

### S2（白名单默认拒绝，双层）　未声明发送者范围的触发器永不派发

**证明**：保存期层：编译器要求外部事件触发器 `from_users` 非空或 `author_associations` 非空（`compiler.ts:1475-1483`），空集配置在保存时被拒（面板复用同一 schema，5.5 节）。运行期层：`admitsActor` 在两者皆未声明时返回 false（`match.ts:119-122`），且 `from_users` 声明时必须命中（含 `"*"` 显式通配）。默认拒绝（default-deny）意味着配置缺失、字段名改错、分类返回空 actor 时一律不派发。两层独立：即使绕过保存校验直写 D1，运行期层依然拒绝。∎

### S3（D1 单独泄漏不暴露凭证）　仅有 D1 读权限的攻击者验证任一凭证的成功概率 ≤ q·2⁻²⁵⁶ + ε_HMAC

**证明**：D1 内凭证相关字段只有验证器 `V = HMAC_SHA256(pepper, credential)`。情形 (c) 攻击者无 pepper（只在 Cloudflare Secrets 中，与 D1 不同信任域，4.3 节）。credential 为 256 位均匀随机，离线对拍其至多试 q 次 ⇒ 命中概率 q/2²⁵⁶；且无 pepper 时连"对拍"都无法本地进行（必须先猜 pepper，同样 256 位）。在线猜测由配对/连接端点的限频与失败计数进一步压低（4.3）。注意与密码场景的区别：这里是高熵随机凭证而非低熵口令，所以快哈希（HMAC-SHA256）在此是正确的选型，慢哈希只会增加 DoS 面。∎

### S4（GitHub token 最小作用域与短时）　agent 拿到的 token 的权限集合 ⊆ 触发器声明 ⊆ App 安装权限；有效期 ≤ 1h

**证明**：铸造唯一入口 `mintInstallationAccessToken(installation, repos, permissions)`（`auth/github.ts:102-117`）把面板校验过的声明（5.5 节 GitHub 权限矩阵）原样请求给 GitHub；GitHub 按安装权限求交后签发，超出安装权限的部分由 GitHub 拒绝签发并报错（面板保存期另有安装权限镜像预检，前移报错）。repos 入参被 `repositoryNamesForAccount` 校验归属（`:230-249`）。有效期由 GitHub 上限 1h 决定（协议常量），`expires_at` 随 token 返回被存入租约（定理 S5）。即便 daemon 上的 agent 进程被外部文本影响，其 GitHub 写权限也被限制在声明的仓库与权限集合内、可撤销、1h 后自动失效。∎

### S5（Token 撤销保证终止）　执行终态后至多 1h，token 必失效；通常在撤销成功后秒级失效

**证明**：租约算法即现有 `execution-authority`（`:285-353`）：终态触发 `release→revoking=true` 落盘；调度器按 `next_attempt_at` 指数退避重试 `DELETE /installation/token`；若 `now ≥ expires_at` 直接删租约行（`:330-332`）——此时 token 已被 GitHub 按其自身时钟作废，无效性不依赖撤销成功。两种终止路径互为兜底：撤销成功 ⇒ 立即失效；撤销持续失败 ⇒ 至 expires_at 必失效。失效时刻上界 = `min(撤销成功时刻, expires_at) ≤ 签发时刻 + 1h`。Worker 化后定时器换成持久化时间 + Cron 扫描（4.x/2 节），不改变该上界（Cron 每分钟扫描，下界粒度 60s 纳入界内）。∎

### S6（审计防篡改）　在外部锚点完好的前提下，锚点之后任何一条审计记录被改动都可检出

**证明**：对链长归纳。定义 `H_0 = 0`；`H_i = SHA256(H_{i-1} ‖ canon(record_i))`。设攻击者改动第 k 条记录为 `record'_k ≠ record_k` 而保持其余不变。则由 SHA-256 抗碰撞性，`H'_k ≠ H_k`（以可忽略概率外）；且 `H_{i}` 对 `i ≥ k` 单调依赖前值，改动沿链传播：`H'_n ≠ H_n`。每日 Cron 将链头 `H_n` 写入外部锚点（私有 GitHub 仓库提交，4.2 节）。验证时重算链与锚点比对，不等 ⇒ 检出篡改（定位到首个断裂点）。若攻击者同时改写锚点后历史，则需攻破 GitHub 账号——超出本模型（4.1），条件已显式声明。∎

### T10（成本界）　在第 6 节参数假设下，Hub 对共享含额的占用恒低于触发超额的任一门槛 ⇒ 边际成本 $0

**证明**：逐项上界已在第 6 节算出（取最宽假设：未合并消息、每消息 10ms、每消息 1 行写等）。DO 时长单独论证：休眠不计费（官方语义：idle 且可休眠不计费），只有执行期计费；执行总秒数 ≤ 消息总数 × 单条处理上界 = 15,000,000 × 0.01s = 150,000s，乘以单 DO 分配 0.125 GiB 得 18,750 GB-s < 400,000。DO 请求：消息数 /20（官方折算系数）= 750,000 < 1,000,000。余项同理逐项小于门槛。故 Cloudflare 账单不因 Hub 增加（前提：账号其他项目的占用亦在含额内；面板配额条 5.1 与 spending limit 4.3 负责在逼近时告警/阻断）。∎

---

## 9. 部署与运维要点

- **绑定清单**（单 Worker 项目）：`wrangler.toml` 含 D1（1 库）、Queue（`hub-intake` + DLQ）、DO 类 `DaemonDO`（数量随设备）、Cron `* * * * *`（outbox 补投/租约重试/到期扫描/保留清理/审计锚点）、Static Assets、Secrets（pepper、completion secret、GitHub App 私钥与 webhook secret、Access 配置）。
- **自定义域名**：`hub.你的域名` 挂 Zone，WebSocket 路径 `/api/daemons/socket` 保持与 enrollment 返回契约一致（`ensureWebSocketMatchesHubOrigin` 要求同 host 同协议，`relationship-remote.ts:85-92`）。
- **GitHub App 设置**（照面板 5.3 清单）：Homepage/Callback/Setup/Webhook URL 按 `PASEO_HUB_APP_URL` 派生（与自托管文档一致）；订阅六种事件；安装到目标账号并勾选仓库。
- **设备配对**（照 5.2）：每台设备执行现有 `paseo hub connect https://hub.你的域名`，代码零改动。
- **上线顺序**：建 D1 并应用迁移（第 3 节子集 schema）→ 部署 Worker（先只开 `/webhook` 与 enroll）→ GitHub App 配置 → 面板建收件规则（先模拟器验证）→ 配对设备授 `hub.execute` → 用测试仓库发一条评论端到端验收 → 章 10 的测试清单全绿后放真实仓库。
- **备份恢复**：D1 定期导出（面板按钮 + 保留签名的导出文件）；恢复 = 新库导入 + Secrets 不变（验证器不可逆，但 pepper 不变即可继续验证，见 S3——这也是 pepper 方案的运维红利）。
- **回滚**：Worker 版本回滚（`wrangler rollback`）；D1 迁移只加表/加列的向后兼容变更；配置版本回滚走面板（5.5）。

---

## 10. 验收测试清单（与定理一一对应）

| 定理 | 测试 |
|---|---|
| S1/T1 | 篡改签名/体各 1 字节各投一次：均 401，零回执、零运行 |
| T2 | 同一 delivery 并发投 20 次：回执 1 行，GitHub 均得 200 |
| T3 | Queue 消费者对同一 receipt 重复消费 5 次：run 1 行、steps 1 组 |
| T5 | 在第 2 步与第 3 步之间杀掉消费者：Cron 补投后恰一次运行 |
| T4 | dispatch 后在 ack 前断开 daemon 并重连、重发：设备上只有一个 agent |
| T6 | 目标设备关机时评论派发：任务保持 waiting；超过运行时长后状态 `timed_out` 且回帖失败通知 |
| T7 | 发送 create 后立刻让 DO 休眠（驱逐），再让 daemon 回复：执行状态正确推进、无丢失 pending |
| S2 | 配置 `from_users` 空 → 保存被拒；直写库绕过 → 运行时默认拒绝 |
| S3 | 模拟 D1 泄漏：无 pepper 时对验证器离线爆破不可行（构造性演示：无 pepper 无法计算任何候选验证器） |
| S4/S5 | 触发器声明超出安装权限 → 保存预检拦截；执行后查 token：1h 内被撤销或到期失效 |
| S6 | 篡改第 k 条审计记录 → 链验证在 k 处断裂并告警 |
| T10 | 按第 6 节参数回放一个月流量（影子计数）：所有用量条 < 含额 |

---

## 附：与现状的关键差异一句话

现有架构是"一个进程管一切（连接、定时器、状态、数据库全在内存+Postgres）"；本方案把这四样分别拆到"DO 管连接、Alarm/Cron 管时间、D1 管状态、Queue 管传输"——功能语义（分类、匹配、幂等、租约、截止期、权限）逐项由现有代码移植并以定理锚定，运行成本在个人规模下恒为已付 $5 之内的 $0 边际。