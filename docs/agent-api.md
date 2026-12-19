# Agent API: device authorization + config API

An AI agent (Claude Code, etc.) gets a scoped Bearer token through an
RFC 8628-style device flow approved by the human in the panel, then
reads/validates/saves ForgeRelay project configs over JSON. Saved
configs take effect immediately (same semantics as a panel save).

All times below are seconds in the public device/token responses,
epoch milliseconds in the `/api/v1` payloads. Errors on `/api/v1` are
`{"error": "...", "message": "..."}`; errors on `/api/device/token` are
RFC 8628 `{"error": "...", "error_description": "..."}` with HTTP 400.

## 1. Get a token (device flow)

### Request a device code

```bash
curl -s -X POST https://hub.example.com/api/device/code \
  -H 'content-type: application/json' \
  -d '{"client_name":"claude-code","scopes":["config:read","config:write"]}'
```

`scopes` must be `["config:read"]` or `["config:read","config:write"]`
(`config:write` without `config:read`, and `debug:read`, are rejected).
The request schema is strict: unknown fields — including any attempted
lifetime field such as `expires_in` or `expiresInSeconds` — are rejected
with 400 `invalid_request`; only the approving human chooses the token
lifetime. Rate limit: 10/min per IP; at most 20 pending authorizations at
once.

```json
{
  "device_code": "frd_...",
  "user_code": "XXXX-XXXX",
  "verification_uri": "https://hub.example.com/panel/device",
  "expires_in": 600,
  "interval": 5
}
```

Show the user the `user_code` and `verification_uri` (there is
deliberately no `verification_uri_complete` — the user must type the
code into the panel themselves). The code expires after 600 seconds.

### Poll for the token

```bash
curl -s -X POST https://hub.example.com/api/device/token \
  -H 'content-type: application/json' \
  -d '{"device_code":"frd_..."}'
```

Poll at most once every `interval` seconds (raise the wait after a
`slow_down`). Responses:

| Situation | Body `error` |
| --- | --- |
| Waiting for the human | `authorization_pending` |
| Polled too early (interval increased by 5s) | `slow_down` |
| Human denied it in the panel | `access_denied` |
| 600s elapsed | `expired_token` |
| Unknown or already-used code | `invalid_grant` |
| Approved | `200 {"access_token":"frk_...", "token_type":"Bearer", "expires_in":604800, "scope":"config:read config:write"}` |

The token is issued **exactly once**: a second poll with the same
`device_code` returns `invalid_grant`. `expires_in` is seconds and varies
with the lifetime the approving human selected (1 h / 8 h / 1 d / 7 d /
30 d; default 7 days). Rely on `expires_in` rather than assuming a fixed
lifetime, and re-authorize (repeat this flow) whenever an API call returns
HTTP 401. The token can also be revoked from the panel account page (like
any API key). Store it in the agent's secret store — it is shown only
once.

## 2. Human approval (panel)

In the panel the operator opens `/panel/device`, enters the 8-character
code, inspects the requesting client (name, scopes, IP, expiry), chooses
令牌有效期 (1 小时 / 8 小时 / 1 天 / 7 天 / 30 天, default 7 天; the token
auto-expires and needs re-authorization afterwards), and approves with a
fresh TOTP code — or denies. Approval requires a panel session, the CSRF
header, and a valid, unreplayed TOTP code.

## 3. Config API (`/api/v1/*`, Bearer only)

All endpoints require `Authorization: Bearer frk_...`. Cookies are
ignored. Missing/invalid/expired/revoked tokens get
`401 {"error":"unauthorized"}` (+ `www-authenticate: Bearer`); a token
without the needed scope gets `403 {"error":"insufficient_scope","required":"..."}`.
Rate limit: 120/min per token. A `debug:read` key (minted from the
account page) is refused on every `/api/v1` route.

```bash
TOKEN=frk_...
curl -s https://hub.example.com/api/v1/whoami -H "Authorization: Bearer $TOKEN"
curl -s https://hub.example.com/api/v1/projects -H "Authorization: Bearer $TOKEN"
curl -s https://hub.example.com/api/v1/projects/<projectId>/config -H "Authorization: Bearer $TOKEN"
```

