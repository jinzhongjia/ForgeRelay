# ForgeRelay

English | [简体中文](./README.zh-CN.md)

ForgeRelay is a self-hosted, single-user port of [Paseo Hub](https://github.com/getpaseo/hub) to Cloudflare Workers.
It turns GitHub activity into work for the coding agents running on your own machines: a mention in an issue or
pull request starts a [Paseo](https://github.com/getpaseo) agent on your computer, and the agent's answer is posted
back to GitHub.

It runs as one Worker plus one Durable Object (SQLite + alarms). No VPS and no external database.

## Features

- **GitHub triggers**: issues, issue comments, pull requests, PR comments and reviews, labels, PR updates.
  Filters cover text patterns, sender allowlists and labels. `workflow_run` can also start read-only analysis
  when a pull request's GitHub Actions CI fails (see [`examples/pr-ci-analysis.yaml`](./examples/pr-ci-analysis.yaml)).
- **Runs on your own devices**: pair Paseo daemons with `paseo hub connect`. Jobs go to them over WebSocket using
  the upstream daemon protocol, and the Hub can route between several devices (manual, by label or by AI).
- **Conversation continuity**: follow-up comments on the same issue or PR can resume the same agent session, and
  new messages steer an agent that is still running.
- **Results on GitHub**: 👀 when a job is accepted, then a reply comment when it finishes.
  Optional short-lived, scoped GitHub App tokens let agents push branches and open PRs.
- **Versioned YAML config**: compiled and validated on save, with history, diff and rollback, plus a form editor,
  AI-assisted generation and a webhook simulator for dry runs.
- **Web panel**: devices, activity, inbox, GitHub sync, audit log and system checks. Sign-in uses a password
  plus TOTP.
- **AI config API**: agents such as Claude Code can get a scoped token through a device-code flow that you approve
  in the panel, then read, validate and save configs. See [`docs/agent-api.md`](./docs/agent-api.md) and
  [`skills/forgerelay-config`](./skills/forgerelay-config/SKILL.md).

## Design principles

- **Single user, self-hosted.** One account, one Hub, your own Cloudflare account. It is not a multi-tenant
  service.
- **Serverless and minimal.** A stateless Worker in front of a single Durable Object that holds all state and
  timers. Runtime dependencies are limited to `zod` and `yaml`.
- **Compatible with upstream.** The daemon protocol and config semantics follow Paseo Hub, so the official
  Paseo CLI and daemon work unchanged. Where this port differs, the design doc decides.
- **Security first.** Secrets are stored only as hashes or verifiers. Every trigger needs a sender allowlist.
  GitHub tokens are short-lived and scoped to each job. Every mutation is audited. Missing secrets make the Hub
  refuse requests instead of running insecurely.
- **No lost events.** Webhook receipts and pending work are committed in one transaction. A 10-minute cron
  reconciles and asks GitHub to redeliver failed deliveries.
- **Config as code.** Every change creates an immutable revision. Rolling back means activating an older version.

Full design: [`paseo-hub-cloudflare-plan.md`](./paseo-hub-cloudflare-plan.md) (Chinese).
Module layout: [`docs/implementation-plan.md`](./docs/implementation-plan.md).

## Deploy

Requirements: a Cloudflare account (the free tier is enough for personal use), a domain on Cloudflare, Node 26
and pnpm.

```bash
pnpm install
pnpm exec wrangler login
```

1. **Create a GitHub App** (Settings → Developer settings → GitHub Apps):
   - Repository permissions: Metadata (read), Issues (read & write) and Pull requests (read), plus anything your
     config's `github.permissions` asks for (for example Contents: write to push). For automatic PR CI-failure
     analysis, also grant **Actions: read**.
   - Webhook URL `https://<your-domain>/webhook` with a random secret. Subscribe to Issues, Issue comment,
     Pull request, Pull request review, Pull request review comment, Installation and Installation repositories.
     For automatic PR CI-failure analysis, also subscribe to **Workflow run**.
   - After adding permissions or event subscriptions to an existing App, **the App owner must manually accept
     the update on the installation page**. Then sync again from the panel's GitHub page. The GitHub page calls
     out installations missing `Actions: read` or the `Workflow run` subscription, and saving a config that declares
     `github.permissions.actions: read` without that grant produces a warning.
   - Generate a private key. If it is PKCS#1 (`BEGIN RSA PRIVATE KEY`), convert it:
     `openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem`.
   - Install the App on your repositories.
2. **Edit `wrangler.jsonc`**: set `routes` and `vars.PUBLIC_URL` to your domain, for example
   `https://hub.example.com`. They must match exactly.
3. **Set secrets.** Use `openssl rand -hex 32` for the random values.
   ```bash
   pnpm exec wrangler secret put WEBHOOK_SECRET     # same value as in the GitHub App
   pnpm exec wrangler secret put PEPPER
   pnpm exec wrangler secret put COMPLETION_SECRET
   pnpm exec wrangler secret put GITHUB_APP_ID
   pnpm exec wrangler secret put GITHUB_APP_PRIVATE_KEY < key-pkcs8.pem
   openssl rand -base64 32 | pnpm exec wrangler secret put SETUP_TOKEN   # one-time, for first setup
   ```
4. **Deploy**: `pnpm exec wrangler deploy`. This also builds the panel. Check that `GET /health` returns
   `{"ok": true, ...}`.
5. **First setup**: open `https://<your-domain>/panel`, enter the `SETUP_TOKEN`, choose a password and bind
   TOTP. Store the recovery codes. Then remove the token with `pnpm exec wrangler secret delete SETUP_TOKEN`.
6. **Sync GitHub**: on the panel's GitHub page, click "Sync now".
7. **Pair a device**: on the Devices page, generate a pairing key and run the command it shows on the machine
   that runs Paseo:
   ```bash
   paseo hub connect https://<your-domain> --api-key <pairing-key> --permission hub.execute
   ```
8. **Write a config**: on the Config page, create one for the repository. The repository must already be cloned
   on the device. A complete read-only PR CI-failure analysis example is in
   [`examples/pr-ci-analysis.yaml`](./examples/pr-ci-analysis.yaml). CI logs are untrusted PR-controlled data;
   the example includes prompt constraints, but use an isolated machine or container for external PRs.
   A minimal example:
   ```yaml
   repo: me/my-repo
   environments:
     - name: mac
       kind: daemon
       daemon: my-macbook          # device slug from the Devices page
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
           agent: { provider: claude, mode: bypassPermissions }   # unattended; personal use only
           continuation: { mode: conversation }
           prompt:
             - text: "${{ paseo.prompt }}"
             - text: "${{ paseo.context }}"
   ```

`max_runtime` is the time of the first deadline check: while the agent had activity in the last
30 minutes, the deadline is extended by 30 minutes at a time (no overall cap) and the run deadline
moves with it. A run still waiting for an offline device expires at its run deadline as before.

### GitHub credentials for agents

Steps with a `github` block (for example `github: { permissions: { contents: write, issues: write } }`) give
their agent a short-lived GitHub App installation token scoped to that step's repository and declared permissions.
The agent environment also gets `FORGE_RELAY_GITHUB_CREDENTIAL_URL` / `FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN` and
Hub-owned git config: agents authenticate `git` and `gh` against a Hub endpoint that mints a fresh token on demand,
so work that outlives GitHub's 1-hour token lifetime keeps working. `git push`/`git fetch` on `github.com` use the
App identity, and `git forge-gh ...` replaces `gh ...` (the initial `GH_TOKEN`/`GITHUB_TOKEN` expires after an hour).

Behaviour and limits:

- **`contents: read` steps cannot push.** Before this behaviour existed (issue #26), git ignored the token in
  `GH_TOKEN`/`GITHUB_TOKEN` and silently fell back to the device owner's personal SSH key or credential helper.
  Agents now get `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, earlier credential helpers cleared, and
  only the Hub credential helper for GitHub, so a read-only step fails to push instead of using personal credentials.
- **Declare every permission the agent needs.** Pushing commits that modify `.github/workflows/*` requires
  `workflows: write` in `github.permissions` (GitHub rejects the push otherwise).
- **Repository scope.** The installation token is scoped to the configured repository. The App cannot write to
  branches in forks or other repositories.
- **Not isolation.** The agent runs as your OS user on the device and can read or clear these environment variables
  and revert the git config; this stops accidental personal-credential fallback, not a hostile agent. If prompts may
  be untrusted, keep personal credentials off the device user account.

The panel's System page lists any remaining setup problems. For edge protection, add Cloudflare WAF rate-limit
rules for `/api/daemons/*` and `/panel/api/auth/*`. Roll back the Worker with `pnpm exec wrangler rollback`.
Roll back a config by activating an older revision in the panel.

### Prompt attachments (what the Hub adds)

The Hub does not silently rewrite your prompt; the extra text is fixed and visible:

- **Every delivered prompt** gets the fixed Hub instructions appended: call `finish_execution` / `reply` on the
  `hub` MCP server, reply in the user's language, and add no AI/tool attribution to commits or PRs.
- **Steps with a `github` block** (and at least one valid permission entry) also get the GitHub credential
  instructions. When a step uses `continuation`, the execution gets its own agent session and the prompt starts
  with `Hub execution: <executionId>` so session MCP tool calls target the right turn.
- The Hub controls this framing only. A marker sentence inside a comment, issue or PR body never suppresses or
  duplicates it, and resends/reconnects reuse the exact stored text.
- **Where to see it:** the config form shows a collapsed read-only 「Hub 自动附加内容」 preview per step (prefix
  and suffix placeholders, following the `github` and `continuation` settings). The activity detail page shows
  each execution's 「实际发送的提示词」 with the three parts in order, plain text only and a copy action for the
  exact concatenation; it reports 未发送 before sending and 无记录（升级前的执行） for executions from before
  migration v19 instead of guessing. Only prompt text is stored/returned — no env values, tokens or MCP headers.

## Languages

The panel and GitHub system notices ship in English and Simplified Chinese. Panel language follows the saved Account preference, otherwise the browser language, otherwise English; GitHub system comments follow the saved GitHub comment language, otherwise English (agent-written answers stay in the request language and are never translated). Changing the panel language applies immediately without a reload or losing unsaved input. To add a language, add it to the enabled locale list in `src/i18n/core/locales.ts`, provide full `en`-matched catalogs for `src/i18n/github/`, `src/i18n/panel/`, and `web/src/i18n/catalogs/`, register them in the catalog loaders, and keep the catalog parity tests passing.

## Development

```bash
pnpm typecheck   # tsc for src, tests and web
pnpm test        # vitest (Worker + web)
pnpm e2e         # end-to-end smoke test against wrangler dev with a fake GitHub
pnpm dev         # local Worker (needs .dev.vars with the secrets and PUBLIC_URL=http://127.0.0.1:8787)
pnpm web:dev     # Vite dev server for the panel, proxied to `pnpm dev`
```

Runtime code in `src/` runs on Workers: no `node:*` imports, WebCrypto only. Contributor rules are in
[`AGENTS.md`](./AGENTS.md). Exporting debug data is described in [`docs/debug-data.md`](./docs/debug-data.md).
