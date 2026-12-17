# ForgeRelay 安全性证明报告

日期：2026-12-15。既有基线提交：`fd5f9f6`（L4/L5）、`d8fe8f7`（L3）、`8cc9470`（L1/L2）。本文档合并 issue #7 Inbound Webhook 触发器（`webhook.received`）与 issue #21 终态通知的 L2/L3/L4/L5 增补证据。

本报告汇总 `docs/security/formal-plan.md` 规定的五层验证结果。性质的完整定义见 `docs/security/threat-model.md`（S1–S29 与 S-WH-1–S-WH-4 安全性质，L1–L13 安全/活性性质，T1–T7 信任前提，C1–C9 攻击者能力）。**所有结论都由工具机器检查或对真实代码穷举得出，没有仅凭人工推导的结论。**

## 1. 结论

- 五层验证全部通过，**没有发现针对真实设计或真实代码的反例**。
- 每一层都做了非空洞性检查：把保护措施故意改坏后，对应的性质必须被工具判定为不成立。这一步确保"通过"不是因为模型或测试本身什么都没检查。
- 结论只在第 5 节列出的信任前提成立、并且在第 4 节列出的检查范围之内有效。第 6 节列出没有覆盖到的部分。

## 2. 如何复现

```bash
pnpm test                      # 包含 L4、L5（test/formal/**），约 30 秒
pnpm test:formal               # 只跑 L4、L5
scripts/formal/proverif.sh     # L3，需要 opam switch "proverif"（ProVerif 2.05）
scripts/formal/tlc.sh          # L2，需要 tools/tla/tla2tools.jar（v1.8.0，运行前校验 SHA-256）
```

## 3. 各层结果

| 层 | 工具 / 版本 | 对象 | 规模 | 结果 | 非空洞性检查 |
|---|---|---|---|---|---|
| L1 威胁模型 | 文档 | 资产、10 条信任边界、C1–C9、T1–T7、S1–S29 + S-WH-1–S-WH-4、L1–L13 | — | 完成 | — |
| L2 状态机 | TLA+ tools v1.8.0（TLC），jar SHA-256 `23fd7a…091d`（官方发布值） | `Auth.tla`、`Dispatch.tla`、`InboundWebhook.tla`、`AlarmDedupe.tla` | Auth：生成 7,924,035 个状态 / 1,260,665 个不同状态；Dispatch：19,684,745 / 3,048,204；InboundWebhook：32,779 / 7,020；AlarmDedupe：180,407 / 38,026 | 全部不变量和时序性质成立 | 23 个改坏版本，每个都被 TLC 找到反例：TOTP 重放、恢复码重用、二次设置、吊销/过期会话仍可用、API key 执行修改、旧代际消息、随机幂等键、白名单关闭、路由被覆盖、回执去重关闭、监听前发送 prompt、向已吊销设备派发、他人完成 token；Inbound Webhook 的鉴权跳过、禁用端点仍接受、轮换后旧 secret 仍接受、超出限流、幂等键重复建 run、幂等键复用不同 body；Alarm 去重模型的失效、宽松跳过、失败态遗忘和无条件重写 |
| L3 协议 | ProVerif 2.05（opam，OCaml 5.2.0） | GitHub webhook、inbound webhook 触发器、daemon 认证、完成 token、登录（密码→MFA→会话）、API key | 12 个模型，34 条查询，不限会话数（登录重放场景为有界顺序模型） | 所有针对真实设计的查询为 true | 每个模型都有改坏或泄露版本，被针对的查询必须为 false，由脚本断言；其中包括已修复的历史漏洞"把校验值直接当凭证"，以及 inbound webhook 的"把存储校验值当 Bearer secret 接受"；ProVerif 均给出了攻击路径 |
| L4 真实代码穷举 | vitest | 面板 API 路由、数据库 schema、全部端点和派发流程 | 鉴权判定表 18,900 格（从路由代码中解析出 63 条路由 × 12 种身份 × 25 种方法与 CSRF 组合）；35 张表逐列分类；金丝雀值覆盖全部秘密字段，含 webhook secret 的创建/轮换一次性显示、日志、审计、GitHub 请求、daemon 消息与调试导出 | 全部一致，无泄露 | 人工注入 4 个漏洞（关闭 CSRF、导出 `credential_verifier`、API key 越权、去掉 TOTP 防重放），每个都导致测试失败 |
| L5 模型对应测试 | fast-check 4.11.0 | 在真实实现上随机执行操作序列或性质输入，检查与 L2 相同的不变量；issue #21 增加终态通知重试/去重/替换不变量 | 认证：种子 20261215，1,000 组，每组最多 28 步；派发：种子 20261216，1,000 组，每组最多 16 步，包含 DO 驱逐、重连、旧代际消息、乱序响应；alarm 去重：种子 20261216，每条性质 1,000 次运行；inbound webhook：种子 20261217，1,000 组，每组最多 16 步，含创建/轮换/启用禁用/删除/错误与旧 secret/幂等键重放与冲突；终态通知：种子 20261221，1,000 组，每组最多 24 步，包含网络/5xx/限流/永久错误、响应丢失、外部伪造标记、时间推进和重启等价形态 | 全部通过 | 同上，人工注入的 TOTP 重放漏洞被检出；终态通知检查器的“先标记后 API”旧形状和重复 bot 终评负例均被检出 |

