# ForgeRelay 验收说明（2026-12-15）

## 1. 交付了什么

按 `paseo-hub-cloudflare-plan.md`（v2 方案）实现的 Paseo Hub Cloudflare 版本，可以直接部署：

- 一个 Worker 加一个 HubDO（SQLite 存全部状态，Alarm 驱动定时任务，托管 daemon 的可休眠 WebSocket）。
- GitHub webhook 验签、入库去重、触发器匹配（逻辑从上游移植），以及按设计 §3 的设备指派：显式参数 → 标签 → 唯一候选 → Workers AI → 默认设备。
- 与真实 `paseo` CLI 兼容的配对流程（`paseo hub connect <域名> --api-key <配对码> --permission hub.execute`）、WebSocket 会话（session-v1 与 legacy）、订阅、`create_agent` 派发、prompt 投递、执行生命周期（启动、空闲、硬截止）、MCP 完成回调（`reply`、`finish_execution`）、GitHub token 租约与撤销。
- 管理面板（`/panel`，Cloudflare Access 加 Worker 内二次校验）：首页、设备（配对、改名、权限、并发、吊销）、GitHub（同步、仓库开关）、配置（YAML 编辑、校验、版本历史、对比、回滚、导入导出）、模拟器、活动、未匹配收件箱、系统（安全检查、审计）。
- README：从准备工作、创建 GitHub App、配置 Access、设置 secret、部署，到配对设备、写第一份配置和部署后检查的完整步骤。

代码规模：运行时代码约 15,000 行，测试约 11,000 行。

## 2. 怎么验证

```bash
pnpm install
pnpm typecheck   # 类型检查（Workers 源码 + Node 测试两套配置）
pnpm test        # 单元测试 + 验收测试
pnpm e2e         # 端到端：真实 wrangler dev + 模拟 GitHub API + 模拟 daemon
pnpm e2e:real    # 端到端：真实 wrangler dev + 模拟 GitHub API + 真实 paseo daemon（需先启动隔离 daemon，见下）
pnpm exec wrangler deploy --dry-run --outdir /tmp/fr-dist   # 打包预演
```

最近一次结果（提交 `4a5cdd8`）：

| 检查 | 结果 |
|---|---|
| `pnpm typecheck` | 通过 |
| `pnpm test` | 514 个测试全部通过 |
| `pnpm e2e` | 9/9 步通过 |
| `pnpm e2e:real` | 10/10 步通过（真实 paseo 0.21.3） |
| `wrangler deploy --dry-run` | 打包成功 |

### 真实 daemon 联调（`pnpm e2e:real`）

用一个与日常使用完全隔离的 paseo daemon（独立目录 `/tmp/forge-real/home`、独立端口 6799），走完真实链路：

1. 面板生成配对码，真实 CLI 执行 `paseo hub connect --api-key ... --permission hub.execute` 完成配对。
2. daemon 建立 WebSocket，完成 session-v1 握手，面板显示在线。
3. 用配对得到的设备名保存配置，发送签名正确的评论 webhook。
4. Hub 派发任务，真实 daemon 创建 opencode agent（免费模型 muse-ember），agent 在仓库里写出 `HELLO.txt`，再通过 MCP 调用 `finish_execution`。
5. Hub 加 👀、标记任务成功、回帖。整个任务约 10 秒完成。
6. 最后 `paseo hub disconnect` 断开配对。

联调过程中 `src/` 没有需要修改的地方，说明协议实现与真实 daemon 兼容。

如需自己重跑，先启动隔离 daemon（**每条命令都带 `--home`，不会影响日常使用的 daemon**）：

```bash
H=/tmp/forge-real/home
mkdir -p $H
paseo daemon config set --home $H daemon.listen 127.0.0.1:6799
paseo daemon config set --home $H daemon.relay.enabled false
paseo daemon start --home $H
pnpm e2e:real
paseo daemon stop --home $H    # 跑完停掉
```

### 故障注入端到端测试（`pnpm e2e:faults`，issue #36）

怎么跑：

```bash
pnpm e2e:faults                 # 依次跑 6 个场景
pnpm e2e:faults -- --only 3     # 只跑某个场景（1..6）
pnpm e2e:faults -- --keep       # 保留 /tmp/forge-faults-XXXXXX 便于排查
```

每次运行都会新建独立的 `/tmp/forge-faults-XXXXXX`（隔离 home/userhome/仓库/Worker 状态/agent 日志）、独立随机端口、自己的真实 Paseo daemon、假 ACP agent、假 GitHub，以及一个可注入故障的 HTTP/WebSocket 代理（`PUBLIC_URL` 和配对地址都是代理地址）。脚本只通过 `test/e2e/isolated-daemon.mjs` 调用 `paseo`（强制 `--home` 或 `--host`，环境变量从零构造，拒绝真实 `~/.paseo` 和 6767 端口），启动后先断言 daemon。结束时（正常、失败、SIGINT/SIGTERM）都会断开并停止 daemon、停掉 wrangler 进程组与代理、恢复 `.dev.vars`、删除临时目录，并断言自己启动的 pid 已退出、端口已释放、主 daemon pid 与 `~/.paseo/config.json` 哈希未变。

它证明的是（对真实 daemon + 真实 Worker `wrangler dev --local`）：

