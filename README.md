# ForgeRelay

ForgeRelay 是 [Paseo Hub](https://github.com/getpaseo/hub) 的 Cloudflare Workers 移植版：一个只服务个人自用的自动化中枢。它接收 GitHub 的 webhook（issue、评论、PR 等事件），按面板里保存的版本化配置匹配触发器、选择执行设备，然后通过 WebSocket 把任务派发到你电脑上的 Paseo daemon 运行 agent（修复问题、review PR 等），完成后把结果回帖到 GitHub。整个服务由一个无状态 Worker 和一个 Durable Object（HubDO，内含 SQLite 与 Alarm 定时器）组成，没有 VPS、没有数据库外置服务，daemon 协议与上游保持一致。

架构与设计约束见设计文档 [`paseo-hub-cloudflare-plan.md`](./paseo-hub-cloudflare-plan.md)（§2 目标架构、§6 定时任务、§10 部署运维），模块划分与接口见 [`docs/implementation-plan.md`](./docs/implementation-plan.md)。

## 架构速览

```
GitHub webhook ─▶ Worker POST /webhook（HMAC 验签在 Worker 内完成）
面板 SPA（SolidJS，web/ 构建产物经 ASSETS 绑定分发；壳与静态资源公开、无数据，全部数据接口走自有登录会话鉴权，见下）─▶ Worker `GET /` 302 → `/panel`、`/panel/*`
daemon ──wss──▶ Worker /api/daemons/socket ─▶ HubDO（唯一实例）
Cron 每 10 分钟 ─▶ hub.reconcile() 兜底重设 Alarm
```

- `src/worker.ts`：路由（`/health`、`/webhook` 验签后转发 DO，其余全部转发给 HubDO）、`scheduled()`。`wrangler.jsonc` 的 `assets.run_worker_first: true` 保证每个请求都先经过 Worker；面板壳/资源可公开（无数据），所有数据接口 `/panel/api/*` 由 Worker/DO 内的自有会话鉴权把关。
- `web/`：SolidJS 单页应用（`pnpm web:build` 构建到 `web/dist`，base 路径 `/panel/`），只通过 `/panel/api/*` JSON 接口与后端通信；原来的服务端渲染 HTML 面板已删除。
- `src/hub/durable-object.ts`：`HubDO` 类，在 DO 内组装唯一的 `HubContext`（SQL、GitHub 客户端、Workers AI 分类器、Socket 传输、dispatcher），驱动 Alarm。DO 内的面板入口（`handlePanel`）分发：`/panel/api/*` 走 JSON API（自有账号密码 + TOTP 登录会话鉴权，见 `docs/auth-plan.md`；调试导出接口另接受只读 API Key）、`/panel/assets/<file>` 从 ASSETS 绑定取构建产物、其余 `/panel*` GET 返回 SPA 的 `index.html` 壳；非 panel 路径永不读 ASSETS。
- 路由表：`POST /webhook`、`POST /api/v1/daemons/enrollment-tokens`（真实 CLI 的配对码兑换）、`POST /api/daemons/enroll`、`PATCH/DELETE /api/daemons/{id}`、`GET /api/daemons/socket`（WS）、`/agent-executions/{id}/mcp`、`GET /`（302 跳转 `/panel`，不鉴权、无数据）、面板 SPA `/panel` 与 `/panel/*`（含 `/panel/api/*` JSON 接口）。

## 部署

### 前置

先装好依赖并登录 Cloudflare，之后所有 wrangler 命令都统一走 `pnpm exec wrangler`（不要用 `npx wrangler`，避免装到不一致的版本）：

```bash
pnpm install
pnpm exec wrangler login
```

另外需要：Cloudflare 账号（Workers Paid 可选，免费额度足够自用）、一个域名、Node 26 + pnpm。

### 1. 创建 GitHub App

在 GitHub → Settings → Developer settings → GitHub Apps → New GitHub App：

- **Permissions**（Repository）：
  - Metadata: Read-only（GitHub 强制要求，不能去掉）
  - Issues: Read and write（Hub 自己发评论、加 reaction 需要）
  - Pull requests: Read-only（Hub 自己列 PR 文件需要；如果你的配置 step 声明了 `pull_requests: write`，这里也要给到写）
  - 再加你的配置里任何 step 的 `github.permissions` 声明过的全部权限（且级别不低于声明的级别），否则派发时铸造安装 token 会失败、任务无法执行。常用权限包括：Contents（读写代码）、Checks（读写检查状态）、Statuses（读写 commit 状态）、Workflows（写工作流文件）；按你的配置实际用到的去勾，没用到的不要勾（最小权限）。面板配置页保存时会做权限预检：step 声明的权限若不被同步到的、覆盖该仓库的每个安装授予，会给出警告（同步可能过期，只是警告不是报错）。

  App 的仓库权限必须覆盖你的配置里任何 step 的 `github.permissions` 声明过的全部权限（且级别不低于声明的级别），否则派发时铸造安装 token 会失败、任务无法执行。

- **Webhook**：打开，填 Webhook URL = `https://hub.你的域名/webhook`，Secret 自己生成一个随机串（第 4 步写进 Cloudflare Secrets，两边必须一致）；订阅事件：Issues、Issue comment、Pull request、Pull request review、Pull request review comment、Installation、Installation repositories（后两者驱动安装/仓库变更时立即同步仓库列表，不必等每日同步）。
- 生成私钥并下载。WebCrypto 只能导入 PKCS#8，若下载的是 PKCS#1（`BEGIN RSA PRIVATE KEY`），先转换：

  ```bash
  openssl pkcs8 -topk8 -nocrypt -in private-key.pem -out private-key-pkcs8.pem
  ```

  转换后应为 `BEGIN PRIVATE KEY`。
- 按需把 App 安装到目标账号/组织并勾选仓库（或安装时选具体仓库）。
- 安装完成后，打开面板「GitHub」页点击「立即同步」，把安装与仓库列表同步进 Hub（之后也会每天自动同步一次，安装变更事件会触发即时同步）；同步后可用每仓库的启用开关决定是否接收该仓库的事件。同步结果（安装数/仓库数或错误原因）会显示在页面上，也会出现在系统页的检查清单里。

### 2. 面板登录鉴权（自有账号 + TOTP，替代原 Cloudflare Access）

面板不再使用 Cloudflare Access，改为应用自带鉴权（设计见 `docs/auth-plan.md`）：单个账号 `jinzhongjia`，密码 + 强制 TOTP 两步登录，浏览器用 `__Host-` 会话 Cookie（12 小时空闲 / 7 天绝对过期）。SPA 壳与哈希静态资源是公开的（不含任何数据）；`/panel/api/*` 除公开认证端点外全部要求有效会话，调试导出接口（`/panel/api/debug/*`）另接受作用域为 `debug:read` 的 API Key（`Authorization: Bearer frk_…`，仅 GET，任何其他路径一律 401）。

**首次设置**（仅在尚无账号时可用，设置完成后相关端点永久返回 404）：先生成一次性 setup token 并写入 secret：

```bash
openssl rand -base64 32 | pnpm exec wrangler secret put SETUP_TOKEN
```

然后部署（第 5 步），打开面板按页面指引完成首次设置：填入 SETUP_TOKEN、设置密码（12–256 字符，不得与用户名相同、不能是常见密码），页面返回 TOTP secret 与 `otpauth://` 链接，用验证器 App 扫码/录入后填入 6 位验证码完成绑定，页面会一次性给出 10 个恢复码（务必保存，单次使用；丢失后只能走下面的 break-glass 重置）。

**设置完成后立即删除 `SETUP_TOKEN` secret**（面板「系统」页检查清单在设置完成后若仍检测到该 secret 会标红告警）：

```bash
pnpm exec wrangler secret delete SETUP_TOKEN
```

`SETUP_TOKEN` 是可选 secret（不在 `wrangler.jsonc` 的 `secrets.required` 中）：未设置时首次设置与 break-glass 重置都不可用，系统页检查清单会如实反映当前状态。已完成设置后删除它不会影响正常登录（密码 + TOTP 会话与它无关）。

**从旧版（Cloudflare Access）升级**：部署本版后，到 Zero Trust → Access → Applications 里**删除原来的 Access 应用**（面板鉴权已由应用内登录接管，Access 应用继续留着只会多一次无意义的边缘跳转/拦截）。

卡住时的 **break-glass 重置**（密码与 TOTP 全丢时）：重新写入一个新的 `SETUP_TOKEN` secret，再调用 `POST /panel/api/auth/reset`（JSON + `x-forge-csrf: 1` 头 + 同源 Origin，body `{"setupToken": "<新 token>"}`）。它会删除账号、全部会话、恢复码与 API Key 并重新开放首次设置（审计留痕、按 IP 限流；`SETUP_TOKEN` 未设置时该端点返回 404）。重置后按首次设置流程重建账号并删除 `SETUP_TOKEN`。

以下路径与面板鉴权无关，行为不变：

- `/webhook` —— GitHub webhook，靠 HMAC-SHA256 验签鉴权；
- `/api/daemons/*`、`/api/v1/daemons/*` —— daemon 配对与 WebSocket，靠 daemon 凭证鉴权；
- `/agent-executions/*` —— agent 完成回调（MCP），靠按执行派生的 token 鉴权；
- `/health` —— 健康检查。

**限流（纵深防御，真正的控制在 WAF）**：Worker isolate 内置一个按 IP 的固定窗口限流（内存 Map，isolate 被回收就会清零、跨 isolate/机房也不共享，只是尽力而为的第一道兜底）：`POST /api/daemons/enroll` 与 `POST /api/v1/daemons/enrollment-tokens` 各 10 次/分钟/IP、`/api/daemons/socket` 30 次/分钟/IP，超限返回 429 + `Retry-After`。在 Cloudflare Dashboard → Security → WAF → Rate limiting rules 建以下规则作为真正的控制（按 IP 计数、Action = Block、Duration 10 秒量级即可，上限与 Worker 内置值一致）：

| 规则 | 匹配条件 | 阈值 |
| --- | --- | --- |
| daemon 配对限流 | Method = POST 且 Path 以 `/api/daemons/enroll` 或 `/api/v1/daemons/enrollment-tokens` 结尾 | 10 次 / 60 秒 / IP |
| daemon 连接限流 | Path 以 `/api/daemons/socket` 结尾 | 30 次 / 60 秒 / IP |
| 面板认证限流 | Path 以 `/panel/api/auth/` 开头（setup/login/mfa/reset） | 10 次 / 60 秒 / IP |

注：面板认证接口在应用内另有 DO 内持久限流（登录 5 次/分钟/IP 且 30 次/分钟全局、MFA 10 次/分钟/IP、setup 与 break-glass 5 次/分钟/IP）与账号锁定（连续失败 10 次后 1 分钟起倍增、最长 1 小时），上表 WAF 规则是边缘兜底、与之叠加而非替代。

### 3. 修改 wrangler.jsonc 的 vars

把占位值改成你的域名：`PUBLIC_URL`（带协议、无尾斜杠）。`GITHUB_API_BASE` 留空字符串表示官方 `api.github.com`。（旧版的 `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD`/`DEV_ALLOW_UNAUTHENTICATED` 已删除，不要再保留这三个 vars。）

**`PUBLIC_URL` 必须与实际绑定的自定义域名完全一致**（协议 + 主机名一致，先在 Cloudflare 面板把 Worker 绑定到自定义域名，再让 `PUBLIC_URL` 指向它）：配对与 enrollment 接口会校验请求来源与 `PUBLIC_URL` 是否同源，不一致直接返回 409 `public_url_mismatch`（且不消耗配对码）；面板系统页也会把仍是占位值（`example`/`placeholder`/空）或与当前请求不同源的 `PUBLIC_URL` 标红。所以在绑定域名、改对 `PUBLIC_URL` 并重新部署之前，不要配对、也不要指望保存的配置能正常派发。

### 4. 写入 Secrets

逐个执行（不要把值写进仓库）。私钥必须用 stdin 从文件喂入，避免把 PEM 粘贴进 shell 历史或终端回显：

```bash
pnpm exec wrangler secret put WEBHOOK_SECRET
pnpm exec wrangler secret put PEPPER
pnpm exec wrangler secret put COMPLETION_SECRET
pnpm exec wrangler secret put GITHUB_APP_ID
pnpm exec wrangler secret put GITHUB_APP_PRIVATE_KEY < private-key-pkcs8.pem
openssl rand -base64 32 | pnpm exec wrangler secret put SETUP_TOKEN
```

WEBHOOK_SECRET / PEPPER / COMPLETION_SECRET 各用 32 字节随机值，例如 `openssl rand -hex 32`。`wrangler.jsonc` 的 `secrets.required` 已声明这五个必填 secret，缺任何一个都会在部署/本地启动时被提示；部署后用 `/health` 复核（见第 6 步）。`SETUP_TOKEN` 是可选的一次性 secret（不在 `secrets.required` 中）：只用于首次设置与 break-glass 重置，**设置完成后请按第 2 步删除它**。

### 5. 部署

```bash
pnpm exec wrangler deploy --dry-run --outdir dist   # 可选：先打包预演
pnpm exec wrangler deploy
```

`wrangler deploy` 会自动先构建面板 SPA：`wrangler.jsonc` 的 `build.command` 配置了 `pnpm web:build`，构建产物进 `web/dist`，再由 `assets` 配置（`directory: ./web/dist`、绑定名 `ASSETS`、`run_worker_first: true`）随 Worker 一起上传——部署仍然是一条命令，不需要手动先构建前端。

在 Cloudflare 面板把 Worker 绑定到自定义域名（例如 `hub.你的域名`），确认它与 `PUBLIC_URL` 完全一致，并确认 Cron `*/10 * * * *` 已生效（`wrangler.jsonc` 的 `triggers.crons` 已配置）。

### 6. 部署后清单

部署完按顺序逐项确认，任何一项不绿先别配对：

1. `GET /health` 返回 HTTP 200 且 `{"ok": true, "secrets": {...}}` 五项全 `true`（缺任何 secret 时返回 503 + 对应项为 `false`；响应只有布尔值，不含密钥本身）。
2. 打开面板「系统」页安全检查清单全部通过：五个必填 secret 已设置、GitHub App 私钥格式有效（PKCS#8、`BEGIN/END PRIVATE KEY` 齐全）、`PUBLIC_URL` 已绑定真实域名并与当前请求一致、账户已设置并启用 TOTP、SETUP_TOKEN 已在设置完成后删除。
3. 按第 2 步完成首次设置（SETUP_TOKEN + 密码 + TOTP 绑定），妥善保存页面给出的一次性恢复码，然后删除 `SETUP_TOKEN` secret；从旧版升级的，还要到 Zero Trust 删除原来的 Access 应用。
4. 面板「GitHub」页点「立即同步」显示各安装数/仓库数且不报错；系统页上次同步状态为成功（失败时先看错误信息，通常是 App ID/私钥未配对或权限不足）。

## 配对设备

1. 打开面板「设备」页，点击「生成配对码」（10 分钟有效，面板上只显示一次）。真实 CLI 没有 `--enroll` 参数：面板会按真实命令显示带 `--api-key` 的配对 key，执行权限勾选框勾上时命令末尾带 `--permission hub.execute`（CLI 要求 daemon 实际授予的权限与 `--permission` 列表完全一致，否则会断开；取消勾选时命令里没有这一段）。形态如下：

   ```bash
   paseo hub connect https://hub.你的域名 --api-key <配对码> --permission hub.execute
   ```

2. CLI 会先用配对码调 `POST /api/v1/daemons/enrollment-tokens` 换一次性 enrollment token，再由 daemon 拿这个 token 去 `/api/daemons/enroll` 完成注册并回连 WebSocket；面板设备列表能看到它的状态与执行权限。如需允许它执行 Hub 任务，确认它有 `hub.execute` 权限（勾选时默认授予，面板可开关）。

   若返回 409 `public_url_mismatch`，说明你运行命令的源地址与 `PUBLIC_URL` 不一致（域名没绑或 `PUBLIC_URL` 没改对），按第 3 步修正后重新部署再生成配对码。

3. **配对完成后，复制设备页上该设备的 slug**，填进下面配置的 `environments[].daemon`。slug 也可以在设备页直接改名（重命名表单会校验格式与唯一性并记录审计）。配置保存/校验与模拟器会对未配对（或已吊销）的 slug 给出警告。

## 写第一份配置

面板「配置」页 → 新建配置。配置以 YAML 为准（同一份数据存进 HubDO 的版本化配置表），顶层 `repo` 必须与目标仓库全名一致（一个文档一个仓库）。**仓库必须已经克隆在运行 daemon 的设备上**，且 `environments[].cwd` 写该克隆的绝对路径（Hub 与 daemon 都不会替你 clone）。最小示例：

```yaml
repo: me/my-repo
environments:
  - name: linux
    kind: daemon
    daemon: linux-box        # 与设备配对后的 slug 一致（从「设备」页复制）
    cwd: /home/me/src/my-repo
  - name: win
    kind: daemon
    daemon: win-box          # 同上，Windows 设备的 slug
    cwd: 'D:\src\my-repo'    # Windows 路径必须单引号包裹；不要用双引号（双引号里 \s、\m 等会被 YAML 当转义符吃掉）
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
        # 无人值守运行必须显式给 agent.mode，否则 agent 可能卡在权限确认上。
        # bypassPermissions 表示工具调用不再逐个确认，风险较高，仅限自用自托管环境。
        agent: { provider: claude, mode: bypassPermissions }
        title: "Fix #${{ event.number }}"
        prompt:
          - text: "${{ paseo.prompt }}"
          - text: "${{ paseo.context }}"
        github: { permissions: { contents: write, issues: write, pull_requests: write } }
```

保存即编译校验并生成新版本、立即生效；编译失败会把错误定位到字段。以下情况只给警告不拦截保存，看到时请逐项处理：step 的 agent 没写 `mode`（无人值守可能卡在权限提示）；environment 的 `daemon` slug 不是已配对的 active 设备；step 声明的 GitHub 权限不被同步到的、覆盖本仓库的每个安装授予（同步可能过期，重新同步后再看）。保存前可用「模拟器」页贴一条 webhook JSON 干跑匹配与路由（模拟器同样会提示未配对的 slug）。触发器未声明发送者白名单（`from_users` / `author_associations`）会被编译拒绝，这是防循环与防滥用的兜底。在测试仓库里验证通过后再接入正式仓库。

## 本地开发与测试

```bash
pnpm install
pnpm typecheck   # tsc（src + test + web 三套配置）
pnpm test        # vitest 单元/集成测试（Worker 与 web 各一套）
pnpm web:build   # 构建面板 SPA 到 web/dist（wrangler deploy 时自动执行）
pnpm web:check   # 检查构建产物（无 source map、无内联 script/style 等）
pnpm e2e         # 对 wrangler dev 的端到端冒烟测试（见下）
pnpm data:pull   # 用只读 API Key 拉调试数据到 .debug-data/<时间戳>/（见下与 docs/debug-data.md）
pnpm dev         # wrangler dev 本地运行（Worker，含从 web/dist 服务 SPA）
pnpm web:dev     # Vite 开发服务器（热更新；/panel/api 代理到 127.0.0.1:8787 的 wrangler dev）
```

本地调面板 UI 时两个服务一起开：`pnpm dev`（Worker，需 `.dev.vars` 里配好 `SETUP_TOKEN`）+ `pnpm web:dev`（Vite，浏览器开它打印的地址，API 请求经代理打到 Worker）。只开 `pnpm dev` 也能看面板——它会直接从 `web/dist` 服务构建好的 SPA（改前端代码后需重新 `pnpm web:build`）。本地没有免登录捷径了：全新的本地状态下首次打开会自动跳到设置页，也可以直接开 <http://127.0.0.1:8787/panel/setup>，先填 `.dev.vars` 里的 `SETUP_TOKEN`、再设密码并绑定验证器 TOTP（页面返回的 secret/otpauth 链接照着录入，保存好一次性恢复码）；账号建立后设置页永久关闭，之后每次走真实登录流程（密码 → 验证器 6 位码）。本地 `PUBLIC_URL` 是 `http://127.0.0.1:…`/`http://localhost:…` 时，会话 Cookie 用不带 `__Host-` 前缀、不带 `Secure` 的同名 Cookie（由 `PUBLIC_URL` 决定，与请求头无关），其余属性（HttpOnly、SameSite=Strict、Path=/）不变。

本地运行需要一个 `.dev.vars`（已被 `.gitignore` 忽略，**不要提交**），键名与 Secrets 相同，另加：

```
PUBLIC_URL=http://127.0.0.1:8787
SETUP_TOKEN=local-dev-setup-token-0123456789   # 换成 openssl rand -hex 32 生成的随机值；仅全新的本地状态首次设置时需要
GITHUB_API_BASE=                  # 留空走官方 API；测试脚本会指向假 GitHub
AI_MODEL=@cf/meta/llama-3.1-8b-instruct
```

本地状态（含已建立的账号）存在 wrangler dev 的本地持久化目录里，删掉该目录就等于重置本地账号，需要重新走上面的首次设置（`SETUP_TOKEN` 仍在 `.dev.vars` 里则直接可用）。

把私钥写成 `GITHUB_APP_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"`（双引号内 `\n` 转义）即可。

`pnpm e2e`（`test/e2e/smoke.mjs`）会：备份并临时改写 `.dev.vars`（生成测试 RSA 密钥、随机 secret 与 `SETUP_TOKEN`，不再有免登录开关）→ 起一个假 GitHub API（记录 token、reaction、comment、delivery 请求）→ 起 `wrangler dev --local` → 先走真实鉴权自举：未登录调 `/panel/api/overview` 应 401 JSON（m）、用 `SETUP_TOKEN` 走 setup/start + setup/finish（测试内按收到的 secret 计算 TOTP）拿到本地会话 Cookie、错密码登录应是通用错误且同 IP 第 6 次快速尝试 429（n）、账号建好后 setup/start 应 404（o）→ 之后用面板 JSON API（`/panel/api/*`，JSON + `x-forge-csrf` 头 + 会话 Cookie）保存配置、生成配对码 → 像真实 CLI 一样先调 `/api/v1/daemons/enrollment-tokens` 换 enrollment token、再假 daemon 配对并连 WebSocket、发一条签名正确的 `@forge` 评论 webhook、回答 `create_agent_request` 并把 agent 跑到 idle → 断言假 GitHub 收到 👀 reaction 和带 `<!-- forge:reply -->` 标记的完成回帖 → 重投同一 delivery 断言不会重复派发 → 再断言 SPA 分发门禁（shell 的 CSP/`X-Frame-Options` 头、哈希资产的 immutable 缓存、资源穿越/缺失文件 404 不回退到 shell、表单编码的 mutation 被 403 拒绝、`/webhook` 与 `/health` 行为不变）→ 再断言调试导出与会话门禁：新建的 `debug:read` API Key 在 `GET /panel/api/debug/tables` 上 200、在 overview 与 POST mutation 上 401（p），快照不含被排除的列与凭证校验值、`launch_intent.env` 被剥离（q），真实运行一遍 `pnpm data:pull` 把本地数据拉进临时目录，断言 `snapshot.json`/`hub.sqlite` 存在、权限 0700/0600、有行数且不含被排除的表/列与 Key 明文（s），最后 logout 后旧会话 Cookie 应 401（r）。每步打印 PASS/FAIL，任一步失败退出码非零。结束时它会杀掉 wrangler、关掉假服务并还原 `.dev.vars`，本地状态存放在临时目录并清理。注意 e2e 用 `wrangler dev --infer-origin-from-routes=false` 启动：否则 wrangler 会按 `wrangler.jsonc` 的自定义域名 route 改写请求 Origin，与本地 `PUBLIC_URL` 不一致导致 CSRF 403（根因与证据见 `test/e2e/lib.mjs` 注释）。

调试数据拉取：`pnpm data:pull` 用面板「账户」页创建的只读 API Key（存 macOS 钥匙串，服务 `forge-relay`；也可用 `FORGE_DEBUG_API_KEY` 环境变量覆盖，目标地址用 `FORGE_HUB_URL`，默认生产域名；远程必须 https、本机回环除外）把全部允许导出的表逐页拉到 `.debug-data/<UTC 时间戳>/snapshot.json` 并用真实 schema 建成 `hub.sqlite`（目录 0700、文件 0600，只保留最近 5 次），然后可以用 `sqlite3 .debug-data/<时间戳>/hub.sqlite` 离线查询。建 Key、存钥匙串、被排除的表/列清单与原因、吊销方法见 [`docs/debug-data.md`](./docs/debug-data.md)。

## 运维要点

- **回滚 Worker**：`pnpm exec wrangler rollback`；配置回滚在面板「配置」历史里选版本设为生效（生成新版本，不改历史）。
- **不丢事件**：回执 claim 与待办在同一事务；处理失败 GitHub 侧标记失败投递，Cron 每 10 分钟触发的对账会要求 GitHub 重投（见设计 §6）。
- **密钥轮换**：pepper 轮换等于全部设备重新配对；在面板系统页可查看 secret 设置状态。
- **密码/TOTP 全丢时**：按第 2 步的 break-glass 流程重置（新 `SETUP_TOKEN` + `POST /panel/api/auth/reset`），它会删账号与全部会话/API Key 并重新开放首次设置；恢复码用完前不要轻易触发。
- **成本**：自用量级在 Workers Paid 含额的 10% 以内（见设计 §7）；建议在账号上设置 spending limit 告警。
