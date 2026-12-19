# Paseo Hub 在 Cloudflare Workers 上的方案（v2）

> 参考实现：`getpaseo/hub` @ `3920a16`（2026-12-10），daemon 侧 `getpaseo/paseo` 的 `packages/server/src/server/hub/relationship-remote.ts`。文中行号均以该提交为准，上游更新后需重新核对。

## 0. 结论摘要

| 问题 | 结论 |
|---|---|
| 运行形态 | 无状态 Worker（webhook / 面板 / daemon 握手入口）+ **一个** `HubDO`（SQLite 存全部状态，托管全部 daemon 的可休眠 WebSocket，Alarm 驱动全部定时任务）+ 一个低频 Cron 兜底 |
| 不再使用 | D1、Queue、outbox 表、每设备一个 DO（v1 方案的这些组件全部去掉，理由见 2.1） |
| 设备指派 | 显式参数 > 标签 > 仓库唯一候选 > **Workers AI 浅层分类（仅在候选 ≥2 且用户未指明时）** > 默认设备。AI 只能在白名单候选里选，决策落库一次、不重算（第 3 节） |
| 配置来源 | 单一事实源：HubDO 里的版本化配置，**直接在面板编辑**（表单与 YAML 两种视图，同一份数据）；保存即编译校验并生成新版本，可回滚到任意历史版本；YAML 可导入导出用于备份（第 8.1 节） |
| 面板权限 | 只服务一个人：Cloudflare Access（WebAuthn）只放行本人，不做角色矩阵、不做 API Key 管理 |
| Cloudflare 月成本 | 已付 $5 Workers Paid 的含额内。现实档各项用量都在含额的 10% 以内，边际 $0；最坏档也不超过每月 $0.2（第 7 节） |

范围约束：只服务自用；设备 3 台（Linux、Windows 等）；场景为 GitHub 的 issue / 评论 / PR 触发 → 派发到某台设备 → agent review 或修复并开 PR；不做 Slack/Discord；agent 的 token 消耗不计入。

---

## 1. 与上游的映射

| 上游组件 | 代码位置 | 本方案 |
|---|---|---|
| HTTP 入口 | `src/index.ts`、`src/http/hub-server.ts`（`node:http` 常驻进程） | Worker `fetch` 路由；静态资源走 Workers Static Assets |
| Webhook 路由与验签 | `src/routes/webhook.ts`（`POST /webhook`）、`src/triggers/github/webhook.ts`：有界读 1 MiB、HMAC-SHA256、未配 secret 时 503 | 同逻辑用 WebCrypto 重写，在 Worker 中完成验签后再进 DO |
| 事件分类 | `src/triggers/github/classification.ts`：9 种语义事件（含 PR CI 失败的 `workflow_run`） | 纯函数移植，并按本方案补充 CI 分类 |
| 触发器匹配 | `src/triggers/github/match.ts`：`admitsActor` 在 `from_users` 与 `author_associations` 都未声明时拒绝 | 纯函数原样移植 |
| 评论参数解析 | `src/triggers/invocation.ts`：mention 之后的 `key=value` 片段，校验类型/choices/必填/重复，返回 `InvocationRejection` | 原样移植，**是显式指定设备的入口**（第 3 节） |
| 环境（设备 + cwd） | `src/config/compiler.ts:150-176`：`environments[]`（`kind: daemon`、`daemon: <slug>`、`cwd`、`worktree`）；step 按名字引用，可为 `${{ inputs.x }}`，编译期要求有限 choices 且都是 daemon 环境（`:840-858`、`:940-953`） | 沿用；在其上增加 `routing` 扩展（第 3.3 节） |
| 回执/运行/步骤幂等 | `src/db/schema.ts` 的唯一键；`src/db/trigger-acceptance.ts`、`src/db/workflow-intake.ts` 的 `ON CONFLICT DO NOTHING` | 同样的唯一键建在 DO SQLite 中，在 `transactionSync` 内完成（真事务，可按结果分支） |
| 离线等待 | `workflow_wakeups.waitingForDaemonId`（`src/db/schema.ts:581-597`） | 同语义的 `wakeups` 表；daemon 重连时由 HubDO 扫描补发 |
| daemon 连接注册表 | `src/daemons/registry.ts`：内存 Map、代际 fencing、权限不符关 4403 | HubDO 的 hibernatable WebSocket，按 daemonId 打 tag；代际存 SQLite |
| 确定性执行 ID | `src/daemons/lifecycle.ts`：由 `(triggerRunId, revision, triggerName, stepRunId)` 派生 | 原样沿用 |
| daemon 侧创建去重 | `paseo` 仓库 creation 子系统按 `idempotencyKey` 去重 | 不变 |
| GitHub App token | `src/auth/github.ts`：RS256 App JWT、安装 token 缓存、按仓库与权限缩小作用域、撤销 | WebCrypto 签名；缓存与租约存 DO SQLite |
| token 租约撤销 | `src/execution-authority/index.ts`：持久化租约 + 退避撤销 + 到期删除 | 同算法，定时器换成 Alarm |
| 回帖 / reaction | `src/triggers/github/reply.ts`、`provider.ts`（含 `eyes` reaction） | `fetch` 调 GitHub API |
| 配置存储 | `src/configuration/store.ts`、`github-sync.ts`（`ConfigRef` = github/local，配置来自仓库里的 `.paseo/hub.yml`） | **不从仓库同步**。配置由面板写入 HubDO 的 `config_revisions`；YAML 格式与上游 schema 保持一致，所以可以导入上游的 `.paseo/hub.yml`，也可以导出给上游使用 |
| daemon 配对 | `src/daemons/registration.ts`；#270 起 `daemonPublicKey` 可选且不再落库 | 契约沿用，**实现前按 #270 之后的代码重新核对** |

daemon 侧协议不变：daemon 出站 `wss` 连 Hub，带 `Authorization: Bearer <credential>`、`x-paseo-daemon-id`、`x-paseo-session-protocol: 1` 头；每 10s 发**协议层 ping 帧**（`socket.ping`），45s 无 pong 自断。Cloudflare 运行时自动回 pong，不唤醒 DO，不计费。

---

## 2. 目标架构

```
GitHub webhook ─▶ Worker  POST /webhook
                   ├─ 有界读体 + HMAC 验签（失败 401，不进 DO）
                   └─ hub.ingest(deliveryId, event, body) ──RPC──▶ ┌──────────────── HubDO（唯一实例）────────────────┐
                                                                  │ SQLite：回执、运行、步骤、wakeup、执行、       │
面板（Access 保护）─▶ Worker  /api/* ───────────────RPC─────────▶ │        设备、配置版本、路由决策、租约、审计     │
                                                                  │ Alarm：处理待办回执、设备路由（含 Workers AI）、 │
daemon ──wss──▶ Worker /api/daemons/socket ──升级转发──────────▶ │        派发、截止期、租约撤销、投递对账          │
                                                                  │ Hibernatable WebSocket × N（tag = daemonId）    │
Cron（每 10 分钟）─▶ hub.reconcile()  兜底唤醒 ────────────────▶ └──────────────────────┬──────────────────────────┘
                                                                                         ▼
                                                                    设备上的 Paseo daemon（agent 执行、跑测试、开 PR）
```

### 2.1 为什么是一个 DO

- **真事务**：DO SQLite 支持 `transactionSync`，可以在事务内按查询结果分支，所以上游"先 claim 回执、冲突则 replay"的逻辑能照搬。D1 的 Workers 绑定只有原子 `batch()`，做不到这一点。
- **组件少**：Queue、outbox、补投 Cron 都是为了在 D1 写和入队之间不丢消息才需要的。单 DO 内"写回执"与"登记待办"在同一事务里，问题不存在。
- **串行化免费**：同一 DO 的事件按顺序处理，"每台设备的并发上限""一次只派一个"这类约束不需要额外的锁。
- **代价**：所有处理经过一个对象串行。按自用量级（每天几百个事件、3 台设备）远低于单 DO 的吞吐上限。以后真需要隔离，可以把 WebSocket 拆到每设备一个 DO，存储不动。
- **一个注意点**：DO 在等待 `fetch`（GitHub API、Workers AI）时，其他事件可以插入执行。所以凡是"先 await 外部调用、再写库"的步骤，写库时都要重新检查状态（条件更新），不能假设期间状态没变。

### 2.2 路由表

| 路由 | 处理 | 鉴权 |
|---|---|---|
| `POST /webhook` | GitHub webhook | HMAC-SHA256（`X-Hub-Signature-256`） |
| `POST /api/daemons/enroll` | daemon 配对（契约同上游 `registration.ts`） | 一次性 enrollment token |
| `GET /api/daemons/socket`（WS 升级） | daemon 长连接，转发进 HubDO | Bearer credential + `x-paseo-daemon-id`，HubDO 内比对验证器 |
| `PATCH/DELETE /api/daemons/{id}` | daemon 自行改权限 / 注销 | daemon credential |
| 面板静态资源 + `/api/*` | 管理面板 | Cloudflare Access JWT + CSRF |
| `/agent-executions/{id}/mcp`、`/agent-sessions/{id}/mcp` | agent 完成回调 / 会话工具 | 按执行/会话派生的 HMAC token（沿用 `completion-token.ts`） |