## 4. 性质与证据

| 性质 | 内容（简述） | 证据 |
|---|---|---|
| S1 | webhook 失败即拒绝；签名不可伪造 | L3 `webhook.pv`；L4（篡改测试） |
| S2、S3 | 回执至多一次；每个（回执，触发器）至多一个运行 | L2 `ReceiptAtMostOnce`、`RunAtMostOnce`；L5 |
| S4、S25 | 发送者白名单默认拒绝；bot 回帖和标记事件不触发 | L2 `AllowlistDefaultDeny`；L4；L5 |
| S5 | 路由决策只写一次、只在候选内；AI 不能提权 | L2 `RoutingImmutable`、`RoutingDecisionInCandidates`；L5（提示注入用例） |
| S6、S9、S10 | 每次执行至多创建一个 agent；先持久化再发送；监听之后才发 prompt | L2 `AgentAtMostOncePerExecution`、`RpcPersistedBeforeAgent`、`PromptOnlyAfterWatch`；L5（驱逐和重连） |
| S7、S8 | 旧代际消息不改变状态；已吊销或无权限设备收不到派发 | L2 `StaleGenerationNeverApplies`、`RevokedDaemonNeverReceivesCreate`；L3 `daemon.pv`；L5 |
| S11 | 终态不可被迟到或重复的消息改变（含面板手动停止 `stopped_by_user`） | L2 `TerminalExecutionStable`、`TerminalRunStable`；L5；issue #25 单元/验收测试 |
| S12 | 执行 A 的完成 token 不能结束执行 B | L3 `completion.pv`；L2 `CompletionTokenBinding`；L4、L5 |
| S13 | GitHub token 最小作用域、先落租约、最终撤销 | L2 `LeaseBeforeAgent`、`LeaseBounded`、`LeaseEventuallyDeleted`；L4；L5 |
| S14 | 首次设置只能一次，应急重置是唯一的重开方式 | L2 `SetupAtMostOnce`；L4（端点表）；L5 |
| S15 | 同一挑战内同时通过密码和第二因素才发会话；不可固定会话 | L2 `NoSessionWithoutPasswordAndMfa`、`DistinctChallengePerActiveSession`；L3 `login.pv`（假设密码已泄露）；L4 |
| S16、S17 | TOTP 计数器、恢复码都至多被接受一次 | L2 `TotpCounterAcceptedAtMostOnce`、`RecoveryCodeAcceptedAtMostOnce`；L3（重放查询）；L5 |
| S18 | 限流、锁定有上限、错误提示统一 | L2 `LockoutBounded`、`MfaAttemptsBounded`；L5；e2e（第 6 次尝试返回 429） |
| S19 | 吊销或过期的会话不再有效；改密码注销其他会话 | L2 `RevokedExpiredSessionNeverAuthorizes`；L4（过期和吊销身份都在判定表中）；L5 |
| S20 | API key 只能读调试接口 | L3 `apikey.pv`；L2 `ApiKeyNeverMutates`；L4（判定表） |
| S21、S24 | 数据库泄露时拿不到凭证；审计和日志不含密钥 | L4（金丝雀、逐列分类）；L3（保密性查询） |
| S22 | CSRF：修改必须 JSON + 头 + 同源 | L4（6 种 CSRF 情形 × 所有修改路由） |
| S23 | 调试导出只导出白名单列，新列默认不导出 | L4（schema 枚举，新列未分类即失败） |
| S26 | daemon 配对和凭证认证 | L3 `daemon.pv`（含攻击者同时掌握传输记录和数据库校验值的情形） |
| S27 | 已受理的运行固定使用受理时的配置版本 | L4；L5 |
| S28 | 所有公开入口都有大小或速率上限 | L4；L5（重试上限） |
| S29 | daemon 的 provider 快照和 agent 校验回复视为不可信输入：只接受同一 requestId、daemon、连接代次和响应类型的回复；输出只含白名单字段且有数量和长度上限；daemon 只能把错误指到该步骤 agent 的字段上；只有明确的 `valid: false` 才会阻止保存，离线、超时和出错只产生警告；daemon 回传的报错、描述和校验消息在显示前对常见凭证格式脱敏（issue #1） | L4 `provider-catalog.test.ts`（fast-check 性质 P1–P5）；L4 鉴权判定表和金丝雀扫描覆盖新路由 |
| L1–L4、L6–L8、L11 | 运行、执行最终结束；租约最终删除；回执最终处理；认证凭据最终过期；锁定最终解除 | L2 时序性质（弱公平性只加在时间和 Alarm 动作上） |
| L5、L9、L10、L12 | 不丢事件；并发上限与先进先出；工作固定输入；关键路径可达 | L5；e2e；L2 可达状态数大于 0 |
| L13 | 终态通知持久、原子、有界重试、可去重并收敛：终态事务与通知行同生同灭；每种终态通知至多 8 次；遵守 `Retry-After`；最终评论用 App bot 的 per-notification marker 去重；👍/👎 只有远程添加并删除 👀 后才落本地状态 | L5 `terminal-notifications-model.test.ts`（真实 lifecycle/notification/scheduler，1000 组随机故障序列 + 两个负例）；`src/hub/notifications.test.ts` 对精确常数、启动/运行超时、响应丢失、租约 compare-and-swap/过期提交屏障、扫描失败隔离、租约恢复和迁移行为的聚焦测试；L4 数据暴露分类 |


