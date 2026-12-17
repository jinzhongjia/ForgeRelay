# ForgeRelay

[English](./README.md) | 简体中文

ForgeRelay 是 [Paseo Hub](https://github.com/getpaseo/hub) 的 Cloudflare Workers 移植版，面向个人自托管使用。
它把 GitHub 上的动作转成你自己机器上 coding agent 的任务：在 issue 或 PR 里 @ 一下，你电脑上的
[Paseo](https://github.com/getpaseo) agent 就会开始工作，完成后把结果回复到 GitHub。

整个服务只有一个 Worker 和一个 Durable Object（内含 SQLite 与 Alarm），不需要 VPS，也不需要外部数据库。

## 功能

- **GitHub 触发**：支持 issue、issue 评论、PR、PR 评论与 review、打标签、PR 更新等事件。
  可以按文本、发送者白名单、标签筛选；也可以通过 `workflow_run` 在 PR 的 GitHub Actions CI
  失败后自动触发只读分析（见 [`examples/pr-ci-analysis.yaml`](./examples/pr-ci-analysis.yaml)）。
- **在自己的设备上执行**：用 `paseo hub connect` 配对 Paseo daemon。任务通过 WebSocket 派发，
  协议与上游一致；有多台设备时，可以手动选择、按标签或由 AI 自动路由。
- **会话延续**：同一个 issue 或 PR 的后续评论可以沿用同一个 agent 会话，agent 还在运行时新消息会直接 steer 它。
- **结果回到 GitHub**：受理时加 👀，完成后回帖。可以给 agent 发放短期、限定权限的 GitHub App token，
  用来推分支、开 PR。
- **版本化 YAML 配置**：保存时编译校验，支持历史、diff 和回滚。另有表单编辑器、AI 辅助生成，
  以及可以干跑 webhook 的模拟器。
- **Web 面板**：设备、活动、收件箱、GitHub 同步、审计日志和系统检查。登录需要密码加 TOTP。
- **AI 配置 API**：Claude Code 等 AI 通过类似 GitHub 设备码的流程申请 token，由你在面板里批准，
  之后就能读取、校验和保存配置。见 [`docs/agent-api.md`](./docs/agent-api.md) 与
  [`skills/forgerelay-config`](./skills/forgerelay-config/SKILL.md)。

## 设计原则

- **单用户自托管**：一个账号、一个 Hub，跑在你自己的 Cloudflare 账号里，不是多租户服务。
- **Serverless、极简**：无状态 Worker 后面只有一个 Durable Object，所有状态和定时器都在里面。
  运行时依赖只有 `zod` 和 `yaml`。
- **兼容上游**：daemon 协议和配置语义沿用 Paseo Hub，官方 Paseo CLI 和 daemon 不用改就能接入。
  和上游不一致的地方，以设计文档为准。
- **安全优先**：密钥只存哈希或校验值；每个触发器必须声明发送者白名单；GitHub token 按任务短期签发、限定权限；
  所有修改操作都写审计；缺少必需的 secret 时拒绝服务，而不是不安全地运行。
- **不丢事件**：webhook 回执和待办在同一个事务里提交。每 10 分钟的 Cron 对账会让 GitHub 重投失败的投递。
- **配置即代码**：每次修改都生成不可变的修订版本，回滚就是把旧版本重新设为生效。

完整设计见 [`paseo-hub-cloudflare-plan.md`](./paseo-hub-cloudflare-plan.md)，
模块划分见 [`docs/implementation-plan.md`](./docs/implementation-plan.md)。

## 部署

需要：Cloudflare 账号（免费额度够个人使用）、一个托管在 Cloudflare 的域名、Node 26 和 pnpm。

```bash
pnpm install
pnpm exec wrangler login
```

1. **创建 GitHub App**（Settings → Developer settings → GitHub Apps）：
   - 仓库权限：Metadata（只读）、Issues（读写）、Pull requests（只读），再加上配置里 `github.permissions`
     用到的权限（例如要推代码就给 Contents 写权限）。如果要自动分析 PR CI 失败，还需要 **Actions（只读）**。
   - Webhook URL 填 `https://<你的域名>/webhook`，Secret 用一个随机串。订阅事件：Issues、Issue comment、
     Pull request、Pull request review、Pull request review comment、Installation、Installation repositories。
     如果要自动分析 PR CI 失败，还要订阅 **Workflow run**。
   - 给已有 App 增加权限或事件订阅后，**必须由 App 所有者到安装页手动接受新权限**；
     接受后在面板「GitHub」页重新同步。缺少 `Actions: read` 或 `Workflow run` 订阅时，GitHub 页会提示，
     保存声明 `github.permissions.actions: read` 的配置时也会出现警告。
   - 生成私钥。如果是 PKCS#1 格式（`BEGIN RSA PRIVATE KEY`），先转换：
     `openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem`。
   - 把 App 安装到你的仓库。
2. **修改 `wrangler.jsonc`**：把 `routes` 和 `vars.PUBLIC_URL` 改成你的域名（例如 `https://hub.example.com`），
   两者必须完全一致。
3. **写入 secret**，随机值用 `openssl rand -hex 32` 生成：
   ```bash
   pnpm exec wrangler secret put WEBHOOK_SECRET     # 与 GitHub App 里填的一致
   pnpm exec wrangler secret put PEPPER
   pnpm exec wrangler secret put COMPLETION_SECRET
   pnpm exec wrangler secret put GITHUB_APP_ID
   pnpm exec wrangler secret put GITHUB_APP_PRIVATE_KEY < key-pkcs8.pem
   openssl rand -base64 32 | pnpm exec wrangler secret put SETUP_TOKEN   # 一次性，用于首次设置
   ```
4. **部署**：`pnpm exec wrangler deploy`，会自动构建面板。然后确认 `GET /health` 返回 `{"ok": true, ...}`。
5. **首次设置**：打开 `https://<你的域名>/panel`，填入 `SETUP_TOKEN`，设置密码并绑定 TOTP，
   保存好恢复码。完成后删除这个 token：`pnpm exec wrangler secret delete SETUP_TOKEN`。
6. **同步 GitHub**：在面板「GitHub」页点「立即同步」。
7. **配对设备**：在「设备」页生成配对码，到运行 Paseo 的机器上执行页面给出的命令：
   ```bash
   paseo hub connect https://<你的域名> --api-key <配对码> --permission hub.execute
   ```
8. **编写配置**：在「配置」页为仓库新建配置。仓库必须已经克隆在该设备上。PR CI 失败自动分析的
   完整只读示例见 [`examples/pr-ci-analysis.yaml`](./examples/pr-ci-analysis.yaml)；CI 日志是不可信的
   PR 控制数据，示例包含提示词约束，但处理外部 PR 时仍建议使用隔离的机器或容器。最小示例：
   ```yaml
   repo: me/my-repo
   environments:
     - name: mac
       kind: daemon
       daemon: my-macbook          # 「设备」页显示的设备 slug
       cwd: /Users/me/code/my-repo
   triggers:
     - name: ask
       on: github.issue_comment_created
       max_runtime: 1h
       filters: { contains: "@forge", from_users: [me] }
       steps:
         - id: run
           environment: mac
           max_runtime: 1h
           idle_timeout: 10m
           agent: { provider: claude, mode: bypassPermissions }   # 无人值守，仅限自用
           continuation: { mode: conversation }
           prompt:
             - text: "${{ paseo.prompt }}"
             - text: "${{ paseo.context }}"
   ```

`max_runtime` 是首次截止检查的时刻：agent 近 30 分钟内有活动时，截止时间每次延长 30 分钟（无总上限），run 的截止时间同步延长。仍在等待离线设备的 run 仍按原 run 截止时间超时。

### Agent 的 GitHub 凭据

带 `github` 块的步骤（例如 `github: { permissions: { contents: write, issues: write } }`）会给 agent 一个
短期、限定到该步骤仓库和声明权限的 GitHub App 安装 token。agent 环境里还会得到
`FORGE_RELAY_GITHUB_CREDENTIAL_URL` / `FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN` 和 Hub 管理的 git 配置：
agent 的 `git` 和 `gh` 会按需向 Hub 端点获取新 token，所以运行超过 GitHub token 的 1 小时有效期也能继续工作。
`github.com` 上的 `git push`/`git fetch` 使用 App 身份，用 `git forge-gh ...` 代替 `gh ...`（初始
`GH_TOKEN`/`GITHUB_TOKEN` 一小时后过期）。

行为与限制：

- **`contents: read` 的步骤无法推送。** 在 issue #26 之前，git 会忽略 `GH_TOKEN`/`GITHUB_TOKEN`，悄悄使用
  设备主人的个人 SSH key 或 credential helper。现在 agent 会拿到 `GIT_CONFIG_GLOBAL=/dev/null`、
  `GIT_CONFIG_NOSYSTEM=1`，清空所有更早的 credential helper，只保留 Hub 的 GitHub helper；只读步骤推送会失败，
  不会改用个人凭据。
- **按需声明权限。** 如果推送的提交要改 `.github/workflows/*`，必须在 `github.permissions` 里加上
  `workflows: write`，否则 GitHub 会拒绝推送。
- **仓库范围。** 安装 token 只作用于配置的仓库；App 无法写入 fork 或其他仓库的分支。
- **这不是隔离。** agent 以你的系统用户身份运行，仍然可以读取或清除这些环境变量、改回 git 配置；
  它防止的是误用个人凭据，不是恶意 agent。如果 prompt 可能不可信，请让该用户账号上不要保存个人凭据。

面板「系统」页会列出还没处理好的部署问题。建议在 Cloudflare WAF 给 `/api/daemons/*` 和 `/panel/api/auth/*`
加限流规则，作为边缘防护。Worker 回滚用 `pnpm exec wrangler rollback`；配置回滚就是在面板里把旧修订设为生效。

### 提示词附加内容

Hub 不会悄悄改写提示词，自动附加的文案是固定的，并且可以查看：

- **每次发送的提示词**都会在结尾附加固定说明：完成后调用 `hub` MCP 服务器的 `finish_execution`（或中间进度用
  `reply`）、使用用户的语言回复、提交和 PR 不写 AI 或工具署名。
- **声明了 `github` 块（且至少有一条有效权限）的步骤**还会附加 GitHub 凭据使用说明。步骤使用 `continuation`
  时，执行会有自己的 agent 会话，提示词开头附加 `Hub execution: <executionId>`，供会话级 MCP 工具定位本次请求。
- 是否附加只由 Hub 控制的状态决定：评论、issue 或 PR 正文里引用固定说明的原句不会让附加内容消失或重复；
  重发和重连使用当时存下的完全相同的文本。
- **在哪里查看**：配置页每个步骤的 Prompt 块下方有默认折叠、只读的「Hub 自动附加内容」预览（前缀与后缀，
  带 `<执行 ID>`、`仓库#编号` 占位符，随 `github` 和 `continuation` 设置变化）。活动详情页会为每次执行显示
  「实际发送的提示词」，按顺序展示三部分（纯文本，不渲染 HTML/Markdown，长内容可折叠），并提供一次复制
  完整拼接文本的操作；未发送时显示「未发送」，升级前没有记录的执行显示「无记录（升级前的执行）」而不是猜测。
  新字段只保存和返回提示词文本，不包含环境变量、token 或 MCP 请求头。

## 多语言

面板与 GitHub 系统通知内置英文和简体中文。面板语言优先使用账户中保存的设置，否则跟随浏览器语言，仍不支持则使用英文；GitHub 系统评论使用保存的“GitHub 评论语言”，未设置时使用英文（agent 撰写的回答仍跟随请求语言，不翻译）。切换面板语言立即生效，无需刷新页面，也不会丢失未保存的输入。新增语言时，在 `src/i18n/core/locales.ts` 的启用语言列表中加入该 locale，为 `src/i18n/github/`、`src/i18n/panel/` 和 `web/src/i18n/catalogs/` 补齐与英文 key、占位符及复数类别一致的全部 catalog，在各自的加载器中注册，并保持 catalog parity 测试通过。

## 开发

```bash
pnpm typecheck   # 对 src、测试、web 跑 tsc
pnpm test        # vitest（Worker + web）
pnpm e2e         # 基于 wrangler dev 和假 GitHub 的端到端冒烟测试
pnpm dev         # 本地运行 Worker（需要 .dev.vars：各 secret 及 PUBLIC_URL=http://127.0.0.1:8787）
pnpm web:dev     # 面板的 Vite 开发服务器，代理到 pnpm dev
```

`src/` 里的代码运行在 Workers 上：不能 import `node:*`，只用 WebCrypto。贡献规则见 [`AGENTS.md`](./AGENTS.md)，
调试数据导出见 [`docs/debug-data.md`](./docs/debug-data.md)。