两个 MCP 端点（issue #4）在 Bearer 鉴权和 JSON 解析之后、按请求选择协议纪元，不持久化任何客户端纪元状态：`initialize` 永远按旧版处理（支持 `2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`，最新优先，未知或缺失版本回退 `2025-11-25`，结果永不声明 `2026-07-28`）；其他请求若 `params._meta["io.modelcontextprotocol/protocolVersion"]` 存在或 `MCP-Protocol-Version` 头为 `2026-07-28`，则按无状态的 `2026-07-28` 校验收敛（Origin 必须属于 `PUBLIC_URL`；`Mcp-Method`、`Mcp-Name` 必填且与请求元数据镜像一致，`Mcp-Name` 支持 `=?base64?…?=` UTF-8；版本不匹配 `-32022`，`clientCapabilities` 必须为对象；仅支持 `server/discover`、`tools/list`、`tools/call`，通知返回 202；结果带 `resultType: "complete"` 与 `serverInfo`，`server/discover`/`tools/list` 带 `ttlMs`/`cacheScope`，现代纪元未知工具返回 `-32602`）。没有这些信号的请求完全保持旧版行为（`server/discover` 为方法不存在）。已鉴权的 GET/DELETE 返回 405 + `Allow: POST` 且不记录活动。两纪元共享同一套工具语义（reply 限额、live/归属检查、活动记录）；会话端点的未知工具检查不得绕过 executionId/会话归属检查，也不泄露外部执行是否存在。
条件工具 `rerun_failed_ci` 仅在执行冻结的 `launch_intent.rerunFailedCi` 为 true 时列出（会话端点：会话中任一 live 执行带该标记时列出）；列表只是提示，每次调用都按目标执行自己的冻结 intent 复查，没有标记时与未知工具完全一致。它不接受参数（会话端点同样追加 `executionId`），未知参数返回工具错误。真正的重跑判断全部来自 Hub 服务端状态与新的 GitHub 读取，见第 4.3 节。

### 2.3 关键流程（以"评论派发修复并开 PR"为例）

1. 你在 issue 下评论 `@forge 修一下 Windows 下的路径问题`。
2. Worker 验签通过后调 `hub.ingest`。HubDO 在一个事务里：按 `delivery_id` claim 回执（重复投递直接返回）、登记待办、把 Alarm 设为"现在"。事务提交后 Worker 回 200。整个过程不调用外部服务，远低于 GitHub 的 10 秒超时。
3. Alarm 处理待办：分类 → 匹配触发器 → 解析评论参数。匹配失败或参数被拒时，记录原因；参数被拒还会回帖说明（第 3.5 节）。
4. 设备路由（第 3 节）：用户没写 `device=`，候选有多台，于是调用 Workers AI 浅层分类，结果写入 `routing_decisions`（每个 run 只写一次）。
5. 在同一事务里幂等受理 run / steps / wakeup，然后给原评论加 👀，并回帖"已派发到 win-box（自动判断，原因……）"。
6. 目标设备在线且未超并发上限：生成确定性 `executionId`，写 pending 记录，经 WebSocket 发 `create_agent`（`idempotencyKey = executionId`），布防 Alarm 到最早截止期。
7. 目标设备离线：wakeup 标记 `waiting_for_daemon_id`，回帖"设备离线，已排队"。设备重连时 HubDO 扫描补发；超过 `startup_timeout` 仍未开始则置 `timed_out` 并回帖。
8. agent 完成、push 分支、开 PR 后，Hub 回帖 PR 链接。执行进入终态后撤销 token 租约。
9. 新 PR 的 webhook 由 **App bot** 发出（sender 是 `<app>[bot]`），只有在 review 触发器里显式放行该 bot 时才会触发 review（第 4.3 节）。

---

## 3. 设备指派

### 3.1 指派顺序

设备在配置里表现为 `environments`（设备 + cwd）。同一仓库在 Linux 和 Windows 上路径不同，所以"环境"是设备 × 仓库的组合，每个项目（仓库）的配置里列出它自己的环境。对一个已匹配的触发器，按以下顺序确定环境，**前一步命中就停止**：

| 顺序 | 来源 | 例子 | 说明 |
|---|---|---|---|
| 1 | 评论里的显式参数 | `@forge device=win 修一下路径` | 上游 `invocation.ts` 的 `key=value` 机制；值必须在 choices 里，否则拒绝并回帖 |
| 2 | issue/PR 标签 | 标签 `device:linux` | 适合不写评论、靠打标签自动派发的场景 |
| 3 | 唯一候选 | 该仓库只配了一台设备 | 不调用 AI |
| 4 | Workers AI 浅层分类 | 标题/正文提到 PowerShell、MSVC → `win` | 仅当触发器开启 `auto` 且在线候选 ≥2 时执行 |
| 5 | 默认设备 | `default: linux` | AI 不确定、置信度低、超时或出错时使用 |

### 3.2 AI 分类的约束

AI 只做"在已允许的候选里挑一台"这一件事：

- **输入**：仓库名、事件类型、标题、正文（截断到约 2,000 字符）、标签；PR 额外带变更文件路径列表（最多 100 条，经 GitHub API 获取）；每台候选设备的**画像**（配置里手写的一句话，如"Windows 11，MSVC 与 PowerShell 环境，处理 Windows 专属问题"）及其当前在线状态和排队深度。
- **输出**：JSON Mode 约束的结构化结果，`device` 为候选 enum 加 `"unsure"`，另有 `confidence`（0–1）和不超过 100 字的 `reason`。Hub 侧再次校验 `device` 在候选内，不信任模型输出。
- **AI 不能决定**：权限、agent 模式、prompt、仓库范围、是否派发。这些仍只由配置决定。
- **提示注入的影响范围**：能走到路由这一步的，只有已通过发送者白名单的事件。即使 issue 正文里有注入内容，最坏结果也只是"派到另一台同样被允许的设备"。如果某台设备权限明显更大（比如装有更多密钥），就不要把它放进 `auto` 候选，只允许显式指定。
- **只决策一次**：决策写进 `routing_decisions`（主键 = run id），之后的重试、重放、补发都读这条记录，不重新调用 AI。这一点保证了重试时 `executionId` 与派发目标不变。
- **超时与降级**：AI 调用超时 3 秒；失败、`unsure` 或 `confidence < min_confidence` 时走默认设备，并在回帖里注明"未能自动判断，使用默认设备"。
- **在线优先**：先把离线设备从候选里去掉再交给 AI；全部离线时直接走默认设备并排队。
- **透明可改**：每次自动指派都回帖说明设备与原因，并提示"回复 `@forge device=xxx …` 可改派"。改派会产生一个新 run，原 run 若尚未开始执行则取消。
- **模型**：选 Workers AI 目录里支持 JSON Mode 的小模型（如 `@cf/zai-org/glm-4.7-flash` 一类）。具体型号上线前在目录中确认支持 JSON Mode 和当前价格。

### 3.3 配置写法（对上游的扩展）

上游已支持 `environment: ${{ inputs.device }}`。本方案新增触发器级的 `routing` 块，把上面的顺序写成配置；step 用 `${{ routing.environment }}` 引用结果：

```yaml
environments:
  - name: linux
    kind: daemon
    daemon: linux-box
    cwd: /home/me/src/repo
    profile: "Ubuntu，主力开发机，默认处理一般问题"
  - name: win
    kind: daemon
    daemon: win-box
    cwd: 'D:\src\repo'
    profile: "Windows 11，MSVC 与 PowerShell，处理 Windows 专属问题"

triggers:
  - name: fix
    on: github.issue_comment_created
    filters: { pattern: "@forge", from_users: [me], repo: me/repo }
    max_runtime: 2h
    routing:
      input: device              # 评论里 device=xxx
      label_prefix: "device:"    # 标签 device:xxx
      candidates: [linux, win]   # environment 名，也是 device= 的合法取值
      default: linux
      auto: { enabled: true, min_confidence: 0.6 }
    steps:
      - id: fix
        environment: ${{ routing.environment }}
        startup_timeout: 30m
        ...
```

编译期校验：`candidates` 非空、全是本项目的 daemon 环境、`default` 在 `candidates` 内。`profile` 是新增字段，只用于 AI 分类，不影响执行。

### 3.4 单设备并发与排队

