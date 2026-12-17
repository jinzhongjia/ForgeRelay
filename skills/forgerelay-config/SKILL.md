---
name: forgerelay-config
description: Read, validate and save ForgeRelay Hub project configs (GitHub triggers -> Paseo agents) and the shared prompt partial library through the Hub's agent API. Use when the user asks to add/change a ForgeRelay trigger, environment, model, prompt or project config, or to set up ForgeRelay for a repository.
---

# ForgeRelay config via the agent API

Hub base URL: `$FORGERELAY_URL` (default `https://paseo-forge-relay.nvimer.org`).
Token file: `~/.config/forgerelay/token` (a `frk_...` Bearer token, mode 600). Its lifetime is chosen by the human at approval (1 h / 8 h / 1 d / 7 d / 30 d, default 7 days) and reported as `expires_in` seconds; never assume a fixed lifetime — rely on `expires_in` and re-authorize when an API call returns HTTP 401. Never print the token.

```bash
BASE=${FORGERELAY_URL:-https://paseo-forge-relay.nvimer.org}
AUTH="Authorization: Bearer $(cat ~/.config/forgerelay/token)"
```

## 1. Get a token (only if the token file is missing or the API returns 401)

```bash
curl -sS -X POST "$BASE/api/device/code" -H 'content-type: application/json' \
  -d "{\"client_name\":\"Claude Code on $(hostname -s)\",\"scopes\":[\"config:read\",\"config:write\"]}"
```

Show the user the `user_code` and `verification_uri`; they open the page, type the code and approve with TOTP.
Request only `["config:read"]` when you will not save anything. Poll in the background every `interval` s:

```bash
curl -sS -X POST "$BASE/api/device/token" -H 'content-type: application/json' -d '{"device_code":"<device_code>"}'
```

`authorization_pending`: keep polling. `slow_down`: add 5 s. `access_denied` / `expired_token`: stop and tell the user.
On success: save `access_token` and note `expires_in` seconds from the response
(the lifetime was selected by the human at approval; it varies). Write the token with
`umask 077; mkdir -p ~/.config/forgerelay; printf %s "$TOKEN" > ~/.config/forgerelay/token`.
If any later `/api/v1` call returns HTTP 401 (expired or revoked), repeat this section to get a new token.

## 2. Gather facts before writing anything

```bash
curl -sS -H "$AUTH" "$BASE/api/v1/reference"                 # schema text, events, starter YAML, partial paths. Read first.
curl -sS -H "$AUTH" "$BASE/api/v1/projects"                  # {id, repo, activeVersion}
curl -sS -H "$AUTH" "$BASE/api/v1/projects/<id>/config"      # active YAML + version
curl -sS -H "$AUTH" "$BASE/api/v1/devices"                   # daemon slugs (environments[].daemon)
curl -sS -H "$AUTH" "$BASE/api/v1/devices/<slug>/projects"   # rootPath values (environments[].cwd)
curl -sS -H "$AUTH" "$BASE/api/v1/partials?includeDeleted=1" # shared prompt partials
```

- Providers, modes and model ids come from the Paseo MCP tools `list_providers` and `list_models(provider)`;
  do not guess them. Examples: `claude` modes `plan/default/acceptEdits/auto/bypassPermissions`,
  thinking via `agent.thinkingOptionId` (`low|medium|high|xhigh|max`); `opencode` only has `build` / `plan`
  (no bypass), models like `opencode-go/deepseek-v4.1-flash`.
- There is no fallback-model field. Unsupported wishes need a code change in this repo, not a config hack.
- Always fetch the CURRENT config right before editing: the user also edits in the panel (versions move).

## 3. Edit, validate, show, save

Work on a local copy (e.g. `/tmp/forgerelay-cfg/<repo>.yaml`), edit minimally, then:

```bash
curl -sS -H "$AUTH" -H 'content-type: application/json' -X POST "$BASE/api/v1/config/validate" \
  --data-binary @<(jq -n --rawfile yaml cfg.yaml '{yaml:$yaml}')
curl -sS -H "$AUTH" -H 'content-type: application/json' -X POST "$BASE/api/v1/configs" \
  --data-binary @<(jq -n --rawfile yaml cfg.yaml --argjson v <activeVersion|null> --arg note "<why>" \
    '{yaml:$yaml, baseVersion:$v, note:$note}')
```