| Endpoint | Scope | Returns |
| --- | --- | --- |
| `GET /api/v1/whoami` | any config scope | `{name, scopes, expiresAt}` |
| `GET /api/v1/reference` | `config:read` | `{schemaReference, events, starterYaml, partials}` — the full YAML schema text (including trigger `review_dedup`/`debounce`/`success_comment`, `schedule.tick` + strict `schedule` block with RFC 5545 subset, and step `continuation`, `title`, `background`, `auto_archive`, `rerun_failed_ci`, `if`, `output.schema`, and prompt `include` blocks), the supported trigger events (9 semantic GitHub events, `webhook.received`, `schedule.tick`), a starter config, and the existing partial paths (`partials: string[]`). Step `if` routes execution after earlier step outputs (`steps.<id>.outputs.<field>`); it is a routing/cost optimization for model output read from untrusted text, not a permission boundary — triggers are still authorized by `filters.from_users`/`author_associations` and each step's `github` permissions. |
| `GET /api/v1/projects` | `config:read` | `{projects:[{id, repo, activeVersion, updatedAt}]}` |
| `GET /api/v1/projects/:id/config` | `config:read` | `{projectId, repo, version, yaml}` (404 if none) |
| `GET /api/v1/projects/:id/revisions` | `config:read` | `{revisions:[{version, author, note, createdAt}]}` |
| `GET /api/v1/devices` | `config:read` | `{devices:[{slug, name, connected, status, lastSeenAt}]}` |
| `GET /api/v1/devices/:slug/projects` | `config:read` | `{projects:[{id, name, rootPath}]}` as known to that daemon |
| `POST /api/v1/config/validate` `{yaml}` | `config:read` | `{ok, errors, warnings}` (200 even when invalid — check `ok`) |
| `POST /api/v1/configs` `{yaml, baseVersion, note?, projectId?}` | `config:write` | `200 {projectId, version, warnings}` on save; `409 {error:"conflict", currentVersion, currentYaml}` when `baseVersion` is stale (re-read and retry); `422 {error:"validation_failed", errors, warnings}` when the YAML is invalid |
| `GET /api/v1/partials` | `config:read` | `{partials:[{path, version, contentHash, updatedAt, bytes}]}`; with `?includeDeleted=1` also `{deleted:[{path, version, contentHash, updatedAt, updatedBy, bytes, deleted:true}]}` (version = deletion revision), so deleted partials can be found and restored |
| `GET /api/v1/partials/<path>` | `config:read` | `{path, version, content, contentHash, updatedAt}` (404 if missing; 422 if the path is invalid) |
| `GET /api/v1/partials/<path>?revisions` | `config:read` | `{revisions:[{version, contentHash, createdAt, createdBy, deleted, bytes}]}` newest first, content excluded; 404 if the path never existed |
| `GET /api/v1/partials/<path>?version=N` | `config:read` | `{path, version, content, contentHash, createdAt, createdBy, deleted}` for revision N; 404 unknown path/version, 400 if N is not a version number |
| `PUT /api/v1/partials/<path>` `{content, baseVersion, note?}` | `config:write` | `200 {path, version}`; `409 {error:"conflict", currentVersion}` when `baseVersion` is stale (`null` creates); `422 {error:"validation_failed", errors}` when invalid |
| `POST /api/v1/partials/<path>?restore` `{version, baseVersion, note?}` | `config:write` | `200 {path, version}` (the NEW version); restores revision `version` by writing its content as a new version (live at next dispatch, audited as `prompt_partial.restore` with `{path, fromVersion, version}`); `409 {currentVersion}` on stale `baseVersion` (`null` when the partial is currently deleted); `404` unknown path/version; `422` when the revision is a deletion row or its content fails current validation. A bare `POST` without `?restore` is 405 |
| `DELETE /api/v1/partials/<path>?baseVersion=N` | `config:write` | `200 {path, deleted:true}`; `409 {error:"partial_in_use", usages:[{projectId, repo, trigger, step}]}` while an active config includes it; `409 {error:"conflict", currentVersion}` on a stale version; 404 if missing |

Revision routing uses **query parameters on the full partial path**,
never path segments: a partial may itself be named e.g.
`partials/foo/revisions`. Fetch it plainly
(`GET /api/v1/partials/partials/foo/revisions`), its history with
`?revisions` and one revision with `?version=N` appended — unambiguous
even then. `?revisions` and `?version=N` together are a 400. The panel
API (`/panel/api/partials`, session + CSRF for mutations) exposes the
same three operations with the same query scheme.