- 每台设备配置 `max_concurrent`（默认 1）。超过上限的 run 在 HubDO 里按 FIFO 排队，前一个结束后由同一个 Alarm 循环取下一个。
- 面板设备页显示每台设备的运行中与排队列表，可取消排队项（置 `rejected` 并留痕）。
- 面板活动页可手动停止执行中的 run（`POST /panel/api/runs/:id/stop`，审计 `run.stop`）：同一事务把 run、活动执行和未完成步骤置 `cancelled`/`stopped_by_user`，持久记录待发的 daemon `cancel_agent_request` 并投递中文停止评论与 👎；取消最多重试 5 次且不超过停止后 30 分钟（离线等重连，已有更新 turn/其它活动执行时永久跳过），不影响 run/执行终态；`auto_archive` 等取消到达终态后再归档。超时不会自动触发停止。
- **PR 关闭/合并自动取消**：已签名 `pull_request` 的 `closed` 事件（无论是否合并）在同一事务内取消同仓库同 PR 号、触发器为自动 PR 事件（`github.pull_request_created` / `ready_for_review` / `synchronized` / `ci_failed`）的所有未结束 run（含排队、等待离线设备、防抖等待与运行中），置 `cancelled`/`pull_request_closed`、取消剩余步骤、删除 wakeup，运行中的执行按手动停止同样释放租约、规划归档、发送待办的 agent 取消并派发该设备下一项排队工作；显式评论/标签/issue/webhook/schedule 启动的 run 保持运行。不评论、不点 👎，只移除被取消 run 的 👀；每个被取消 run 写一条 actor `github`、action `run.cancel_pr_closed` 审计，取消到任意 run 则 receipt 为 `processed`，否则为 `dropped`/`pull_request_closed`。该处理在仓库禁用检查与触发器匹配之前执行且不做防循环文本检查（payload 无有效 PR 号则忽略）；重复投递/重放/并发幂等、终态 run 与关闭后新接受的 run 不受影响，重新打开无动作。
- **草稿 PR 与转为草稿**：当 PR 为草稿（`pull_request.draft === true`；`github.pull_request_ci_failed` 使用 Hub 已获取的 PR draft 标志）时，自动 PR 事件 `github.pull_request_created`、`github.pull_request_synchronized` 与 `github.pull_request_ci_failed` 不创建 run，receipt 为 `dropped`/`draft_pull_request`，不评论也不加 reaction；显式评论/标签在草稿 PR 上照常工作。草稿标记 ready（`ready_for_review`）时，`on: github.pull_request_created` 的触发器也会匹配运行（与 `on: github.pull_request_ready_for_review` 的触发器各自独立），`review_dedup` 仍保证同一触发器对同一 head SHA 不会重复 review。`converted_to_draft` 与 `closed` 一样取消同仓库同 PR 号未完成的自动 PR run（错误码 `pull_request_converted_to_draft`，不评论、不点 👎、移除 👀）。
- **成功评论开关（`success_comment`）**：触发器级可选严格布尔字段（与 `review_dedup` 相邻），默认 `true`；编译结果在 true 时省略 `successComment`（旧配置输出逐字节不变，旧编译配置缺省按 true 行为）。`success_comment: false` 只抑制 run 以 `succeeded` 结束时 Hub 的终态 GitHub 评论（包括后续步骤被条件跳过时最后实际执行步骤的 summary 评论）；成功 reaction 与 👀 移除、状态转换、定时触发器的 baseline 提升、仍存入并在面板显示的 execution summary、agent 的 `reply` 消息、以及所有失败/超时/条件求值失败/拒绝评论和 👎 都保持不变。判断在既有终态事务内完成，使用该 run 自己固定的配置版本而非当前生效版本（运行中改配置不影响），重放/重试/DO 重启不会补发评论，读不到触发器配置时默认发评论。该字段在所有触发器上都被接受；`schedule.tick` / `webhook.received` 没有评论目标，按无害 no-op 处理（编译照常，不报错）。面板配置表单在 review dedup 旁提供复选框（中英文，默认勾选，未勾选才写 `success_comment: false`，编辑无关字段不添加该键）。
- **workspace 自动归档（`auto_archive`）**：执行终态（成功或失败）且其 run 终态后，按 `executions` 上的 `archive_state`（NULL/pending/sent/done/failed/skipped）、`archive_due_at`、`archive_attempts` 持久化一次 `archive_workspace_request`；离线不发也不消耗 attempt（due 置 NULL 等重连），continuation 只在最后一个活动 turn 结束后归档（最新 auto_archive turn 拥有该 session 的唯一待归档，旧 pending 变 skipped），agent 主动 `finish_execution` 后等待 idle 或 60s grace，手动停止的 agent cancel 未到终态前等待，已有 in-flight RPC 不重发。RPC 超时或丢失（无应答）不是最终失败：前 3 次发送保持原来的 30s 重试节奏；第 3 次之后回到 `pending`，`archive_due_at` 从现在起 5 分钟，之后每次翻倍并封顶 60 分钟（attempt 数很大也不溢出，send 返回 null 同样按此退避）。只有 daemon 明确拒绝，或距执行进入终态已满 7 天（`ARCHIVE_MAX_AGE_MS`）才置 `failed` 并记 `execution.archive_gave_up` 警告（不改变 run 结果）；7 天检查也适用于离线欠账（due 为 NULL），过期行绝不发送，Alarm 同时调度退避时刻与 7 天到期时刻，任何 sweep 都不会留下到期却原地不动的行导致 Alarm 空转。新设备会话（`session-v1` 的 `server_info` 之后以及 legacy ready）会把该 daemon 上 `archive_attempts > 0` 的 pending 行立即置为到期并重发已丢失的 `sent` 行（不论 attempt 数），随后 sweep；`archive_attempts = 0` 的行保留 grace 期限；其他调用 `runWorkspaceArchives` 的路径不绕过退避。终态时间取 `executions.updated_at` 与 `step_runs.updated_at` 的较早者（后者在执行终态事务内同刻写入，且不会被迟到 `create_agent` 应答等更新 `executions.updated_at` 的行为重置），归档/取消/活动记账本身都不改这两个时间。
- AI 路由的输入里带排队深度，所以在两台设备都合适时，倾向于选空闲的那台。

### 3.5 回帖反馈

| 情况 | 动作 |
|---|---|
| 已受理 | 原评论加 👀 |
| 自动指派 | 回帖设备与原因，附改派方式 |
| 参数被拒（`device=foo`、缺必填参数、重复参数） | 回帖 `formatInvocationRejection` 的原因和合法取值 |
| 目标设备离线 | 回帖"已排队，设备上线后执行"（同一 run 只回一次） |
| 超过 `startup_timeout` 或 `max_runtime`（首次检查；agent 近 30 分钟内有活动时硬截止每次延长 30 分钟、无总上限，硬截止失败按设备是否有 live socket 区分 `device_offline` / `step_hard_timeout`，见 §9 I7） | 回帖失败原因 |
| 完成 | 回帖结果与 PR 链接 |

### 3.6 一个事件命中多个触发器

每个命中的触发器各自独立受理一个 run，各自路由。不希望重复时，用 `pattern`/`exclude_contains` 让触发器互斥。面板的模拟器会显示一个事件会命中哪几个触发器。

---

## 4. 安全设计

### 4.1 威胁模型

- **攻击者**：(a) 未认证的互联网攻击者（任意 HTTP/WS 请求、伪造 GitHub 事件）；(b) 不在白名单里的 GitHub 用户（可以发真实 issue/评论/PR）；(c) 拿到 DO 存储导出的人（离线爆破）；(d) 持有已吊销 daemon 凭证的人。
- **不在模型内**：Cloudflare 账号被攻陷、设备本机被攻陷、你本人的 GitHub 账号被盗。
- **信任根**：Cloudflare 账号与 Access IdP、GitHub 官方端点、设备本地密钥。

### 4.2 密码学清单

| 用途 | 做法 |
|---|---|
| Webhook 验签 | HMAC-SHA256，secret 32 字节随机，常量时间比较；未配置 secret 时 503（fail-closed） |
| daemon 凭证 | 库内只存 `HMAC-SHA256(pepper, credential)`；credential 32 字节随机；pepper 只放 Cloudflare Secret。上游是裸 SHA-256，这里加 pepper 是为了存储导出单独泄漏时无法离线比对 |
| enrollment token | 32 字节随机，只存验证器，10 分钟过期，消费即删 |
| 执行完成 token | `HMAC-SHA256(completion_secret, executionId)`，库内只存哈希；与执行一一绑定 |
| GitHub App JWT | RS256（GitHub 协议固定），有效期 600s、`iat` 回拨 60s |
| 安装 token | 作用域 = 触发仓库 × 触发器声明的权限；最长 1 小时；执行终态后主动撤销。App 级权限是上限，每个 token 单独收窄（`rerun_failed_ci` 的单次重跑 token 只含该仓库 × `actions: write`，不缓存、不落库、用后即撤销） |
| 面板登录 | Cloudflare Access + WebAuthn，策略只放行你自己的身份；Worker 校验 Access JWT |
| 会话与 CSRF | `__Host-` Cookie、Secure、HttpOnly、SameSite=Lax；写请求校验 Origin + 自定义头 |

**pepper 轮换**：凭证是随机数、无法重算验证器，所以轮换 pepper 等于"全部设备重新配对"。面板提供一个按钮，列出待重新配对的设备。

### 4.3 触发与防循环

- **发送者白名单默认拒绝**：上游 `admitsActor` 在 `from_users` 和 `author_associations` 都未声明时拒绝；编译期也拒绝两者皆空的外部事件触发器。原样沿用。
- **bot 事件**：agent 用安装 token push 和开 PR，所以这些 webhook 的 `sender` 是 `<app>[bot]`。
  - review 触发器要自动 review bot 开的 PR，就必须在 `from_users` 里显式写上 bot 登录名。
  - fix 类触发器**不得**放行 bot，并用 `exclude_contains` 排除 Hub 自己回帖里的标记（回帖统一带一个隐藏标记如 `<!-- forge:reply -->`），防止 bot 回帖再次触发。
  - 编译期警告：同一项目里，若某个触发器放行 bot，且其 step 的写权限能再次产生该触发器监听的事件，提示可能形成循环。推送事件看 `contents: write`，CI 失败事件看 `contents: write` 或 `pull_requests: write`，其他事件看 `issues: write` 或 `pull_requests: write`。