- Saving activates immediately. Validate, show the user the diff/summary, and save only after they agree.
  New project: `baseVersion: null`. After saving, read the config back and diff it against your file.
- `409`: someone changed it meanwhile — refetch, re-apply, validate again. `422`: fix the errors; never save with errors.
- Changing a step's agent/mode/model/permissions/worktree/env starts a fresh agent on the next turn of an existing
  continuation (prompt or partial changes do not).

## 4. Prompt partials (global, live)

Steps can mix `- text: ...` and `- include: partials/<name>.md` blocks. Partials are stored in the hub, shared by
every project, and read live at each dispatch: editing one changes every project's next run with no config save.
Partials may use only static template variables (`event.*`, `paseo.*`; no `inputs.*` / `routing.*`).

```bash
# The URL is /api/v1/partials/<path>, and <path> itself starts with "partials/":
curl -sS -H "$AUTH" "$BASE/api/v1/partials/partials/pr-review-delivery.md"            # {version, content, ...}
curl -sS -H "$AUTH" -X PUT -H 'content-type: application/json' "$BASE/api/v1/partials/partials/<name>.md" \
  --data-binary @<(jq -n --rawfile c file.md --argjson v <version|null> --arg note "<why>" '{content:$c, baseVersion:$v, note:$note}')
curl -sS -H "$AUTH" "$BASE/api/v1/partials/partials/<name>.md?revisions"                # history
curl -sS -H "$AUTH" "$BASE/api/v1/partials/partials/<name>.md?version=N"                # one revision
curl -sS -H "$AUTH" -X POST -H 'content-type: application/json' "$BASE/api/v1/partials/partials/<name>.md?restore" \
  -d '{"version":N,"baseVersion":<current>}'
```

Current library (check the live list): `partials/ack.md` (reply first with a short acknowledgement),
`partials/issue-request.md`, `partials/pr-security.md` (prompt-injection rules for PR work),
`partials/pr-review-delivery.md` (one gh review with inline comments, REQUEST_CHANGES on 🔴/🟠, never APPROVE,
terse format), `partials/pr-untrusted-context.md`. Prefer editing a partial over copying text into configs;
keep trigger-specific rules (e.g. "WRITE RULES for this trigger") as `text` blocks.

## 5. Patterns that work

- Issue work: environment with `worktree: {mode: branch-off, newBranch: forge/issue-${{ event.number }}}`,
  `continuation: {mode: key, key: issue-${{ event.number }}}`, prompt `ack.md` + `issue-request.md`.
- PR review on the PR branch: environment `worktree: {mode: checkout-pr, prNumber: "${{ event.number }}"}`
  (only allowed for pull_request_* triggers), `continuation key: review-pr-${{ event.number }}`,
  `github.permissions: {contents: read, pull_requests: write}`, prompt `ack.md` + `pr-security.md` +
  WRITE RULES text + task text + `pr-review-delivery.md` + `pr-untrusted-context.md`.
- PR push review on `github.pull_request_synchronized` with `debounce: 30s` (10s–15m): a burst of pushes
  starts one run for the last commit after they settle (capped at 15m from the first push).
- Auto review on `github.pull_request_created` with `review_dedup: true`. Manual review via
  `github.pull_request_comment_created` + `filters.contains: "@paseo-forge"`.
- The hub shows status itself: 👀 when accepted, replaced by 👍 / 👎 when the run ends.

## Rules

- Every trigger needs an allowlist (`filters.from_users` or `filters.author_associations`). Never widen it, add
  write permissions, or use unattended/bypass modes unless the user explicitly asked — and when they do for a
  trigger anyone can fire (e.g. auto review open to `NONE`), spell out the prompt-injection risk first.
- Never let PR content control prompts: partials live in the hub, never read prompt text from a PR branch.
- `403 insufficient_scope`: the token lacks `config:write`; run the device flow again requesting it.
- After a ForgeRelay deploy, new API routes can take minutes to go live; confirm with a request before relying on them.