### 4.1 终态通知的数学论证（issue #21）

以下是对实现状态机的数学化论证；它不是替代工具证据的人工证明。有限域故障交织由上一行 L5 在真实代码上机器检查，精确常数、迁移和重点路径由对应单元/集成测试检查。

**模型与前提。** 令单个 run 的一种终态通知为 \(N\)，其状态为 `pending | delivered | abandoned`，已认领次数为 \(a\)，下次可尝试时刻为 \(t\)，租约到期时刻为 \(\ell\)。依赖 T2/T3：Durable Object 单线程执行、同步 SQL 事务和 compare-and-swap 更新原子；Alarm 对有限到期时刻最终会触发（Cron 兜底）；GitHub 的作者归属、评论读后写一致性、reaction 同 App/目标/内容幂等语义正确。另设客户端超时界：token mint + 一次 mutation 至多两次底层 fetch，而每个 fetch 有 10 秒 abort timeout，因此租约刷新后的 mutation 远小于 30 秒租约（若该界被平台/运行时违反，则重叠排除不在本模型内）。一次远程调用只有“成功、可重试失败、永久失败”三类可观察结果，但响应丢失可能发生在远程 mutation 已提交之后。结论只适用于策略要求发送且存在通知目标的终态 run；按规格，`cancelled` 取代运行和无目标 run 不产生这些通知。