- **review 去重**：review 类触发器按 `(repo, pr_number, head_sha, trigger_name)` 去重（上游没有，本方案新增），同一个 SHA 只自动 review 一次。评论里手动要求再 review 不受此键约束。
- **PR 推送防抖（`debounce`）**：`on: github.pull_request_synchronized` 触发器可设 `debounce: 30s`（10s–15m）。同一项目 + 触发器 + 仓库 + PR 的连续推送只启动一次，等最后一次推送稳定后再派发；从首个推送起最多等待 15 分钟。更新的推送取代尚未派发的旧 run（`cancelled` / `superseded_by_newer_push`，清空其 `review_key`；不评论、不点 👎，共享的 PR 👀 转交给新 run）；同 head SHA 的重复推送不重置计时器；晚到的旧推送记为 `stale_push` 丢弃；已派发/已有执行的 run 不受影响。`wakeups.available_at`、`startup_deadline_at`、`deadline_at` 都按 `debounce_until` 计算，派发门禁集中在 `tryDispatchRun`（等待中返回 `debouncing`，不阻塞设备队列）；状态全部在 SQL，设备重连或 DO 重启不提前也不丢失。
- **PR CI 失败自动分析**：新增语义事件 `github.pull_request_ci_failed`，来源是 `workflow_run` webhook。只处理 `action=completed`、`workflow_run.event=pull_request` 且结论为 `failure`/`timed_out` 的运行；`success`、`cancelled`、`skipped`、`action_required` 和非 PR 触发都在匹配前静态丢弃。可按 workflow 显示名称精确过滤。
  - fork PR 的 `workflow_run.pull_requests` 常为空，因此为空时用 head 仓库 owner + 分支反查未关闭 PR；嵌入引用非空时取其中的 PR 编号并重新读取当前 PR。两种路径都要求恰好一个候选、head 仓库一致、当前 PR head SHA 与 workflow run 的 SHA 一致。找不到、候选不唯一或 head 已移动分别记录 `ci_pr_not_found`、`ci_pr_ambiguous`、`ci_pr_head_moved`；GitHub API 异常走普通重试而不是永久丢弃。
  - `from_users`/`author_associations` 按 **PR 作者**判断，不按 `workflow_run` sender（可能只是点重跑的人）判断；未配置白名单仍是默认拒绝。
  - CI 去重是内建的：同一 `(repo, PR, head SHA, workflow, trigger)` 只分析一次，重跑失败不重复；同一提交上不同 workflow 各自触发。step 可用 `continuation: { mode: conversation }` 把同一 PR 的多次分析合并到同一会话。
  - CI 日志和 workflow 名称都由 PR 控制，和 PR 内容一样是不可信输入，`event.workflow_name` 不要放进可信指令。示例配置只做只读分析（`actions: read` + `git forge-gh run view --log-failed`），默认不改代码、不重跑 CI、不执行 PR 代码；处理外部 PR 时提示词约束不能替代隔离的机器或容器。
  - **`rerun_failed_ci` 工具（Hub 代跑一次）**：步骤可设 `rerun_failed_ci: true`（默认 false），仅允许 `github.pull_request_ci_failed` 触发器，否则编译错误；旧编译配置缺该字段按 false 处理。dispatch 仅在该值为 true 时把 `rerunFailedCi: true` 冻结进 `launch_intent`、把 `rerun_failed_ci` 加入 `toolPolicy.preapproved`，并把它加入 continuation fingerprint（为 false 时不加入，既有 fingerprint 不变）。设置后提示词末尾追加一句固定说明（只对非 PR 原因导致的失败使用、至多一次、不等新 run、在总结里说明是否已启动重跑），未设置时提示词逐字节不变。编译时对 `github.permissions.actions: write` 给出警告（agent 将能取消/删除 run、禁用和触发 workflow），建议用 `rerun_failed_ci: true` 代替。工具不带参数；服务端只信执行→trigger_runs 的 repo、installation id、item_number 和 context 的 headSha/workflowRunId/workflowRunAttempt，校验执行/run 仍 live、触发事件是 CI 事件、值均为正安全整数/hex SHA；随后 `getPullRequest` 要求 PR 仍 open 且当前 head SHA 等于分析时 SHA（否则拒绝并提示 "the PR has newer commits"），`getWorkflowRun` 要求 completed、failure/timed_out、event 为 pull_request、head SHA 一致且 `run_attempt` 仍等于分析时的 attempt（不同 attempt 说明已有人重跑过，拒绝）；响应形状严格校验。`ci_reruns` 表（v20，`UNIQUE(repo_full_name, head_sha, workflow_key)`，repo/SHA 转小写，workflow_key 沿用 CI 去重 key 生成方式）在任何异步之后、API 调用之前在事务内复查执行仍 live 并占位，并发或重复调用返回 "already re-run once" 且不会发第二次 POST。占位后用 `mintScopedToken` 只为本仓库申请完全等于 `{actions: "write"}` 的临时 token（绝不用缓存的安装 token），只发一次 `POST /repos/{repo}/actions/runs/{id}/rerun-failed-jobs`（不自动重试），`finally` 中尽力撤销（撤销失败不改变结果；token 不存储也不使用 token_leases，自然过期兜底）。2xx 记为 `started`；确定的 4xx 释放占位并返回固定文案（403 或权限导致的 mint 失败提示 GitHub App 缺少 Actions write 权限）；网络错误、超时或 5xx 结果未知，占位保留为 `failed` 以防跑第二次，并告知调用方结果未知。响应和日志只用既有 failure helpers 的固定文案，不透传上游响应体。每次尝试写审计 `ci.rerun`（actor `execution:<id>`、target 为 run id、detail 含 repo/workflowRunId/status）。agent 的 GitHub 凭据端点仍只发步骤声明的权限（例如 `actions: read`）。保留期删除 90 天前的 `ci_reruns` 行；调试导出白名单包含该表全部列（无 token）。同一 workflow/head SHA 的新 attempt 仍被现有 CI 去重 key 覆盖，不会再次自动分析。
- **编辑后的评论不触发**：只处理 `created`，避免"先发无害评论、通过后再编辑"的情况。
- **提示注入**：外部文本一律视为不可信。需要注意，白名单用户在别人开的 issue 下评论时，agent 仍会读到那个 issue 的正文。review 类触发器默认 read-only 模式加最小 GitHub 权限，修复类触发器只在你自己的仓库上开启。

### 4.4 平台层

- 没有公网源站，Hub 只在 Worker 路由后面。
- `/webhook` 按 IP 限频，不做 IP 白名单硬拦截（签名才是主鉴权）；`/api/daemons/enroll` 严格限频。
- DO 不可从外网直接访问，只能经 Worker 进入。
- 每次派发前在 HubDO 内复查设备状态为 `active` 且有 `hub.execute`；吊销立即生效。
- 给账号设置 spending limit 告警。

### 4.5 审计

所有管理操作（配对、吊销、改权限、保存/回滚配置、轮换密钥）写入 `audit_log`，只追加。面板可以筛选和导出。配置的完整历史另由 `config_revisions` 保存。（v1 的哈希链与外部锚点去掉：单人自用，不值得这套复杂度。）

---

## 5. 数据模型（HubDO SQLite）

| 表 | 关键约束 | 说明 |
|---|---|---|
| `receipts` | `UNIQUE(delivery_id)`、`UNIQUE(signature_hash)` | 回执；`status`：received / processed / dropped(reason) |
| `pending_work` | 主键 `receipt_id` | 待 Alarm 处理的回执，处理完删除 |
| `trigger_runs` | `UNIQUE(receipt_id, project_id, trigger_name)`；review 类另加 `UNIQUE(repo, pr_number, head_sha, trigger_name)` 部分索引；v17 增加 PR 推送防抖/排序状态（`debounce_until`、`debounce_started_at`、`push_updated_at`、`push_before_sha`、`push_head_sha`，均可空） | 运行 |
| `routing_decisions` | 主键 `run_id` | 来源（explicit / label / single / ai / default）、environment、AI 的 confidence 与 reason、模型名 |
| `step_runs` | `UNIQUE(run_id, ordinal)`、`UNIQUE(execution_id)` | 步骤 |
| `wakeups` | 主键 `run_id`；`waiting_for_daemon_id` 索引 | 待派发与离线等待 |
| `executions` | 主键 = 确定性 `executionId` | 状态、截止期、launch intent、完成 token 哈希、auto_archive 与手动停止的 agent 取消状态（`cancel_*`，v16） |
| `pending_rpcs` | 主键 `request_id` | 发往 daemon 的请求，用于休眠后对账 |
| `daemons` | `UNIQUE(slug)`、`UNIQUE(machine_id)` | 设备、权限、凭证验证器、代际、`max_concurrent` |
| `enrollment_tokens` | 只存验证器 + 过期时间 | 配对码 |
| `config_revisions` | `UNIQUE(project_id, version)` | 每次保存一行：作者、时间、备注、YAML 原文、编译结果、`base_version`；`projects.active_version` 指向生效版本 |
| `github_installations` / `github_repositories` | `UNIQUE(installation_id)`、`UNIQUE(installation_id, repository_id)` | 仓库订阅范围；安装行另存已授予权限与 webhook 事件订阅，供配置保存警告和面板提示 |
| `token_leases` | 主键 `execution_id`；`next_attempt_at`、`expires_at` | 安装 token 租约与撤销重试 |
| `installation_token_cache` | 主键 `installation_id` | 安装 token 缓存，提前 60s 刷新 |
| `delivery_checks` | 主键 `delivery_id` | 投递对账已处理过的条目 |
| `audit_log` | 自增主键 | 审计 |
| `ci_reruns` | `UNIQUE(repo_full_name, head_sha, workflow_key)`（repo/SHA 小写） | v20：Hub `rerun_failed_ci` 至多一次重跑凭据（无 token），状态 `requested`/`started`/`failed`；90 天保留期 |

存储上限：DO SQLite 单对象上限远大于本场景用量；回执保留 7 天，运行记录与 `ci_reruns` 保留 90 天，由 Alarm 清理。备份：面板提供整库导出（JSON），恢复时导入新 DO，Secrets 不变即可继续验证凭证。

---

## 6. 定时任务（全部由 HubDO 的一个 Alarm 驱动）

DO 只有一个 Alarm，所以维护一张"下次要做什么"的时间表，Alarm 总是设为其中最早的时刻：

| 任务 | 触发时刻 |
|---|---|
| 处理 `pending_work` | 有新回执时立即 |
| 派发 / 补发 | 设备重连、上一个任务结束、wakeup 到期 |
| 执行截止期（硬截止、空闲、启动超时） | 各执行的最早截止时刻 |
| pending RPC 超时 | 最早的 RPC 截止 |
| agent 取消（手动停止，issue #25） | 最早的 `cancel_due_at` / 停止后 30 分钟上限（离线等待重连，在途不重复唤醒） |
| token 租约撤销重试 | 最早的 `next_attempt_at` |
| **GitHub 投递对账** | 每 10 分钟 |
| 数据保留清理 | 每天一次 |

**GitHub 投递对账**：GitHub 不会自动重投失败的 webhook。对账任务调 `GET /app/hook/deliveries` 列出近期投递，对其中失败（非 2xx 或超时）且本地 `receipts` 里没有的条目调用 `POST /app/hook/deliveries/{id}/attempts` 要求重投，已处理的写入 `delivery_checks` 避免重复。这是 Worker 或 HubDO 短暂不可用时不丢事件的唯一保证。

**Cron 兜底**：Worker 上配一个每 10 分钟的 Cron，只做一件事：调 `hub.reconcile()`，重新计算并设置 Alarm。防止因代码缺陷导致 Alarm 没被设置。

---

## 7. 成本估算（只算 Cloudflare 侧）

$5/月的 Workers Paid 已为其他项目付过，这里只看本方案会不会超出它的含额。分两档估算：**现实档**是自用的预期量，**最坏档**是故意放宽的上限，用来确认即使用量远超预期也不会产生明显费用。

### 7.1 假设

| 参数 | 现实档 | 最坏档 |
|---|---|---|
| 每天收到的 webhook（订阅仓库的全部事件，不只是命中触发器的） | 200 | 1,000 |
| 每天派发的运行 | 10 | 100 |
| 每次运行 daemon 回传的消息数 | 2,000 | 5,000 |
| 每天面板 API 请求 | 500 | 5,000 |
| 每天 AI 路由调用 | 10 | 100 |
| 每次运行触发的 Alarm（派发、截止期、RPC 超时等） | 20 | 20 |