Trigger-level `success_comment` is an optional boolean defaulting to `true`.
`success_comment: false` suppresses only the Hub's terminal GitHub comment of
a run that ends `succeeded` (including the last executed step's summary when
later steps were skipped); the success reaction/👀 removal, status
transitions, schedule baseline promotion, stored execution summary, agent
`reply` messages, and all failure, timeout, condition-failure and rejection
comments with 👎 are unchanged. The decision uses the run's own config
version (a mid-run config edit cannot change it) and is made inside the
terminal transaction; an unreadable trigger config or a pre-existing
compiled config without the field defaults to posting. It is accepted on
every trigger; on `schedule.tick` and `webhook.received` (no comment target)
it is a harmless no-op.

Structured output (issue #23): a step that declares `output: { schema: ... }`
must pass a matching `output` argument to `finish_execution` when reporting
`status: "succeeded"`; the hub validates it against the schema frozen in the
execution's `launch_intent`, stores it in `executions.output` (v22) atomically
with the terminal state, and rejects missing/invalid output as a tool error so
the agent can retry. A later step may read it with
`${{ steps.<id>.outputs.<field> }}` in its prompt or `if` condition. `if`
chooses which route/steps run (and whether a step's device or GitHub token is
used at all); because the output comes from a model that read untrusted text,
it is **not** a permission boundary — authorization still comes only from
`filters.from_users`/`author_associations` and each step's own `github`
permissions.

Scheduled triggers (`on: schedule.tick`) use a strict `schedule` block:
`start` (quoted local date-time without offset), `timezone` (IANA name), `rule`
(one RFC 5545 RRULE without `RRULE:` prefix), optional `max_concurrency`
(1..10, default 1) and optional `only_if_changed` (`default_branch`,
`open_pull_requests`, `open_issues`). They reject `filters`, `review_dedup`,
`debounce`, `rerun_failed_ci`, required inputs, PR-only `checkout-pr` worktree,
`routing.input`/`routing.label_prefix`, and GitHub-item template variables
(`event.*`, `paseo.prompt`). The run context carries
`schedule: { triggerName, scheduledAt, timezone }` (template variables
`schedule.triggerName`, `schedule.scheduledAt`, `schedule.timezone`). Runs
have no `item_number` or `comment_id` and post no GitHub comments/reactions by
themselves. `only_if_changed` uses a temporary read-only repo-scoped token to
compare a hash and promotes the candidate baseline only when the run succeeds;
an agent's own push/issue reply can therefore count as a change and cause one
more run, while external reasons (dependency updates, advisories) should not
use `only_if_changed`. A forged `schedule.tick` GitHub delivery, inbound
webhook, simulator run or receipt replay never creates a scheduled run; only
the Hub clock does.

Prompt partials are a **global, hub-stored library** shared by all
projects (not files in any repository): a config prompt block
`{ include: "partials/x.md" }` is resolved live at dispatch, so editing
a partial takes effect for every project at the next run — no config
save needed, and no conversation reset. Paths are relative (max 512
chars, no absolute paths or `.`/`..` segments); content is capped at
1,000,000 bytes (100 partials, 5,000,000 bytes combined). Partial
content may use only the static template variables minus `routing.*`
(no `${{ inputs.* }}`), because partials are shared across triggers.
`config/validate` and config saves fail when an included partial does
not exist; a partial deleted after a config was saved fails that run at
dispatch with `prompt_partial_missing` instead. Writes are audited with
actor `token:<prefix>`; content is never logged. A deleted partial
keeps its revision history: list it with `?includeDeleted=1`, read its
revisions, and bring it back with `POST …?restore` and
`baseVersion: null` (a deletion revision itself cannot be restored).

`baseVersion` is the project's active version you based the edit on
(`null` for a brand-new project). Saves are recorded in the audit log
with actor `token:<prefix>` and take effect immediately.

Typical agent loop: `reference` → `projects` → `projects/:id/config` →
edit YAML locally → `config/validate` → `configs` with the version you
read → on 409, re-read `currentYaml`, merge, retry.