**1. 不丢性（原子入队）。** 终态 status 迁移与 `pending_notifications` 插入在同一个 SQL 事务中。若事务提交，则两者同时可见；若任一部分失败，事务回滚，终态也不可见，之后重新进入终态时会再次执行同一事务。因此在已提交终态的集合上不存在“run 已终态但通知意图不存在”的交错。`(run_id,type)` 唯一约束且插入使用冲突忽略，所以重复终态回调不会制造第二类通知任务。

**2. 有界性、租约互斥与重试下界。** 认领是条件更新：只有 `pending`、`now ≥ t` 且租约为空/过期时才把 `a` 增加 1；该 SQL 更新原子，因此同一行不会有两个赢家同时增加 `a`。只读扫描可以跨过租约甚至彼此重叠，但每个会改变 GitHub 状态的调用前都必须执行一次 compare-and-swap 租约刷新（旧 lease 值相等才换成新 lease）；失败者绝对不进入 mutation。成功提交还要求当前 lease 值仍相等且未过期，过期完成的 mutation 只能回到重试/查重路径，不能被记为 delivered。由于 mutation 在刷新后的 30 秒内受客户端超时界约束，两个 hub 认领者不会出现重叠的写调用。定义
\[
E_a=\min(900000,\;15000\cdot 2^{a-1})\quad(毫秒),
\]
\[
B(a,u)=\min(E_a,\;\lfloor E_a/2+uE_a/2\rfloor),\qquad 0\le u\le 1,
\]
则 \(E_a/2\le B(a,u)\le E_a\le 900000\)。若错误带有上游建议，实现取
\[
R(e)=\max(0,\texttt{retryAfterAt}-now,\texttt{retryAtMs}-now,\texttt{rateLimitResetAt}-now,\texttt{retryAfterMs}),
\qquad d=\max(R(e),B(a,u)).
\]
所以第 \(a\) 次失败后的等待时间既满足指数半抖动上/下界，也绝不早于 `Retry-After` 或 rate-limit reset。归纳地，第 1 次认领前 \(a=0\)，每次远程交付前最多把 \(a\) 增加 1；若 \(a=8\) 的失败被正常结算则立即 `abandoned`，若结算前崩溃，租约恢复路径在再次交付前先因 \(a\ge8\) 放弃。因此每种通知最多开始 8 次远程交付，没有第 9 次；权限/不存在等永久错误在第一次出现时直接结束。

**3. 无死等待与条件活性。** `pending` 行若未认领有有限的 \(t\)，若已认领有有限的 \(\ell\)；`nextAlarmAt` 取二者的最小值。由 Alarm 公平性，到期后会有处理轮。该轮只有四种结果：成功结算为 `delivered`；永久错误结算为 `abandoned`；可重试错误写入新的有限 \(t\)（或第 8 次放弃）；进程/记账崩溃则不清除意图，待有限 \(\ell\) 后重新认领。故状态不能无限停留在 `pending`。进一步，如果在第 8 次失败前出现一次非永久且可观察成功的交付/查重结果，则行进入 `delivered`；否则在第 8 次失败或首次永久错误时进入带原因的 `abandoned`。这正是“暂时故障最终补发、永久故障不无限重试”的活性表述。

**4. 最终评论至多一条。** 每行有唯一 id \(i\)，持久 payload 同时包含隐藏标记 `<!-- forge:notification:i -->` 和原有 `<!-- forge:reply -->`。创建评论前的 compare-and-swap 租约屏障排除了两个 hub 认领者同时通过“扫描为空→创建”的写交错；只读扫描即使重叠，也只有其中一个能在创建前刷新 lease，另一个在 mutation 前停止。首次创建若在远程成功但响应丢失，重试不是立即重发：第 2 次及以后先扫描 issue 评论，并且只接受 `authorLogin` 等于本 App bot 且 `authorType=Bot` 的标记。由于 hub 是唯一会用该 id 写标记的 App 作者，远程已成功的评论会被命中，处理在创建前返回 `delivered`，故响应丢失交错下不会产生第二条本 App 标记评论。攻击者复制同一标记时作者不匹配，不能造成误判；不同通知 id 不同，也不会互相吞掉。定理的外部一致性前提是 GitHub 对已创建评论的后续列表可见（T3）以及上述客户端超时界。