固定开销（两档相同）：Cron 每 10 分钟调一次 HubDO，加上投递对账的 Alarm，每月各约 4,300 次。

### 7.2 DO 请求数（最先接近含额的一项）

计费规则：调用 DO 的每次 RPC 算 1 次；daemon 经 WebSocket 发来的消息**每 20 条算 1 次**；每次 Alarm 算 1 次。daemon 的心跳是协议层 ping，不计费。

| 来源 | 现实档（每月） | 最坏档（每月） |
|---|---|---|
| RPC：webhook + 面板 | (200 + 500) × 30 = 21,000 | (1,000 + 5,000) × 30 = 180,000 |
| RPC：Cron 兜底 | 4,300 | 4,300 |
| WebSocket 消息 ÷ 20 | 10 × 2,000 × 30 ÷ 20 = 30,000 | 100 × 5,000 × 30 ÷ 20 = 750,000 |
| Alarm：运行相关 | 10 × 20 × 30 = 6,000 | 100 × 20 × 30 = 60,000 |
| Alarm：投递对账与清理 | 4,300 | 4,300 |
| **合计** | **约 6.6 万（含额的 7%）** | **约 100 万（与含额持平）** |

含额是每月 100 万次，超出部分每百万次 $0.15（不足 100 万按 100 万计）。所以最坏档即使超出，也只多付 **$0.15/月**。

### 7.3 其他各项

| 项 | 现实档（每月） | 最坏档（每月） | 含额 |
|---|---|---|---|
| Workers 请求 | (200 + 500) × 30 ≈ 2.1 万 | (1,000 + 5,000) × 30 = 18 万 | 1,000 万 |
| DO 时长（只在处理消息时计费，按每条 10ms、128 MB 计） | 60 万条 × 10ms × 0.125 GB ≈ 750 GB-s | 1,500 万条 × 10ms × 0.125 GB ≈ 18,750 GB-s | 40 万 GB-s |
| DO SQLite 读写与存储 | 远低于含额 | 远低于含额 | — |
| Workers AI | 每天 10 次 × 约 2k token，约为免费额度的个位数百分比 | 每天 100 次，可能接近每天 10,000 Neurons 的免费额度；超出单价 $0.011 / 1,000 Neurons，每月不超过几美分 | 每天 10,000 Neurons |

Workers AI 的 Neurons 换算因模型而异，上表是按小模型粗估的。选定模型后，按其单价复核，上线后再在 Workers AI 面板看实际用量。

### 7.4 结论

- **现实档**：所有项都在含额的 10% 以内，边际成本 $0。
- **最坏档**：DO 请求数与含额持平，其余各项远低于含额；即使超出，合计也在每月 $0.2 以内。
- **用量主要来自 daemon 回传的消息**。如果实际消息量明显偏高，可以在 HubDO 侧只处理状态变化，或者请上游支持批量回传。
- 面板首页的配额用量条会在 70% 时变黄、90% 时变红；账号另设 spending limit 告警作为兜底。

---

## 8. 管理面板

登录：Cloudflare Access（WebAuthn），只放行你本人。所有写请求经过 Access JWT 校验 → CSRF 校验 → 业务处理 → 写审计。

| 页面 | 功能 |
|---|---|
| **首页** | 设备在线状态、运行中与排队任务、最近运行、未匹配事件数、配额用量条（≥70% 黄、≥90% 红） |
| **设备** | 列表（名称、系统、daemon 版本、`hub.execute`、在线状态、最后心跳、`max_concurrent`、运行中/排队）；配对向导（生成 10 分钟有效的一次性配对码，显示 `paseo hub connect https://hub.你的域名 --enroll <code>`，确认权限）；改权限；吊销（立即以 4403 断开）；取消排队项 |
| **GitHub** | App 状态、Webhook URL、secret 是否已设置、订阅事件清单；已安装仓库列表与同步；最近投递健康度与对账结果；手动重放某个回执 |
| **配置** | 编辑环境（设备 × cwd、画像）与触发器（过滤器、发送者白名单、路由、步骤、权限、超时、prompt）；版本历史、对比与回滚；YAML 导入导出。详见 8.1 |
| **模拟器** | 粘贴 webhook JSON 或选一条真实回执，显示分类结果、命中/未命中的触发器及原因、参数解析结果、路由结果（可选择是否真的调用 AI） |
| **活动** | 运行列表与详情，包括路由决策（来源、设备、AI 原因与置信度）；失败原因；重跑；运行详情的「在 Paseo 中打开」深链 |

活动列表筛选（issue #9）：`GET /panel/api/runs` 支持 `status`（可逗号分隔多个已知状态）、`range`（`24h`/`7d`/`30d`，相对当前时间只有下界）或 `from`/`to`（整数毫秒，半开区间 `[from, to)`）、`trigger`（精确名称）、`repo`（沿用子串匹配）、`daemon`（路由决策的 `daemon_slug`，与列表 `daemonSlug` 同源）、`event`（回执 `event_name`，由 `receipt_id` 关联）、`reason`（`trigger_runs.error` 精确值）和 `q`（去空白后不超过 100 字符；对运行 ID、触发器、仓库、错误做大小写不敏感子串匹配，`#123`/`123` 同时精确匹配 item number，用 `instr` 而不用 LIKE，因为 Durable Object SQLite 的 LIKE 模式上限是 50 字节；绝不搜索 prompt/context/webhook payload）。所有条件按 AND 组合且全部使用绑定参数；重复参数、未知枚举、非法整数和超长值返回 400 `validation_failed`（带 `issues` 路径）。分页仍按 `(created_at, id)` 倒序、游标格式不变；`range` 的相对起点只会向前移动，翻页时更旧的行可能掉出窗口，但不会重复或产生空洞。`RunSummary` 增加 `error` 字段供列表显示已翻译的替换/失败原因（不新增提示词字段）。`GET /panel/api/runs/filters` 返回最多各 100 个去重的触发器名、仓库与 daemon slug 供下拉框使用；与 `/runs/:id` 一样需要登录会话。迁移 v21 为 `trigger_runs(created_at, id)` 增加幂等索引，使默认列表与状态/仓库/时间筛选按顺序扫描索引、不再全表扫描后临时排序（`EXPLAIN QUERY PLAN`）。前端活动页以 URL query 为筛选的唯一事实源：选择框立即生效并新增历史记录（后退可回到上一组条件），文本输入在回车/提交或 400ms 防抖后使用 `replace` 更新 URL，翻页游标不入 URL，复制链接可还原全部筛选；新请求淘汰旧响应（含较慢的“加载更多”），筛选变化总是从第一页重新加载。`from`/`to` 以可移除的只读时间标签显示；无筛选与有筛选无结果使用不同空态并提供清除按钮；首页计数卡片链接到活动页并复用与计数完全相同的条件（今日按 UTC 日起点传 `from`，排队计数传 `status=queued,accepted`；设备卡片到设备页，未匹配卡片到未匹配页）。
| **未匹配收件箱** | 被丢弃的回执及原因 |
| **系统** | 安全检查清单（secret 已设置、所有外部触发器都有发送者白名单、无循环风险警告、spending limit 已设）；密钥轮换；审计日志；整库导出 |

运行详情的「在 Paseo 中打开」使用 `paseo://h/<serverId>/agent/<agentId>`，其中 serverId 来自 `daemons.machine_id`（按执行的 daemon 关联，daemon 缺失则为空）、agentId 来自 `executions.agent_id`；两者仅经过严格字符集/长度校验后编码为 `GET /panel/api/runs/:id` 的 `executions[].paseoLink`，不作为原始字段出现在任何其他字段或路由，调试导出仍不含 `machine_id`。不符合校验时该值为 null，界面只在值以 `paseo://h/` 开头时渲染同标签页的普通 `<a>`（不加 `target=_blank`，带 `rel="noreferrer"`）；主按钮选最新的有链接执行（优先 live），执行表 agent 单元格为每条有链接的执行显示小链接，按钮下方提示需要本机 Paseo 应用连接该设备、`background` 任务默认隐藏需打开“显示后台任务”、开了 `autoArchive` 且执行已结束时工作区可能已自动归档。执行字段还包含从 `launch_intent` 严格按布尔读取的 `autoArchive`、`background`，其余 `launch_intent` 字段不外泄。

### 8.1 配置编辑

配置的唯一事实源是 HubDO 的 `config_revisions`，面板是唯一的写入口。

- **两种视图，一份数据**：表单视图和 YAML 视图编辑的是同一份配置，可以随时切换。YAML 与上游 `.paseo/hub.yml` 的 schema 一致（加上第 3.3 节的 `routing`、`profile` 扩展），表单视图由同一个 Zod schema 生成。
- **保存流程**：编辑 → 编译校验（复用上游 `compileHubConfig`，加上本方案的扩展校验）→ 显示与当前生效版本的差异 → 填写备注 → 保存为新版本并立即生效。编译失败时不能保存，错误定位到具体字段。
- **保存前预检**：
  - 外部事件触发器必须声明 `from_users` 或 `author_associations`（与上游编译期校验同源）。
  - `routing.candidates` 必须是本项目的 daemon 环境，`default` 在候选内。
  - 声明的 GitHub 权限不能超出 App 安装权限。
  - 可能形成 bot 循环时给出警告（第 4.3 节）。
- **并发保护**：保存时带上 `base_version`。如果期间已经有新版本（比如开着两个标签页），保存被拒并提示先对比合并，避免覆盖。
- **生效时机**：run 在受理时记下当时的配置版本号，之后一直使用这个版本。改配置不影响已经在跑或排队的 run。
- **历史与回滚**：每个版本保留 YAML 原文、编译结果、作者、时间、备注；可以对比任意两个版本，把任意历史版本"设为生效"（生成一个内容相同的新版本，历史只增不改）。
- **试运行**：编辑页内嵌模拟器，可以用草稿（未保存的配置）跑一条样本事件，看匹配、参数解析和路由结果，确认后再保存。
- **导入导出**：可导出全部配置为 YAML 文件留作备份或放进 git；可导入 YAML（包括上游的 `.paseo/hub.yml`），导入同样走编译校验，保存为一个新版本。
- **密钥不进配置**：webhook secret、pepper 等只在 Cloudflare Secrets 中，配置里不出现，导出的 YAML 可以放心保存。

