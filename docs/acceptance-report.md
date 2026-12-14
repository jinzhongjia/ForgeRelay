# ForgeRelay 验收说明（2026-12-15）

## 1. 交付了什么

按 `paseo-hub-cloudflare-plan.md`（v2 方案）实现的 Paseo Hub Cloudflare 版本，可以直接部署：

- 一个 Worker 加一个 HubDO（SQLite 存全部状态，Alarm 驱动定时任务，托管 daemon 的可休眠 WebSocket）。
- GitHub webhook 验签、入库去重、触发器匹配（逻辑从上游移植），以及按设计 §3 的设备指派：显式参数 → 标签 → 唯一候选 → Workers AI → 默认设备。
- daemon 配对、WebSocket 会话（兼容上游 session-v1 和 legacy 两种协议）、`create_agent` 派发、订阅、prompt 投递、执行生命周期（启动、空闲、硬截止）、MCP 完成回调（`reply`、`finish_execution`）、GitHub token 租约与撤销。
- 管理面板（`/panel`，Cloudflare Access 加 Worker 内二次校验）：首页、设备与配对、GitHub 仓库同步与开关、配置编辑（YAML、校验、版本历史、对比、回滚、导入导出）、模拟器、活动、未匹配收件箱、系统与审计。
- README：从创建 GitHub App 到部署、配置 Access、配对设备的完整步骤。

代码规模：运行时代码约 15,000 行，测试约 11,000 行。

## 2. 怎么验证

```bash
pnpm install
pnpm typecheck   # 类型检查（Workers 源码 + Node 测试两套配置）
pnpm test        # 单元测试 + 验收测试
pnpm e2e         # 端到端：真实 wrangler dev + 模拟 GitHub API + 模拟 daemon
npx wrangler deploy --dry-run --outdir /tmp/fr-dist   # 打包预演
```

最近一次结果（提交 `b3e3ce1`）：

| 检查 | 结果 |
|---|---|
| `pnpm typecheck` | 通过 |
| `pnpm test` | 498 个测试全部通过 |
| `pnpm e2e` | 9/9 步通过 |
| `wrangler deploy --dry-run` | 打包成功 |

`pnpm e2e` 走完整条链路：访问 `/` 跳转到 `/panel` → 在面板保存项目配置 → 面板生成配对码 → 模拟 daemon 按上游协议配对 → 建立 WebSocket 并完成 session-v1 握手 → 发送签名正确的评论 webhook → Hub 派发 `create_agent`、订阅、投递 prompt → agent 通过 MCP 调用 `finish_execution` → Hub 加 👀 并回帖（带防循环标记）→ 同一投递重发不会再次派发。

## 3. 设计不变量与测试的对应

`test/acceptance/` 按设计 §11 逐条写了验收测试，使用真实的派发器和生命周期代码，只替换了 GitHub、AI 和 socket：

| 不变量 | 覆盖内容 |
|---|---|
| I1 webhook 真实性 | 篡改正文或签名 → 401，不产生回执和任务 |
| I2 回执至多一次 | 同一投递 20 次 → 1 条回执 |
| I3 不丢事件 | 处理中出错后自动重试；GitHub 投递失败时由对账任务要求重投 |
| I4 任务至多一次 | 同一回执处理 5 次 → 1 个任务 |
| I5 路由稳定 | AI 指派后重放，不再调用 AI，设备不变 |
| I6 agent 至多创建一次 | 响应丢失后重发使用同一幂等键；重连后仍是同一个执行 |
| I7 有界终止 | 设备离线只回帖一次"已排队"；超过启动时限 → `timed_out` 并回帖 |
| I8 跨休眠对账 | 模拟 DO 被驱逐后，响应仍能正确推进；旧代际消息被丢弃 |
| I9 白名单默认拒绝 | 空白名单保存被拒；绕过校验直接写库，运行期依然拒绝 |
| I10 最小 token | token 只授权触发仓库和该步骤声明的权限；执行结束后撤销或到期删除 |
| I11 AI 不越权 | 提示注入让 AI 返回候选外设备 → 回退默认设备，权限不变 |
| 设备指派、防循环、并发、配置编辑 | `device=`、标签、唯一候选、AI 失败回退；bot 回帖不触发；同一 SHA 只 review 一次；`max_concurrent` 排队；配置改动不影响已受理任务 |

## 4. 过程中修掉的问题

代码由 agent 分任务编写（T0–T7），之后做了一次人工审查和两轮独立审查，并逐轮修复：

- **T8（我审查发现）：** Access 若保护整个域名，会拦截 webhook、daemon 和 MCP 回调（面板已挪到 `/panel`）；GitHub 仓库从未同步；WebSocket 可能发到已被顶替的旧连接；派发的 agent 被设成后台模式、在 Paseo 界面看不到；prompt 里没告诉 agent 用 `finish_execution`。
- **T9 审查（22 条）→ T10a / T10b 修复：** 与真实 daemon 协议的兼容（会话协议协商、订阅、401 或 403、4001）、空闲判定与上游一致、多步骤任务卡死、派发原子性、跨设备事件注入、凭证可被当作 token 使用、密钥为空时不拒绝工作、配对权限由面板决定、请求体大小和限流、Access AUD 校验、GitHub 请求超时、数据保留等。
- **T11 审查（12 条）→ T12a / T12b 修复：** 改派到其他设备时取消尚未开始的旧任务；订阅失败不再卡住同设备的其他执行；每个新 agent 都会加入时间线订阅；签发 token 后和发送创建请求前都重新检查任务状态；数据库迁移失败时拒绝服务并自动重试；PR 行内评论和 review 能匹配触发器，行内评论的 👀 走正确接口；配置模板校验补全；配置冲突页的 HTML 注入；README 补上安装事件和权限说明。

## 5. 还没验证、需要你确认的

1. **和真实 `paseo` daemon 的联调。** 所有测试用的都是按上游协议写的模拟 daemon。我没有在这台机器上连真实 daemon，因为当前跑这些 agent 的 daemon 就是它，接到本地 Hub 上可能打断工作。建议部署后用一台设备执行 `paseo hub connect https://<你的域名> --enroll <配对码>` 先验证一次。
2. **真实 GitHub 和 Workers AI。** GitHub API 和 AI 都用的是模拟实现。默认模型 `@cf/meta/llama-3.1-8b-instruct` 在官方 JSON Mode 支持列表里，但没有真实调用过。
3. **部署所需的外部配置。** GitHub App、Cloudflare Access 应用、WAF 限流规则、5 个 secret 都需要按 README 手动配置。

## 6. 与设计文档的差异

- 面板首页在 `/panel`，`/` 只做跳转，这样 Access 只需要保护 `/panel` 路径。
- 配置只有 YAML 视图，没有做表单视图（设计 §8.1 的"两种视图"只完成了一种）。
- 改派只在新任务换到**另一台设备**时才取消尚未开始执行的旧任务。连续多条指向同一设备的评论被视为独立任务，按 `max_concurrent` 排队。
- `review_dedup` 只能用在 `pull_request_created`、`pull_request_ready_for_review`、`pull_request_synchronized` 三种事件上，因为只有它们的 payload 里带 head SHA。
- agent 变为空闲不算完成，必须调用 `finish_execution`；空闲超过 `idle_timeout` 仍未报告则判为失败（与上游一致）。
- 配置里不支持上游的 `values`、`if`、`output`、`tools`、`include` 以及 fly 和 docker 环境，编译时会明确报错。