**5. 👍/👎 替换 safety。** 远程顺序固定为先添加终态 reaction、再删除已记录 👀；只有两次 API 都返回成功后，才把 run 的 `reaction_id/reaction_content` 与通知 `delivered` 放在同一 SQL 事务中提交。因此不存在“本地已标记终态 reaction，但远程既没有终态 reaction 也仍保留 👀”的新写路径。添加若响应丢失，重试利用 GitHub 同用户/目标/内容幂等，不会叠加第二个终态 reaction；删除若响应丢失，重试中的 404/成功都表示目标状态已经达到。与本地提交相比，崩溃最多回到待重试状态，不会把未完成的远程状态记为完成。对迁移前可能存在的 claim-first 行，若本地内容与终态相同但 reaction id 与幂等添加返回不一致，实现仍执行远程 add/delete 修复，而不是信任旧标记。

**边界。** 这些定理不承诺在永久权限错误、目标被删除、GitHub 长期不可用超过 8 次、GitHub 不遵守上述作者/一致性/幂等语义、或运行时突破底层 fetch abort 超时界时仍然送达/互斥；前两类按设计记录原因并放弃，后几类属于明确的信任前提。数学上不能提供跨网络的严格 exactly-once 副作用；这里证明的是在该语义模型内“至多一条本 App 标记终评 + 终态 reaction 替换 + 有界最终收敛”。

### 4.2 Issue #7 Inbound Webhook 触发器（`webhook.received`）增补证据

| 性质 | 内容（简述） | 证据 |
|---|---|---|
| 端点鉴权（S-WH-1） | 只有持有当前 endpoint 正确 Bearer secret 的请求能启动 run；未知 endpoint / 缺失或错误 secret 统一 401；禁用/删除端点不接受 | L2 `UnauthorizedNeverAccepted`、`InactiveEndpointNeverAccepts`；L3 `inbound-webhook.pv`；L4 金丝雀/鉴权矩阵；L5 |
| secret 保密与轮换（S-WH-1、S-WH-2） | 明文 secret 只在创建/轮换响应出现一次，数据库仅存 `HMAC(pepper, secret)`，不进入日志、审计、调试导出或面板列表；轮换后旧 secret 立即失效 | L2 `RotatedSecretNeverAccepted`；L3 `inbound-webhook.pv` 的 secret/pepper 保密查询及 `inbound-webhook-broken.pv`（校验值当密钥接受）反例；L4 数据暴露/金丝雀；L5 |
| 幂等（S-WH-3） | 同一 `(endpoint, Idempotency-Key)` 至多对应一个 run：同 body 重放返回同一 run（200，不新增回执）；不同 body 复用返回 409，不新增写入 | L2 `LedgerAtMostOneRunPerKey`、`KeyReuseRejected`、`AcceptIsAtomic`；L4；L5 |
| 限流、原子接受与权限边界（S-WH-3、S-WH-4） | 按 endpoint 固定窗口限流（60/min，超限 429 不落库）；回执、`pending_work`、幂等账本与预分配 runId 在同一事务写入；202 后的 run 走现有路由/调度流程且不依赖 GitHub installation/token | L2 `RateBounded`、`AcceptIsAtomic`；L4；L5；`src/webhooks/inbound.test.ts` 真实调度验收 |

## 5. 信任前提

证明在以下前提成立时有效（详见 threat-model §5）：