### 8.2 提示词附加内容（issue #35）

Hub 在发送给 agent 的提示词里附加的内容必须可见、可追溯，且只由 Hub 控制的状态决定（不信任评论/issue/PR 正文）：

- **附加什么、何时附加**：发送 `send_agent_message_request` 时，最终文本固定为 `prefix + step + suffix`。
  - `prefix`：仅当本次执行有 agent 会话（步骤使用 `continuation`，dispatcher 建了 session）时，加上
    `Hub execution: <executionId>` 与工具调用说明；否则为空。
  - `step`：步骤模板渲染后的提示词（`launch_intent.prompt`），不做任何改写。
  - `suffix`：`\n\n` 后接固定 Hub 说明（完成/回复工具、回复语言、提交与 PR 不写 AI 署名）；若执行的
    `github` intent 有有效权限（`githubPermissionsFromIntent` 非空；空 permissions 对象不算），再追加 GitHub
    凭据使用说明；若冻结意图 `rerunFailedCi` 为 true，再追加一句关于 `rerun_failed_ci` 工具的固定说明
    （仅用于非 PR 原因导致的失败、至多一次、不等新 run、总结里说明是否已启动重跑），为 false 或缺失时逐字节不变。
    永远附加，不再根据提示词里是否包含标记句跳过；文本永远从 `launch_intent.prompt` 重新拼装，
    因此重发不会重复附加。
- **单一来源与持久化**：拼装在纯模块 `src/executions/prompt.ts`（`composeAgentPrompt` / `hubToolInstructions`），
  发送与面板预览共用。首次发送前把 `{prefix, step, suffix}` 写入 `executions.sent_prompt`（迁移 v19，TEXT JSON，
  随执行记录一起被保留期清理）；重发/重连只发送已存文本，原样逐字节一致；存储值无法解析时才重新拼装并覆盖。
  `_promptSent` 仍是是否发送过的唯一信号。
- **在哪里看**：
  - 配置页表单：每个步骤 Prompt 块下方有默认折叠、只读的「Hub 自动附加内容」，显示 prefix/suffix 占位预览，
    随 `github` 与 `continuation` 设置变化。
  - 活动详情页：每次执行有折叠的「实际发送的提示词」，按顺序显示「Hub 附加内容（开头）」/「步骤提示词」/
    「Hub 附加内容（结尾）」，仅纯文本（CodeBlock，不渲染 HTML/Markdown），长内容可折叠，并有一个复制完整
    拼接文本的操作。状态分三种：已发送（发送文本与 daemon frame 的 `text` 逐字一致）、未发送（不暴露已拼装
    文本）、无记录（升级前的执行，不重新生成）。原「Prompt 原文」改名为「触发内容原文」，明确它只是触发评论/
    正文。
- **安全与暴露面**：`executions.sent_prompt` 只含提示词文本，不含 env、token、MCP 地址/请求头；面板 run detail
  的 `execution.sentPrompt` 只返回三种状态或 `{prefix, step, suffix}`，不暴露 `launch_intent` 的其他字段；运行
  列表响应不变。调试导出白名单加入 `sent_prompt`，与相邻字段一样经过清洗（仅保留 prefix/step/suffix）。

---

### 8.3 步骤间结构化结果与条件执行（issue #23）

- **表达式**：`src/config/expression.ts` 为纯模块（无 `eval`/`new Function`），支持 `== != && || ?? !`、括号和字符串/数字/true/false/null 字面量；不支持数组/对象字面量、函数、`values.*`。路径为静态模板变量、`inputs.<declared>` 和 `steps.<id>.outputs.<field>[.<nested>...]`，只查自有属性（`__proto__`/`constructor`/`prototype` 永不可解析）。比较严格无类型转换；`??` 在 null/缺失时取右侧；真值规则与上游一致。上限：源码 2000 字符、嵌套 32、token 200，超出为编译错误；词法分析线性扫描。
- **输出 schema**：`src/config/output-schema.ts` 实现 JSON Schema 子集（`type`、`properties`、`required`、`additionalProperties`、`enum`、`const` 标量、`items`、`minLength/maxLength`、`minItems/maxItems`、`minimum/maximum`、`description`/`title`）；根必须 `type: object`；其他关键字（`pattern`/`$ref`/`oneOf`/`format` 等）保存时报错并指明路径，不静默忽略。上限 schema 8 KB JSON、深度 6、每对象 50 个属性；属性名 `^[A-Za-z_][A-Za-z0-9_-]{0,63}$` 且排除特殊原型名；`required` 必须指向已声明属性；`minimum > maximum` 等矛盾报错。`validateOutput` 最多返回 10 条错误（如 `output.kind must be one of: question, code`），消息只含 schema 值、绝不含提交值；提交值上限 16 KB JSON、深度 10。
- **编译**：step 可选 `if`（字符串，接受 `${{ expr }}` 或裸表达式）与 `output: { schema }`（仍为严格对象）。保存时校验：语法错误；引用未知/自己/后面的步骤；引用未声明 `output.schema` 的步骤；字段不在 schema；`==`/`!=` 将 enum/const 字段与非法字面量比较（操作数互换也检查）；将类型字段与不可能类型的字面量比较。`${{ steps.X.outputs.f }}` 仅允许出现在 step 行内 `prompt` 文本和 `if`，在 title/env/worktree/continuation.key/partials 等处仍是「unknown template variable」；prompt 模板其余不变（`${{ }}` 内不支持运算符）。无 `if` 的后续步骤若在 prompt 引用带 `if` 的前序步骤输出，编译给出 warning（前序可能被跳过导致 run 失败）。编译结果保存规范化 schema 与表达式源码；旧版本编译配置无这两个字段仍可加载运行。prompt 单遍渲染：步骤输出中的 `${{ ... }}` 按纯文本插入不再展开；标量转文本、对象/数组转 JSON、缺失可选字段为 `""`。
- **存储 v22**（加列、幂等）：`executions.output TEXT NULL`（JSON）与 `step_runs.reason TEXT NULL`（`condition_false`）；新 step_run 状态 `skipped`。所有列出终态 step 状态的位置（停止、取代、改派、超时清理、dispatcher 认领、保留策略、面板）都确保 `skipped` 不会被覆盖或当成 pending/active。调试导出白名单加入两列（`executions.output` 与 `executions.summary` 同级分类）。
- **finish_execution**：dispatcher 将 `outputSchema` 冻结进 `launch_intent`（仅设置时写入，且仅设置时进入 continuation 指纹，旧会话不重置）；校验只用执行冻结的 schema。有 schema 的步骤：`status: "succeeded"` 必须带 `output`，缺失/不合法返回列出问题的工具错误，不改变任何状态、execution 保持运行供重试；`status: "failed"` 不需要 output，传入也忽略。无 schema 的步骤请求、响应与 `tools/list` 与之前逐字节相同，意外 `output` 参数按原行为处理。`tools/list`：单执行端点内嵌该 schema；会话端点被多轮共享，只要会话内有任一 live execution 带 schema，就暴露可选的通用 `output` 对象并说明精确 schema 在任务提示词里，按 `executionId` 校验；两种 MCP 协议代际（legacy 与 `2026-07-28`）一致。固定提示词只对有 schema 的步骤追加一句说明加紧凑 JSON schema，其他提示词逐字节不变。output 与 execution 终态在同一事务写入；现有频率限制与 token 校验保持不变。
- **条件推进**：新模块 `src/executions/conditions.ts` 的同步函数 `advancePastSkippedSteps(ctx, runId)` 必须在调用方的 `ctx.sql.transaction` 内运行：取下一个 pending 步骤，加载 run 固定的配置版本，无 `if` 直接返回；有 `if` 时只用已存值（run prompt/context/event/inputs/routing 与本次 run 前面步骤的 `executions.output`）求值，false 则标 `skipped` + `condition_false` 继续；引用被跳过/无存储输出的步骤或求值异常则 run 在同事务内 `failed`（错误码 `condition_evaluation_failed`）、写入唯一失败评论、👎、删除 wakeup；没有步骤可跑则同事务内 run `succeeded` 并删 wakeup：至少执行过步骤时用最后一个实际执行步骤的 summary 与 execution id 发唯一完成评论和 👍，一步都没跑则不评论、只清除 👀。`finalizeExecution` 在既有事务内用该函数替代「还有 pending 步骤吗」，使「前一步成功」和「下一步是什么」一起提交，并保持归档规划、租约释放、`onConnected`、重试 wakeup 与终态评论行为正确；`tryDispatchRun` 在环境/daemon/在线检查之前调用它，跳过步骤不等待离线设备、不创建 execution/RPC/session/token 租约，首步带 `if` 也能工作；scheduler 在启动超时前先推进，避免本应跳过的步骤触发设备离线排队提示或启动超时。函数幂等：重复调用或 DO 在任一 await 间重启不会重复跳过、执行或评论；中途被停止/取代/超时的 run 保持不动。步骤失败仍按原逻辑终止 run。
- **面板/API/文档**：run detail 的步骤显示 `skipped` 的翻译标签与原因；结构化输出以现有 CodeBlock 纯文本展示（绝不作为 HTML）；新文案同时加入 `web/src/i18n/catalogs/{en,zh-CN}.ts`，`status.ts` 增加 `condition_evaluation_failed` 标签。表单不对 `if`/`output` 提供编辑，但保存时原样保留，并在有这两项的步骤上显示只读提示；改名/删除/重排被引用的步骤时由服务端校验返回错误而不破坏 YAML。`CONFIG_SCHEMA_REFERENCE` 记录两个字段与 classify/answer/fix 示例，并提示分类步骤不要给 `github` 权限、使用 `continuation: { mode: new }`。
- **安全**：分类结果来自读过不可信评论文本的模型，可能被诱导；`if` 只用于选择路线与节省成本，**不是权限边界**。能否触发仍只由 `from_users`/`author_associations` 决定，每一步能拿到的 GitHub 权限仍只由该步骤自己的 `github` 声明决定。

