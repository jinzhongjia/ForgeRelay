# ForgeRelay

ForgeRelay 是 [Paseo Hub](https://github.com/getpaseo/hub) 的 Cloudflare Workers 移植版：一个只服务个人自用的自动化中枢。它接收 GitHub 的 webhook（issue、评论、PR 等事件），按面板里保存的版本化配置匹配触发器、选择执行设备，然后通过 WebSocket 把任务派发到你电脑上的 Paseo daemon 运行 agent（修复问题、review PR 等），完成后把结果回帖到 GitHub。整个服务由一个无状态 Worker 和一个 Durable Object（HubDO，内含 SQLite 与 Alarm 定时器）组成，没有 VPS、没有数据库外置服务，daemon 协议与上游保持一致。

架构与设计约束见设计文档 [`paseo-hub-cloudflare-plan.md`](./paseo-hub-cloudflare-plan.md)（§2 目标架构、§6 定时任务、§10 部署运维），模块划分与接口见 [`docs/implementation-plan.md`](./docs/implementation-plan.md)。

## 架构速览

```
GitHub webhook ─▶ Worker POST /webhook（HMAC 验签在 Worker 内完成）
面板（Cloudflare Access 只保护 panel 路径）─▶ Worker `GET /` 302 → `/panel`、`/panel/*`
daemon ──wss──▶ Worker /api/daemons/socket ─▶ HubDO（唯一实例）
Cron 每 10 分钟 ─▶ hub.reconcile() 兜底重设 Alarm
```

- `src/worker.ts`：路由（`/health`、`/webhook` 验签后转发 DO，其余全部转发给 HubDO）、`scheduled()`。
- `src/hub/durable-object.ts`：`HubDO` 类，在 DO 内组装唯一的 `HubContext`（SQL、GitHub 客户端、Workers AI 分类器、Socket 传输、dispatcher），驱动 Alarm。
- 路由表：`POST /webhook`、`POST /api/daemons/enroll`、`PATCH/DELETE /api/daemons/{id}`、`GET /api/daemons/socket`（WS）、`/agent-executions/{id}/mcp`、`GET /`（302 跳转 `/panel`，不鉴权、无数据）、面板 `/panel` 与 `/panel/*`。

## 部署

前置：Cloudflare 账号（Workers Paid 可选，免费额度足够自用）、一个域名、Node 26 + pnpm。

### 1. 创建 GitHub App

在 GitHub → Settings → Developer settings → GitHub Apps → New GitHub App：

- **Permissions**（Repository）：
  - Issues: Read and write
  - Pull requests: Read and write
  - Contents: Read and write
  - Metadata: Read-only（GitHub 强制要求，不能去掉）

  App 的仓库权限必须覆盖你的配置里任何 step 的 `github.permissions` 声明过的全部权限（且级别不低于声明的级别），否则派发时铸造安装 token 会失败、任务无法执行。常用权限包括：Contents（读写代码）、Issues（读写议题/评论）、Pull requests（读写 PR 与其评论）、Metadata（只读，必选）、Checks（读写检查状态）、Statuses（读写 commit 状态）、Workflows（写工作流文件）；按你的配置实际用到的去勾，没用到的不要勾（最小权限）。
- **Webhook**：打开，填 Webhook URL = `https://hub.你的域名/webhook`，Secret 自己生成一个随机串（第 3 步写进 Cloudflare Secrets，两边必须一致）；订阅事件：Issues、Issue comment、Pull request、Pull request review、Pull request review comment、Installation、Installation repositories（后两者驱动安装/仓库变更时立即同步仓库列表，不必等每日同步）。
- 生成私钥并下载。WebCrypto 只能导入 PKCS#8，若下载的是 PKCS#1（`BEGIN RSA PRIVATE KEY`），先转换：

  ```bash
  openssl pkcs8 -topk8 -nocrypt -in private-key.pem -out private-key-pkcs8.pem
  ```

  转换后应为 `BEGIN PRIVATE KEY`。
- 按需把 App 安装到目标账号/组织并勾选仓库（或安装时选具体仓库）。
- 安装完成后，打开面板「GitHub」页点击「立即同步」，把安装与仓库列表同步进 Hub（之后也会每天自动同步一次，安装变更事件会触发即时同步）；同步后可用每仓库的启用开关决定是否接收该仓库的事件。

### 2. 修改 wrangler.jsonc 的 vars

把占位值改成你的域名：`PUBLIC_URL`（带协议、无尾斜杠）、`ACCESS_TEAM_DOMAIN`、`ACCESS_AUD`（下一步 Access 会给出）。`GITHUB_API_BASE` 留空字符串表示官方 `api.github.com`；`DEV_ALLOW_UNAUTHENTICATED` 生产环境保持 `"0"`。

### 3. 写入 Secrets

逐个执行（不要把值写进仓库）：

```bash
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put PEPPER
npx wrangler secret put COMPLETION_SECRET
npx wrangler secret put GITHUB_APP_ID
npx wrangler secret put GITHUB_APP_PRIVATE_KEY   # 粘贴 PKCS#8 PEM 全文
```

WEBHOOK_SECRET / PEPPER / COMPLETION_SECRET 各用 32 字节随机值，例如 `openssl rand -hex 32`。

### 4. 给面板域名配置 Cloudflare Access

在 Zero Trust → Access → Applications 里建一个 Self-hosted 应用：**Hostname = Hub 主机名（与 `PUBLIC_URL` 同主机），Path = `panel`**。这样只覆盖 `/panel` 与 `/panel/*`（面板首页现在就在 `/panel`，`GET /` 只是个不鉴权的 302 跳转、不返回任何数据）；策略只放行你自己的身份（建议叠加 WebAuthn）。

**以下路径必须留在 Access 之外，不要把整个主机名都保护起来**，否则机器对机器的流量会被挡住、全部失效：

- `/webhook` —— GitHub webhook，靠 HMAC-SHA256 验签鉴权；
- `/api/daemons/*` —— daemon 配对与 WebSocket，靠 daemon 凭证鉴权；
- `/agent-executions/*` —— agent 完成回调（MCP），靠按执行派生的 token 鉴权；
- `/health` —— 健康检查。

作为纵深防御，Worker 在 Access 之外还会自己校验 `Cf-Access-Jwt-Assertion` 头（团队域名 + AUD 见 vars），所以绕过 Access 的直连请求也会被拒（401）。注意：`wrangler dev` 本地没有 Access，第 4 步的生产环境才生效；本地用 `DEV_ALLOW_UNAUTHENTICATED=1`。

**限流（纵深防御，真正的控制在 WAF）**：Worker isolate 内置一个按 IP 的固定窗口限流（内存 Map，isolate 被回收就会清零、跨 isolate/机房也不共享，只是尽力而为的第一道兜底）：`POST /api/daemons/enroll` 10 次/分钟/IP、`/api/daemons/socket` 30 次/分钟/IP，超限返回 429 + `Retry-After`。在 Cloudflare Dashboard → Security → WAF → Rate limiting rules 建以下两条规则作为真正的控制（按 IP 计数、Action = Block、Duration 10 秒量级即可，上限与 Worker 内置值一致）：

| 规则 | 匹配条件 | 阈值 |
| --- | --- | --- |
| daemon 配对限流 | Method = POST 且 Path 以 `/api/daemons/enroll` 结尾 | 10 次 / 60 秒 / IP |
| daemon 连接限流 | Path 以 `/api/daemons/socket` 结尾 | 30 次 / 60 秒 / IP |

### 5. 部署

```bash
pnpm install
npx wrangler deploy
```

在 Cloudflare 面板把 Worker 绑定到自定义域名（例如 `hub.你的域名`），并确认 Cron `*/10 * * * *` 已生效（`wrangler.jsonc` 的 `triggers.crons` 已配置）。先用模拟器/干跑验证：

```bash
npx wrangler deploy --dry-run --outdir dist
```

## 配对设备

1. 打开面板「设备」页，点击「生成配对码」（10 分钟有效）。
2. 在要跑 agent 的电脑上执行页面给出的命令：

   ```bash
   paseo hub connect https://hub.你的域名 --enroll <配对码>
   ```

3. daemon 会立刻回连 WebSocket 并保持在线；面板设备列表能看到它的状态与执行权限。如需允许它执行 Hub 任务，确认它有 `hub.execute` 权限（enroll 时默认授予，面板可开关）。

## 写第一份配置

面板「配置」页 → 新建配置。配置以 YAML 为准（同一份数据存进 HubDO 的版本化配置表），顶层 `repo` 必须与目标仓库全名一致（一个文档一个仓库）。最小示例：

```yaml
repo: me/my-repo
environments:
  - name: linux
    kind: daemon
    daemon: linux-box        # 与设备配对后的 slug 一致
    cwd: /home/me/src/my-repo
triggers:
  - name: fix
    on: github.issue_comment_created
    max_runtime: 2h
    filters: { pattern: "@forge", from_users: [me] }
    routing: { input: device, candidates: [linux], default: linux, auto: { enabled: false } }
    steps:
      - id: fix
        environment: ${{ routing.environment }}
        max_runtime: 1h
        idle_timeout: 10m
        agent: { provider: claude }
        title: "Fix #${{ event.number }}"
        prompt:
          - text: "${{ paseo.prompt }}"
        github: { permissions: { contents: write, issues: write, pull_requests: write } }
```

保存即编译校验并生成新版本、立即生效；编译失败会把错误定位到字段。保存前可用「模拟器」页贴一条 webhook JSON 干跑匹配与路由。触发器未声明发送者白名单（`from_users` / `author_associations`）会被编译拒绝，这是防循环与防滥用的兜底。在测试仓库里验证通过后再接入正式仓库。

## 本地开发与测试

```bash
pnpm install
pnpm typecheck   # tsc（src + test 两套配置）
pnpm test        # vitest 单元/集成测试
pnpm e2e         # 对 wrangler dev 的端到端冒烟测试（见下）
pnpm dev         # wrangler dev 本地运行
```

本地运行需要一个 `.dev.vars`（已被 `.gitignore` 忽略，**不要提交**），键名与 Secrets 相同，另加：

```
PUBLIC_URL=http://127.0.0.1:8787
DEV_ALLOW_UNAUTHENTICATED=1
GITHUB_API_BASE=                  # 留空走官方 API；测试脚本会指向假 GitHub
AI_MODEL=@cf/meta/llama-3.1-8b-instruct
ACCESS_TEAM_DOMAIN=
ACCESS_AUD=
```

把私钥写成 `GITHUB_APP_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"`（双引号内 `\n` 转义）即可。

`pnpm e2e`（`test/e2e/smoke.mjs`）会：备份并临时改写 `.dev.vars`（生成测试 RSA 密钥与随机 secret）→ 起一个假 GitHub API（记录 token、reaction、comment、delivery 请求）→ 起 `wrangler dev --local` → 用面板保存配置、生成配对码、假 daemon 配对并连 WebSocket、发一条签名正确的 `@forge` 评论 webhook、回答 `create_agent_request` 并把 agent 跑到 idle → 断言假 GitHub 收到 👀 reaction 和带 `<!-- forge:reply -->` 标记的完成回帖 → 重投同一 delivery 断言不会重复派发。每步打印 PASS/FAIL，任一步失败退出码非零。结束时它会杀掉 wrangler、关掉假服务并还原 `.dev.vars`，本地状态存放在临时目录并清理。

## 运维要点

- **回滚 Worker**：`npx wrangler rollback`；配置回滚在面板「配置」历史里选版本设为生效（生成新版本，不改历史）。
- **不丢事件**：回执 claim 与待办在同一事务；处理失败 GitHub 侧标记失败投递，Cron 每 10 分钟触发的对账会要求 GitHub 重投（见设计 §6）。
- **密钥轮换**：pepper 轮换等于全部设备重新配对；在面板系统页可查看 secret 设置状态。
- **成本**：自用量级在 Workers Paid 含额的 10% 以内（见设计 §7）；建议在账号上设置 spending limit 告警。