- **T1** WebCrypto 原语正确；所有密钥比较都用常量时间比较函数。
- **T2** Cloudflare 平台语义：DO 单线程执行、同步 SQLite 事务/compare-and-swap 原子、Alarm 持久，并由 10 分钟一次的 Cron 兜底；`cf-connecting-ip` 来自 Cloudflare 边缘、可信。
- **T3** GitHub 正确签名 webhook、遵守 token 作用域和撤销；对终态通知恢复，还正确报告评论作者 login/type、使已创建评论对后续列表可见，并遵守同用户/目标/内容 reaction 幂等语义。
- **T4** daemon 是未经篡改的 Paseo daemon，会按 `idempotencyKey` 和 `messageId` 去重。恶意 daemon 只能影响它自己那台设备上的执行。
- **T5** 你的浏览器和 macOS 钥匙串能保护 Cookie 和调试 key。
- **T6** Workers AI 的输出视为不可信，只用于在候选设备中挑选。
- **T7** `ctx.now()` 的时间足够单调。

## 6. 没有覆盖到的部分（需要知道的局限）

1. **L2 的检查范围是有界的**：只有一个回执、一个运行、一个执行、一台 daemon、一个步骤；阈值等比缩小（锁定阈值 3 对应 10，MFA 尝试 2 对应 5；webhook 限流 2 对应 60/min，最多 3 次接受，secret 版本 2 个、幂等键 2 个、body 2 种，一次只挂起一个请求，并发由 DO 串行化前提 T2 归约）；时间最多 5 个刻度；同一时刻最多 2 个故障。多步骤、多设备调度和 `max_concurrent > 1` 由 L5 的随机测试覆盖，这部分是测试，不是穷举证明。
2. **ProVerif 的局限**：无法证明 webhook 的"单射"性质（同一投递至多被接受一次），原因是它的并行语义里"先查后插"不是原子操作。这条性质由 L2（`ReceiptAtMostOnce`，以 DO 串行为前提）和 L5 覆盖。Inbound webhook 的限流、禁用/删除、幂等账本与常量时间比较不在 DY 密码学模型内，分别由 L2/L4/L5 与代码审查（T1）覆盖。
3. **模型与代码之间是"高置信度对应"，不是"证明等价"**：L5 在真实代码上检查同一组不变量，L4 对真实代码做有限域穷举；两者都不是形式化的精化证明。
4. **超出模型的部分**：
   - 侧信道：常量时间比较依赖代码审查和 T1；
   - 超出限流范围的资源耗尽型 DoS；
   - Cloudflare 或 GitHub 账号本身被攻破；
   - 你的设备被攻破；
   - 依赖包的供应链风险：只有版本锁定和 `pnpm audit`，没有形式化保证；
   - 浏览器端 SPA 的逻辑：服务端的保证不依赖它，但它本身没有被形式化验证。
5. **允许范围内的提示注入**：agent 被注入后，仍然可以在被授予的 GitHub 权限和设备权限范围内行事。系统能证明的是它拿不到更多权限（S5、S13、S20）。
6. **非终态外部副作用仍是 best-effort**：路由/排队/进度评论和初始 👀 不属于 issue #21 的持久重试范围。终态评论/终态 reaction 的原先“响应丢失导致重复或永久丢失”窗口已由 L13 关闭；剩余依赖是 GitHub 对 App bot 作者归属、评论读后写一致性和同用户/目标/内容 reaction 幂等语义（T3），以及永久权限/目标错误应当放弃而不是无限重试。
7. **密码哈希强度**：Workers 运行时把 PBKDF2 迭代次数上限设为 10 万次，低于 OWASP 建议的 60 万次。这一点由服务端 pepper（数据库单独泄露时无法离线破解）和强制 TOTP 补偿。

## 7. 变更时的要求

- 修改认证、派发、路由表或数据库 schema 时，必须重新跑全部五层。
- L4 会在新增路由或新增列未分类时直接失败，强制先完成分类。
- 修改 TLA+ 或 ProVerif 模型时，非空洞性检查（改坏版本必须失败）必须保持通过。