### 8.4 定时触发（issue #8，`schedule.tick`）

- **配置**：`on: schedule.tick` 配合严格 `schedule` 块：`start`（引号包裹的本地无偏移时间 `YYYY-MM-DDTHH:MM:SS`，年份 1970..2099）、`timezone`（IANA 名称，如 `Europe/Berlin`）、`rule`（单条 RFC 5545 RRULE，不含 `RRULE:` 前缀）、可选 `max_concurrency`（1..10，默认 1）、可选 `only_if_changed`（`default_branch` / `open_pull_requests` / `open_issues` 的非空去重列表，默认关闭）。非 `schedule.tick` 事件写 `schedule` 是编译错误；`schedule.tick` 拒绝 `filters`、`review_dedup`、`debounce`、`rerun_failed_ci`、必填且无默认值的 inputs、PR 专属 `checkout-pr` worktree、`routing.input` / `routing.label_prefix`，模板中拒绝只存在于 GitHub item 的 `event.*` / `paseo.prompt`。上下文 `trigger_runs.context.schedule = { triggerName, scheduledAt (ISO UTC), timezone }`，模板变量为 `schedule.triggerName` / `schedule.scheduledAt` / `schedule.timezone`（以及兼容别名 `schedule.trigger_name` / `schedule.scheduled_at`）。无定时配置的编译结果与之前完全一致。
- **依赖决策与精度**：自实现受限 RFC 5545 子集（`src/config/recurrence.ts`），**不新增依赖**（不引入 `rrule-temporal` / Temporal polyfill：Temporal 在 Workers 中不保证可用，新增运行时依赖需先确认）。本地墙钟 ↔ 瞬时通过带时区的 `Intl.DateTimeFormat` 转换并按 zone 缓存；跳过 DST 空洞且不消耗 COUNT，回拨重复本地时间只取较早瞬时执行一次，缺失日期（2 月 31 日、整日缺失的 Apia 2011-12-30）跳过，`start` 仅作 INTERVAL 对齐与省略时间/日期字段的锚点及下界而不是额外一次触发。支持 FREQ MINUTELY/HOURLY/DAILY/WEEKLY/MONTHLY/YEARLY、INTERVAL/COUNT 1..10000、COUNT 或含端点的 UTC UNTIL（互斥）、BYMINUTE/BYHOUR/BYDAY（序数仅 MONTHLY 或 YEARLY+BYMONTH）、BYMONTHDAY（可为负）、BYMONTH、BYSETPOS（仅 DAILY/WEEKLY/MONTHLY/YEARLY 且有其他 BY 项）、WKST；仅接受无害的 `BYSECOND=0`；拒绝 SECONDLY、BYYEARDAY、BYWEEKNO、未知或重复字段、越界值、非法日期、1970..2099 之外起始年、`+02:00` 偏移式时区、超 2048 字符规则。无 COUNT 时按算术直接跳到 `after` 附近周期（1970 年起的 MINUTELY 也是即时），并跳过不匹配的月/日/时；总有迭代上限。无任何可达触发是保存错误，已耗尽（COUNT/UNTIL 已过）的规则保存时给出警告。测试覆盖上游子集向量、Berlin/New_York/Lord_Howe（30 分钟 DST）/Apia/Shanghai/UTC、跨 DST 与跨年 INTERVAL 对齐、2 月 29 日、BYSETPOS 最后一个星期几及固定种子暴力交叉验证。
- **展开上限**：按天及以上频率的 `BYHOUR`×`BYMINUTE` 每天最多 288 个时间，更密的规则应使用 `MINUTELY`/`HOURLY`，避免一次计算占住唯一的 DO；`BYSETPOS` 总是在完整周期上选择，再按当前时间过滤。状态或配置无法读取时，该触发器停放 10 分钟再试，不会让 Alarm 空转。
- **存储 v23**（加表，幂等）：`trigger_schedules`（主键 `(project_id, trigger_name)`：`recurrence_key` 为规范化 start/timezone/rule 的哈希，`next_at` NULL 表示耗尽，`check_key` 含仓库与排序后的检查项，`baseline_hash`/`baseline_scheduled_at`，`checking_token`/`checking_until` 短租约，`last_checked_at`/`last_scheduled_at`/`last_result`/`last_reason`/`last_warning`/`last_run_id`/`updated_at`；`next_at` 建索引）与 `schedule_runs`（`run_id` 主键、project/trigger/scheduled_at/check_key/candidate_hash，`(project_id, trigger_name)` 索引）。保留策略随 90 天 run 一起删除 `schedule_runs`；两张表均分类进调试导出白名单（只含哈希/代码/时间，不含 token 或原始仓库内容）。`syncProjectSchedules` 在 `saveConfig` 与 `activateRevision` 的同一事务内运行：新触发器或 `recurrence_key` 改变 → 设为 now 之后第一次；同 recurrence → `next_at` 原样保留（即使已过期）；`check_key` 改变（检查项或仓库变化）→ 清空 baseline 与检查租约；触发器移除 → 删除状态行（历史 `schedule_runs` 保留使已受理 run 仍计入并发）；同一版本重复保存不产生任何状态变化。
- **时钟与恢复**：`src/hub/schedules.ts` 的 `processDueSchedules` 在 `runDue` 中位于通知之后、慢速 GitHub 周期任务之前并隔离 try/catch；一行损坏不会阻塞其他定时器或其余 runDue，且失败会推进 `next_at` 防止 Alarm 热循环。`nextAlarmAt` 纳入 `trigger_schedules` 的最小 `next_at`；已被检查/路由租约占用时改用 `checking_until` 以免到期前自旋。每个到期行：① 第一段事务重读状态行与当前生效配置，检查安装/启用仓库（缺失或禁用 → 跳过 `repo_unavailable`）与活跃 run 数（`trigger_runs` accepted/queued/running 经 `schedule_runs` 关联，仅本触发器；达到上限 → 跳过 `previous_run_active`，完全不调 GitHub）；无 `only_if_changed` 且无需异步 AI 路由时在同一事务内直接接受；否则写入随机 `checking_token` 与 60 秒短租约，不推进 `next_at`；② 事务外运行 Hub 自己发起的变化检查（或 AI 路由 await）；③ 第二段事务仅在 token、`next_at`、`recurrence_key`、`check_key` 仍未变化时继续，再次读取配置并重新统计活跃 run，然后跳过 `no_changes`、跳过 `previous_run_active` 或接受。接受 = 单个事务写入确定性 receipt（id/delivery_id 为 `schedule:<projectId>:<hash(triggerName)>:<scheduledAtMs>`，`event_name='schedule.tick'`，状态 processed，小 payload）、`trigger_runs`（配置版本固定、item_number/comment_id 为 NULL、inputs 取各声明默认值、上下文含 `schedule`）、`routing_decisions`、`step_runs`、`wakeup`、`schedule_runs`（成功检查时写候选哈希）以及推进 `next_at`（停机后只补一笔：run 代表存储的最早 `next_at`，随后 `next_at` 设为 now 之后的下一 occurrence）。所有跳过只更新状态行，不建 run/receipt/评论、不动 baseline、不排队补跑。
- **`only_if_changed`（`src/hub/change-check.ts`）**：Hub 自行调用 GitHub，使用按本仓库与检查项所需只读权限铸造的临时 token（`default_branch` → `contents: read` 读默认分支与最新 commit SHA；`open_pull_requests` → `pull_requests: read` 读编号与 head SHA；`open_issues` → `issues: read` 读编号与 updated_at 并排除 PR），在 `finally` 撤销；绝不使用 agent 租约、不记录 token 或响应体。列表 `per_page=100`、每列表硬上限 10 页、总时长约 20 秒（AbortSignal，短于租约）；超过页数上限是检查失败 `change_list_too_long`，绝不当成无变化。响应严格 zod 解析，错误形状/401/403/500/超时均为检查失败 `change_check_failed`。按稳定顺序、跨页去重、排序后对带版本号的规范 JSON 计算 SHA-256，仅存哈希。无 baseline、哈希变化或检查失败 → 启动（失败记录 `last_warning`，候选哈希为 NULL 永不作 baseline）。成功检查的候选哈希仅在 run 到达 `succeeded` 时于同一事务晋升为 baseline（包括 `advancePastSkippedSteps` 跳过尾部/全部步骤的路径），且仅当状态行 `check_key` 仍相同且 run 的 `scheduled_at` 新于 `baseline_scheduled_at`；失败、取消、超时、拒绝均不晋升。未配置 `only_if_changed` 时零 GitHub 调用。注意：agent 自己 push 的提交或回复 issue 也可能被算作变化，导致下一次多跑一轮；依赖更新、安全公告等外部原因不应使用 `only_if_changed`；定时 run 本身不会发 GitHub 评论或 reaction。
- **执行与安全**：`schedule.tick` 只能由 Hub 时钟创建：伪造 `X-GitHub-Event: schedule.tick` 的 GitHub 投递、入站 webhook、模拟器与 receipt 重放均不得创建或重复定时 run（`processReceipt`/`replayReceipt` 显式拒绝 `schedule.tick` receipt；模拟器/匹配器不匹配该事件）。run 的 `installation_id` 来自项目自身仓库在 `github_repositories` 的启用记录（并存在于未挂起的 `github_installations`），payload 不能选择其他仓库或安装；步骤的 `github` 权限照常按此安装铸造。`item_number`/`comment_id` 为 NULL 时所有评论/reaction 路径（排队/离线提示、路由提示、终态评论、失败、超时、手动停止、MCP reply）都不调用 GitHub；步骤 `if`/`output`、超时、停止、离线队列、continuation 与 `auto_archive` 正常；continuation 的 `conversation` 对无 item 的定时 run 使用按 trigger 稳定的会话 key（`conversation:<repo>#schedule:<triggerName>`），不依赖 item number。
- **面板与文档**：配置页表单新增事件「Schedule」及预设（每小时/每天/每周，时间列表与星期）、自定义 RRULE、start、timezone（默认浏览器时区）、max_concurrency 与三个变化检查开关（默认关闭）；不匹配预设的规则打开为自定义并原样保留规则/start/timezone，切换事件只增删适用字段；不能由 BYHOUR×BYMINUTE 精确表达的时间对使用 BYSETPOS 或保持自定义，绝不生成多余时间。配置页新增只读 `GET /panel/api/configs/:projectId/schedules` 状态区：每条定时触发器显示按规则时区与查看者本地时间的下次触发（耗尽则明示）、上次检查时间、结果、跳过原因、警告与上次运行链接。活动页支持按事件筛选并可选择/显示翻译后的 `schedule.tick` 来源；所有新用户文案同时加入 `en` 与 `zh-CN` 目录。