1. 创建 agent 的响应丢失（连接保持）：约 30 秒 RPC 超时后 Hub 用同一个 `idempotencyKey` 重发，daemon 里只有 1 个 agent，run 成功且只回 1 条完成评论。
2. 创建响应丢失并同时断开、短暂拒绝重连：重连后仍复用同一个 agent，只有 1 个 agent。
3. 提示词已送达但响应丢失：Hub 用同一个 `messageId` 重发，假 agent 日志里该 execution 只收到 1 次 prompt，只回 1 条完成评论。
4. 执行中重启 Worker（同 `--persist-to`、端口、变量）：daemon 重连，agent 通过 gate 后完成，1 个 agent、1 次 prompt、1 条评论。
5. 执行中短暂断开连接：同样的最终断言。
6. 反向对照：代理把重发的 `idempotencyKey` 改成不同值后，daemon 真的出现 2 个 agent（即“只有 1 个 agent”的断言具备失败能力），随后删掉多余 agent 清理干净。

agent 数量只从 daemon 自己的 `paseo ls --host ... -a --json` 统计；代理时间线只记录时间、方向、代际、消息类型、requestId 和 id（不含 prompt、header、token、env），且只在失败时打印。

局限：假 ACP agent 不调用模型，只访问 Hub 的 MCP 地址；`TESTED_PASEO_VERSION` 是 `0.21.5`，其他版本只告警不保证；只在 macOS 验证；测试会改写仓库根目录 `.dev.vars`，不要并发运行多份。场景 3 曾发现一个真实缺陷：execution 变成 `running` 后，未得到确认的提示词不会重发；现在只要没有收到确认就会用同一个 `messageId` 重发，由 daemon 去重。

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
| 设备指派、防循环、并发、配置编辑 | `device=`、标签、唯一候选、AI 失败回退；改派取消未开始的旧任务；bot 回帖不触发；同一 SHA 只 review 一次；`max_concurrent` 排队；配置改动不影响已受理任务 |

## 4. 过程中修掉的问题

代码由 agent 分任务编写（T0–T7），之后做了一次人工审查、三轮独立审查和一次真实 daemon 联调，逐轮修复：

- **T8（人工审查）：** Access 若保护整个域名会拦截 webhook、daemon 和 MCP 回调（面板挪到 `/panel`）；GitHub 仓库从未同步；WebSocket 可能发到已被顶替的旧连接；派发的 agent 在 Paseo 界面不可见；prompt 没告诉 agent 用 `finish_execution`。
- **T9 审查（22 条）→ T10a/T10b：** 会话协议协商、订阅、401/403、4001 等与真实 daemon 的兼容；空闲判定与上游一致；多步骤任务卡死；派发原子性；跨设备事件注入；凭证可被当作 token 使用；密钥为空时不拒绝工作；配对权限由面板决定；请求体大小与限流；Access AUD；GitHub 请求超时；数据保留。
- **T11 审查（12 条）→ T12a/T12b：** 改派取消旧任务；订阅失败卡住其他执行；时间线订阅；签发 token 后和发送前重新检查任务状态；迁移失败时拒绝服务并重试；PR 行内评论和 review 的匹配与 👀；模板校验；配置冲突页 HTML 注入；README 补充。
- **T13 部署审查（12 条）→ T14：** 最关键的一条：真实 CLI 没有 `--enroll`，原先的配对方式在真机上完全走不通，已改为 `--api-key` 流程并补上 `/api/v1/daemons/enrollment-tokens`。另外还修了 `PUBLIC_URL` 与实际域名不一致、私钥多行粘贴被截断、同步失败显示成功、agent 未设 `mode` 时会卡在权限确认、设备名对不上、缺 secret 也能部署等问题。
- **T15：** 用真实 daemon 联调，10/10 通过，无需改动 `src/`。

## 5. 还没验证、需要你确认的

1. **真实 GitHub。** GitHub API 在测试里是模拟的：webhook 签名、回帖、reaction、token 签发与撤销、投递对账都只对着模拟接口验证过。部署后第一次真实评论时请留意面板的"活动"和"系统"页。
2. **真实 Workers AI。** 自动路由只用模拟分类器测过。默认模型 `@cf/meta/llama-3.1-8b-instruct` 在官方 JSON Mode 支持列表里，模型输出不合规时会回退到默认设备，不会出错。
3. **Cloudflare Access 与线上部署。** Access JWT 校验用测试密钥验证过，但没有对接真实的 Access 应用；也没有真正 `wrangler deploy` 到 Cloudflare。
4. **Windows 设备。** 联调只在 macOS 上做过。Windows 路径的写法（单引号）已在 README 说明，并用 YAML 解析验证过。

## 6. 与设计文档的差异

- 面板首页在 `/panel`，`/` 只做跳转，这样 Access 只需要保护 `/panel` 路径。
- 配对码实际是一次性 API key，配合真实 CLI 的 `--api-key` 参数使用。
- 配置只有 YAML 视图，没有做表单视图（设计 §8.1 的"两种视图"只完成了一种）。
- 改派只在新任务换到**另一台设备**时才取消尚未开始执行的旧任务。连续多条指向同一设备的评论被视为独立任务，按 `max_concurrent` 排队。
- `review_dedup` 只能用在 `pull_request_created`、`pull_request_ready_for_review`、`pull_request_synchronized` 三种事件上，因为只有它们的 payload 里带 head SHA。
- PR 推送防抖 `debounce`（10s–15m）只能用在 `github.pull_request_synchronized`；连续推送合并为最后一次推送后启动，最长等待 15 分钟，重复推送不重置计时器，旧推送记 `stale_push`。
- agent 变为空闲不算完成，必须调用 `finish_execution`；空闲超过 `idle_timeout` 仍未报告则判为失败（与上游一致）。
- 配置里不支持上游的 `values`、`if`、`output`、`tools`、`include` 以及 fly 和 docker 环境，编译时会明确报错。