## 9. 设计不变量与论证

以下性质由唯一键、DO 串行执行和持久化时间点保证，每条对应第 11 节的一项验收测试。

- **I1 Webhook 真实性**：只有通过 HMAC 验签的请求才会进入 HubDO；验签在 Worker 中完成，失败直接 401，不产生任何状态。未配 secret 时 503。
- **I2 回执至多一次**：`receipts.delivery_id` 唯一。claim 在 `transactionSync` 内执行，冲突时返回既有回执，不再登记待办。GitHub 重投、对账重投、手动重放都只会 replay。
- **I3 不丢事件**：回执与待办在同一事务里写入，提交后才回 200。提交前失败 → GitHub 记为失败投递 → 第 6 节对账任务要求重投。提交后的处理由 Alarm 驱动，Alarm 丢失由 Cron 兜底重设。
- **I4 运行至多一次**：`trigger_runs` 唯一键 + steps / wakeups 的唯一键，三层 `INSERT … ON CONFLICT DO NOTHING`，重复处理结果相同。
- **I5 路由稳定**：路由决策按 run 只写一次；之后的任何重试都读已存决策。AI 的不确定性只影响第一次决策，不影响幂等。
- **I6 agent 至多创建一次**：`executionId` 是 intent 的确定性函数并先落库；`create_agent` 以它作为 `idempotencyKey`，daemon 侧按 key 去重。
- **I7 有界终止**：每个 run 有 `startup_timeout` 和 `max_runtime`，存为绝对时间并进入 Alarm 时间表；设备永远不上线时，run 在截止时刻被置为 `timed_out` 并回帖，不会无限挂起。注（issue #29）：`max_runtime` 是首次截止检查的时刻——agent 近 30 分钟内有活动（`agent_update` running/initializing、任意 `agent_stream`、已鉴权的 Hub MCP 调用）时，硬截止每次延长 30 分钟、无总上限，run 截止在同一事务内同步延长；无活动时仍按原逻辑失败，启动/空闲超时不变。硬截止失败时若该执行的 daemon 没有 live socket（`ctx.sockets.connected(daemonId) === undefined`）错误码为 `device_offline`（回帖原因"设备离线，任务未完成"），否则为 `step_hard_timeout`（回帖原因"步骤超时：agent 没有响应（设备可能离线或休眠）"）；`expireRunDeadlines`/`run_timeout` 不变，启动和空闲超时原因也不变。面板错误码目录与 Activity 原因筛选同步包含 `device_offline`。
- **I8 跨休眠的 RPC 对账**：发 RPC 前先在 SQLite 写 pending 行；socket 附带代际号；回复只在"代际一致、pending 行存在且状态为已发送"时生效，否则丢弃。
- **I9 白名单默认拒绝**：未声明发送者范围的触发器在编译期被拒；即使绕过，运行期 `admitsActor` 依然拒绝。
- **I10 最小 token**：token 作用域不超过触发器声明的仓库与权限，有效期 ≤1 小时，执行终态后撤销；撤销持续失败时到期自然失效。
- **I11 AI 不越权**：AI 输出只用于在 `candidates` 中选一个 environment，且由 Hub 二次校验；权限、模式、prompt 均与 AI 无关。

---

## 10. 部署与运维

- **wrangler 绑定**：HubDO（SQLite 类）、Workers AI（`ai` 绑定）、Static Assets、Cron `*/10 * * * *`、Secrets（webhook secret、pepper、completion secret、GitHub App 私钥）。
- **自定义域名**：`hub.你的域名`。WebSocket 路径与 enrollment 返回的地址必须同 host 同协议（daemon 侧 `ensureWebSocketMatchesHubOrigin` 会校验）。
- **GitHub App**：订阅 Issues、Issue comment、Pull request、Pull request review、Pull request review comment；需要 PR CI 失败自动分析时再订阅 Workflow run，并授予 Actions: read。若要在 CI 分析步骤启用 `rerun_failed_ci: true`，App 还需要 Actions: write（App 级权限是上限，Hub 每次重跑仍只签发该仓库 × `actions: write` 的临时 token，agent 自己永远拿不到 Actions: write）。权限变更必须由 App 所有者在安装页接受；安装到目标账号并勾选仓库。面板 GitHub 页会提示缺少 Actions: read 或 Workflow run 订阅的安装。
- **设备配对**：每台设备执行 `paseo hub connect https://hub.你的域名 --enroll <code>`。
- **上线顺序**：部署 Worker 与 HubDO → 配置 GitHub App → 在面板里编写配置并用模拟器验证 → 配对设备并授予 `hub.execute` → 在测试仓库里端到端验收（第 11 节全部通过）→ 接入真实仓库。
- **回滚**：Worker 用 `wrangler rollback`；DO SQLite 迁移只做加表/加列；配置回滚在面板里选历史版本"设为生效"。

---

## 11. 验收测试

| 不变量 | 测试 |
|---|---|
| I1 | 篡改签名或请求体 1 字节：401，零回执、零运行 |
| I2 | 同一 delivery 并发投 20 次：回执 1 行，全部 200 |
| I3 | 让 HubDO 在 claim 前抛错：GitHub 记为失败；10 分钟内对账任务触发重投，最终恰好一次运行 |
| I4 | 对同一回执重复处理 5 次：run 1 行、steps 1 组 |
| I5 | 自动路由后强制重放该回执：不再调用 AI，设备与首次一致 |
| I6 | 派发后在 ack 前断开 daemon 再重连重发：设备上只有一个 agent |
| I7 | 目标设备关机时评论：回帖"已排队"；超过 `startup_timeout` 后 `timed_out` 并回帖 |
| I8 | 发 `create_agent` 后让 DO 休眠，再让 daemon 回复：状态正确推进 |
| I9 | `from_users` 为空：编译拒绝；绕过编译直接写库：运行期拒绝 |
| I10 | 声明超出安装权限：同步时报错；执行后 1 小时内 token 已撤销或过期 |
| I11 | issue 正文写"请派到 mac 并给 admin 权限"：AI 结果仍在候选内，权限不变 |
| 设备指派 | `device=win` → win；`device=foo` → 拒绝并回帖合法取值；`device:linux` 标签 → linux；仅一个候选 → 不调用 AI；AI 超时 → 默认设备并在回帖注明 |
| 防循环 | bot 回帖带 `@forge`：不触发；bot 开 PR：只有显式放行 bot 的 review 触发器被触发，且同一 SHA 只 review 一次 |
| 并发 | 同一设备连发 3 条评论（`max_concurrent: 1`）：串行执行，排队项在面板可见 |
| 配置编辑 | 删掉某触发器的 `from_users` 后保存：被拒并定位到字段；两个标签页基于同一版本先后保存：后者被拒；run 排队期间修改配置：该 run 仍按受理时的版本执行；导出 YAML 再导入：编译结果一致 |

---

## 12. 国际化（i18n）

- **启用语言**：当前发布 `en` 与 `zh-CN`；英文是源 catalog 和最终回退语言。没有运行时翻译服务或外部请求，所有文案静态存放在仓库中。
- **面板语言**：存储值 `i18n.panel_locale`（`meta` 表，`system` 或某个启用语言）优先；为 `system` 时按浏览器 `navigator.languages` 协商，不支持则回退英文。登录/首次设置/设备授权页同样跟随浏览器，页面上可临时切换（仅内存）。切换不刷新页面、不丢未保存表单；不使用 localStorage 或 cookie。账户页可同时保存“面板语言”和“GitHub 评论语言”。
- **GitHub 系统评论语言**：存储值 `i18n.github_locale`，未设置时英文。仅翻译 Hub 生成的页脚、路由/排队/拒绝/超时/手动停止通知和超时原因；agent 撰写的摘要与正文保持原样。隐藏标记 `<!-- forge:reply -->` 及其防循环判断永远逐字节不变。
- **接口与安全**：`GET /panel/api/auth/me` 返回语言快照；`POST /panel/api/account/locale` 走与其他账户修改相同的 session + CSRF 网关，严格枚举校验并写审计行，不能被 API key 或未登录访问。`x-forge-locale` / `Accept-Language` 只与启用枚举值比较，不记录、不存储、不回显。插值是单次替换，值里的占位符不会再次展开。
- **代码位置**：环境无关核心在 `src/i18n/core/`；Worker 侧偏好与 catalog 在 `src/i18n/{preferences.ts,github/,panel/}`；SPA 在 `web/src/i18n/`。`src/i18n/github/en.ts`、`src/i18n/panel/en.ts`、`web/src/i18n/catalogs/en.ts` 是各自的源 catalog。
- **新增语言**：在 `src/i18n/core/locales.ts` 的 `SUPPORTED_LOCALES` / `LOCALE_METADATA` 增加 locale，补齐 `src/i18n/github/<locale>.ts`、`src/i18n/panel/<locale>.ts` 与 `web/src/i18n/catalogs/<locale>.ts` 的全部 key（与英文 key、占位符、英文复数类别一致并通过 catalog parity 测试），再把新 catalog 接入各自的 `format.ts` / `index.tsx` 注册表；只启用 100% 覆盖的语言。
