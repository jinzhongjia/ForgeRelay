# ForgeRelay implementation plan

Design: `paseo-hub-cloudflare-plan.md` (sections referenced as §N). Rules: `AGENTS.md`.

## 1. Layout

```
package.json  tsconfig.json  wrangler.jsonc  vitest.config.ts
src/
  worker.ts                 Worker entry: fetch router, scheduled(), exports HubDO           (T6)
  hub/
    durable-object.ts       HubDO class: wires DO storage/alarm/websockets to the core       (T6)
    context.ts              HubContext type + helpers (alarm aggregation)                    (T0)
    ingest.ts               hub.ingest(): claim receipt + pending_work in one transaction    (T4)
    process.ts              process pending_work: classify → match → parse → route → accept  (T4)
    routing.ts              device routing chain §3.1                                        (T4)
    replies.ts              GitHub feedback comments/reactions §3.5                          (T4)
    reconcile.ts            GitHub delivery reconciliation §6                                (T4)
    retention.ts            data retention §5                                                (T4)
    scheduler.ts            alarm(): run due work, compute next alarm                        (T4)
    audit.ts                audit_log append                                                 (T0)
  db/
    sql.ts                  Sql interface + DO adapter                                       (T0)
    schema.ts               migrations (all tables below)                                    (T0)
  security/
    crypto.ts               hmac, sha256, constant-time eq, random token, base64url, AES-GCM  (T0)
  github/
    webhook.ts              header checks, bounded body read, HMAC verify, normalize event   (T1)
    events.ts               payload zod schemas + NormalizedGitHubEvent                      (T1)
    classification.ts       port of upstream classification.ts                              (T1)
    author-association.ts   port                                                              (T1)
    match.ts                port of upstream match.ts                                        (T1)
    invocation.ts           port of upstream src/triggers/invocation.ts                      (T1)
    app-auth.ts             RS256 App JWT, installation token mint/cache/scoped/revoke       (T3)
    client.ts               GitHubClient implementation over fetch                           (T3)
  config/
    schema.ts               zod schema for hub YAML (+ routing, profile, max_concurrent)     (T2)
    compile.ts              compileConfig(yaml) → CompiledConfig | errors                    (T2)
    template.ts             prompt/title template rendering                                  (T2)
    store.ts                config_revisions CRUD: save/activate/history/diff                (T2)
  ai/
    classifier.ts           DeviceClassifier over Workers AI (JSON mode, 3s timeout)         (T3)
  i18n/
    core/locales.ts         supported locales (en, zh-CN), BCP-47 normalization, negotiation  (i18n)
    core/messages.ts        named interpolation (single pass) + Intl plural selection        (i18n)
    preferences.ts          meta-table panel/GitHub locale preferences                       (i18n)
    github/{en,zh-CN,format}.ts  GitHub system-comment catalog + formatting                   (i18n)
    panel/{en,zh-CN,format}.ts   server-generated panel text (checklist, starter YAML)         (i18n)
  web/src/i18n/             SPA I18nProvider, Intl formatters, en/zh-CN panel catalogs        (i18n)
  daemons/
    enrollment.ts           POST /api/daemons/enroll, PATCH/DELETE; credential verifiers     (T5)
    session.ts              WS handshake (hello/server_info), generation fencing, receive    (T5)
    rpc.ts                  persisted pending_rpcs, request/response matching               (T5)
    dispatcher.ts           Dispatcher implementation (create_agent, concurrency, offline)   (T5)
  executions/
    lifecycle.ts            execution state machine, deadlines, agent_update handling       (T5)
    stop.ts                 manual panel stop transaction + shared follow-up (issue #25)   (T5+)
    archive.ts              workspace auto-archive durable bookkeeping (issue #3)          (T5+)
    agent-cancel.ts         owed daemon agent cancel (issue #25)                           (T5+)
    completion.ts           completion token derive/verify                                   (T5)
    mcp.ts                  /agent-{executions,sessions}/{id}/mcp JSON-RPC (reply, finish_execution, rerun_failed_ci) (T5)
    mcp-protocol.ts         pure MCP legacy/modern era selection, validation, decoration (#4) (T5+)
    ci-rerun.ts             Hub-owned rerun_failed_ci logic: server-state checks, ci_reruns claim, scoped token POST, audit (T5+)
    leases.ts               token leases + revocation retry                                  (T5)
    github-credential.ts    on-demand agent GitHub credential endpoints (issue #26)         (T5+)
    github-env.ts           pure agent git/gh env builder for `github` steps (issue #26)    (T5+)
    prompt.ts               pure prompt composition + stored sent prompt parsing (issue #35) (T5+)
  panel/
    auth.ts                 Cloudflare Access JWT verify + Origin CSRF check                 (T6)
    html.ts                 escaping + layout helpers                                         (T6)
    pages/*.ts              home, devices, github, config, simulator, activity, inbox, system (T6)
test/
  sql-node.ts               Sql adapter over node:sqlite (tests only)                        (T0)
  helpers.ts                makeTestContext(): in-memory ctx with fakes                      (T0)
```

## 2. Core interfaces (T0 creates these exact shapes; later tasks implement against them)

```ts
// src/db/sql.ts
export type SqlValue = string | number | null | ArrayBuffer;
export interface Sql {
  all<T = Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): T[];
  one<T = Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): T | undefined;
  run(query: string, ...bindings: SqlValue[]): { changes: number };
  script(sql: string): void;                 // multi-statement, no bindings (migrations)
  transaction<T>(fn: () => T): T;            // synchronous; DO: ctx.storage.transactionSync
}
export function doSql(storage: DurableObjectStorage): Sql;

// src/hub/context.ts
export interface HubSecrets {
  webhookSecret: string;        // GitHub webhook secret
  pepper: string;               // daemon credential verifier pepper
  completionSecret: string;     // completion token HMAC key
  appId: string;                // GitHub App id
  appPrivateKeyPem: string;     // GitHub App private key (PKCS#8 PEM)
}
export interface SocketTransport {
  send(daemonId: string, frame: string): boolean;          // false if not connected
  close(daemonId: string, code: number, reason: string): void;
  connected(daemonId: string): { generation: number } | undefined;
}
export interface HubContext {
  sql: Sql;
  now(): number;
  uuid(): string;
  randomBytes(n: number): Uint8Array;
  secrets: HubSecrets;
  publicUrl: string;            // e.g. https://hub.example.com (no trailing slash)
  github: GitHubClient;         // src/github/client.ts
  classifier: DeviceClassifier; // src/ai/classifier.ts
  sockets: SocketTransport;
  dispatcher: Dispatcher;       // src/daemons/dispatcher.ts
  log(level: "info" | "warn" | "error", event: string, fields?: Record<string, unknown>): void;
}

// GitHubClient (T3 implements; T0 declares the interface in src/github/types.ts)
export type RepoRef = { owner: string; name: string };   // full name "owner/name"
export interface GitHubClient {
  addReaction(installationId: number, repo: string,
    target: { kind: "issue"; number: number } | { kind: "comment"; id: number },
    content: "eyes" | "rocket" | "confused" | "+1"): Promise<void>;
  createComment(installationId: number, repo: string, issueNumber: number, body: string): Promise<{ id: number; url: string }>;
  listPullRequestFiles(installationId: number, repo: string, prNumber: number, max: number): Promise<string[]>;
  mintScopedToken(installationId: number, repos: string[], permissions: Record<string, "read" | "write">): Promise<{ token: string; expiresAt: number }>;
  revokeToken(token: string): Promise<void>;
  listInstallations(): Promise<Array<{ id: number; account: string; suspended: boolean }>>;
  listInstallationRepos(installationId: number): Promise<Array<{ id: number; fullName: string }>>;
  listFailedDeliveries(sinceMs: number): Promise<Array<{ id: number; guid: string; deliveredAt: number; statusCode: number; event: string }>>;
  redeliver(deliveryId: number): Promise<void>;
}

// DeviceClassifier (T3 implements; T0 declares in src/ai/types.ts)
export interface ClassifyInput {
  repo: string; eventType: string; title: string; body: string; labels: string[];
  files: string[]; candidates: Array<{ name: string; profile: string; queueDepth: number }>;
}
export interface ClassifyResult { device: string /* candidate name or "unsure" */; confidence: number; reason: string; model: string }
export interface DeviceClassifier { classify(input: ClassifyInput): Promise<ClassifyResult> }

// Dispatcher (T5 implements; T0 declares in src/daemons/types.ts)
export type DispatchOutcome = "dispatched" | "queued" | "offline" | "failed";
export interface Dispatcher {
  tryDispatch(ctx: HubContext, runId: string): Promise<DispatchOutcome>;
  onConnected(ctx: HubContext, daemonId: string, generation: number): Promise<void>;
  onMessage(ctx: HubContext, daemonId: string, generation: number, raw: string): Promise<void>;
  onDisconnected(ctx: HubContext, daemonId: string, generation: number): Promise<void>;
  runTimers(ctx: HubContext): Promise<void>;        // deadlines, rpc timeouts, lease revocation
  nextTimerAt(ctx: HubContext): number | null;
}
```

## 3. Schema (T0 writes `src/db/schema.ts`; `migrate(sql)` is idempotent, tracked in `meta.schema_version`)

All times INTEGER epoch ms. JSON columns are TEXT.

- `meta(key TEXT PK, value TEXT)`
- `receipts(id TEXT PK, delivery_id TEXT NOT NULL UNIQUE, signature_hash TEXT UNIQUE, event_name TEXT NOT NULL, action TEXT, installation_id INTEGER, repository_id INTEGER, repository_full_name TEXT, sender_login TEXT, payload TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('received','processed','dropped')), drop_reason TEXT, received_at INTEGER NOT NULL, processed_at INTEGER)`
- `pending_work(receipt_id TEXT PK, available_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT)`
- `projects(id TEXT PK, repo_full_name TEXT NOT NULL UNIQUE, active_version INTEGER, created_at INTEGER NOT NULL)`
- `config_revisions(project_id TEXT NOT NULL, version INTEGER NOT NULL, yaml TEXT NOT NULL, compiled TEXT NOT NULL, author TEXT NOT NULL, note TEXT, base_version INTEGER, created_at INTEGER NOT NULL, PRIMARY KEY(project_id, version))`
- `trigger_runs(id TEXT PK, receipt_id TEXT NOT NULL, project_id TEXT NOT NULL, config_version INTEGER NOT NULL, trigger_name TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('accepted','queued','running','succeeded','failed','timed_out','rejected','cancelled')), review_key TEXT UNIQUE, repo_full_name TEXT NOT NULL, installation_id INTEGER NOT NULL, item_number INTEGER, comment_id INTEGER, inputs TEXT NOT NULL, prompt TEXT NOT NULL, context TEXT NOT NULL, error TEXT, queued_notice_sent INTEGER NOT NULL DEFAULT 0, startup_deadline_at INTEGER, deadline_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(receipt_id, project_id, trigger_name))` (v8 adds `comment_kind`, `reaction_id`, `reaction_content`; v17 adds nullable PR push debounce/ordering state `debounce_until`, `debounce_started_at`, `push_updated_at`, `push_before_sha`, `push_head_sha`)
- `routing_decisions(run_id TEXT PK, source TEXT NOT NULL CHECK(source IN ('explicit','label','single','ai','default')), environment TEXT NOT NULL, daemon_slug TEXT NOT NULL, confidence REAL, reason TEXT, model TEXT, created_at INTEGER NOT NULL)`
- `step_runs(id TEXT PK, run_id TEXT NOT NULL, ordinal INTEGER NOT NULL, step_id TEXT NOT NULL, execution_id TEXT NOT NULL UNIQUE, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(run_id, ordinal))`
- `wakeups(run_id TEXT PK, available_at INTEGER NOT NULL, waiting_for_daemon_id TEXT)` + index on waiting_for_daemon_id
- `executions(id TEXT PK, run_id TEXT NOT NULL, step_run_id TEXT NOT NULL, daemon_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','spawning','running','succeeded','failed')), agent_id TEXT, workspace_id TEXT, launch_intent TEXT NOT NULL, completion_token_hash TEXT NOT NULL, startup_deadline_at INTEGER, idle_deadline_at INTEGER, hard_deadline_at INTEGER NOT NULL, summary TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_activity_at INTEGER)` (v13: last activity stamp for deadline extension; baseline is `COALESCE(last_activity_at, created_at)`; v11 statuses include `cancelled`; v16 manual-stop cancel bookkeeping `cancel_state TEXT` (NULL|pending|sent|done|failed|skipped), `cancel_due_at INTEGER`, `cancel_attempts INTEGER NOT NULL DEFAULT 0`, `cancel_requested_at INTEGER`; v19 `sent_prompt TEXT` JSON `{prefix, step, suffix}` of the exact sent prompt, NULL when never composed or pre-v19)
- `pending_rpcs(request_id TEXT PK, daemon_id TEXT NOT NULL, generation INTEGER NOT NULL, kind TEXT NOT NULL, execution_id TEXT, payload TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('sent','answered','timed_out','lost')), response TEXT, deadline_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`
- `daemons(id TEXT PK, slug TEXT NOT NULL UNIQUE, machine_id TEXT UNIQUE, name TEXT NOT NULL, hostname TEXT, platform TEXT, version TEXT, permissions TEXT NOT NULL, credential_verifier TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','revoked')), generation INTEGER NOT NULL DEFAULT 0, max_concurrent INTEGER NOT NULL DEFAULT 1, connected INTEGER NOT NULL DEFAULT 0, last_seen_at INTEGER, created_at INTEGER NOT NULL)`
- `enrollment_tokens(id TEXT PK, verifier TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`
- `github_installations(installation_id INTEGER PK, account_login TEXT NOT NULL, suspended INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, permissions TEXT, events TEXT)`
- `github_repositories(installation_id INTEGER NOT NULL, repository_id INTEGER NOT NULL, full_name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(installation_id, repository_id))`
- `token_leases(execution_id TEXT PK, installation_id INTEGER NOT NULL, token_ciphertext TEXT NOT NULL, expires_at INTEGER NOT NULL, revoking INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER)`
- `installation_token_cache(installation_id INTEGER PK, token_ciphertext TEXT NOT NULL, expires_at INTEGER NOT NULL)`
- `delivery_checks(delivery_guid TEXT PK, checked_at INTEGER NOT NULL)`
- `audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT, detail TEXT)`
- `ci_reruns(id TEXT PK, repo_full_name TEXT NOT NULL, head_sha TEXT NOT NULL, workflow_key TEXT NOT NULL, workflow_run_id INTEGER NOT NULL, run_id TEXT NOT NULL, execution_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('requested','started','failed')), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(repo_full_name, head_sha, workflow_key))` (v20; repo/SHA lower-cased; no tokens stored; rows older than 90 days are deleted by retention; exported by the debug allowlist)

Tokens stored in `*_ciphertext` columns are AES-GCM encrypted with a key derived (HKDF-SHA256, info "forge-token-v1") from `secrets.pepper`.

## 4. Config format (T2)

Same shape as upstream `.paseo/hub.yml` (`.reference/hub/src/config/compiler.ts`), one document per project (= one repository), restricted to what we support:

```yaml
repo: owner/name                       # added: the project's repository
environments:
  - { name: linux, kind: daemon, daemon: linux-box, cwd: /src/repo, profile: "...", worktree: { mode: branch-off, newBranch: "forge/${{ event.number }}" } }
triggers:
  - name: fix
    on: github.issue_comment_created   # one of the 9 semantic events (classification.ts)
    max_runtime: 2h
    filters: { pattern: "@forge", from_users: [me], author_associations: [...], contains, exclude_contains, label, labels }
    inputs: { extra: { type: string, required: false } }
    routing: { input: device, label_prefix: "device:", candidates: [linux, win], default: linux, auto: { enabled: true, min_confidence: 0.6 } }
    review_dedup: false                # true → UNIQUE(repo, pr, head_sha, trigger) for PR events
    success_comment: false             # optional boolean, default true; false omits the success comment
    debounce: 30s                      # optional, pull_request_synchronized only: 10s..15m push debounce (issue #32)
    steps:
      - id: fix
        environment: ${{ routing.environment }}   # or a literal environment name
        max_runtime: 2h
        idle_timeout: 20m
        startup_timeout: 30m
        agent: { provider: claude, model: ..., mode: ..., thinkingOptionId: ..., options: {} }
        title: "Fix #${{ event.number }}"
        prompt: [ { text: "..." } ]
        github: { permissions: { contents: write, issues: write, pull_requests: write } }
        # rerun_failed_ci: true         # optional, default false; only on github.pull_request_ci_failed triggers
```

`filters.workflows` is an additional non-empty exact workflow-display-name allowlist, valid only on `github.pull_request_ci_failed` triggers. Template variables (only these; unknown → compile error): `paseo.prompt`, `paseo.context`, `event.repo`, `event.number`, `event.title`, `event.url`, `event.actor`, `event.head_sha`, `event.workflow_name`, `event.workflow_run_id`, `event.workflow_run_url`, `event.workflow_run_attempt`, `inputs.<declared name>`, `routing.environment`, `routing.daemon`.

Compile-time checks (each error has a `path` array and message): upstream checks we keep (from_users/author_associations required for external triggers, idle_timeout ≤ max_runtime, environments exist and are daemon kind, durations parse) plus §3.3 (routing.candidates non-empty, all are environments of this project, default ∈ candidates, `routing.input` name not also declared in `inputs`), `review_dedup`/`debounce` event restrictions (`debounce` only on `github.pull_request_synchronized`, 10s ≤ duration ≤ 15m), `rerun_failed_ci: true` only on `github.pull_request_ci_failed` triggers (compile error otherwise; old compiled configs without the field behave as false) plus §4.3 loop warning (trigger admits a `[bot]` login and a step has issues/pull_requests write → warning, not error) and a warning (not error) when any step requests `github.permissions.actions: write` (suggesting `rerun_failed_ci: true` for failed PR CI). Upstream `values`, `if`, `output`, `tools`, `include` partials, fly/docker environments: **not supported** — reject with a clear error.

## 5. Daemon protocol (T5) — port from upstream, do not invent

- Enrollment request/response: `.reference/hub/src/daemons/registration.ts` (and its test) — keep the same JSON contract and status codes. Credential verifier = HMAC-SHA256(pepper, credential) (§4.2) instead of plain SHA-256.
- WebSocket: `.reference/hub/src/daemons/registry.ts` (`accept`, `hello`, `receive`, `acceptServerInfo`, 4403/4400 closes, generation), message schemas in `.reference/hub/src/hub/protocol.ts`, daemon side in `.reference/paseo-daemon/relationship-remote.ts`. Session protocol header `x-paseo-session-protocol: 1`.
- Agent RPC: `.reference/hub/src/daemons/agents/index.ts` — envelope `{type:"session", message:{...request, requestId}}`; `create_agent_request` with `idempotencyKey`, tool-policy fallback, `workspace.title.set.request`, `cancel_agent_request {agentId}` / `cancel_agent_response`, `agent_update`/`agent_stream` events, `server_info.features.hubAgentRpc && agentRequestReceipts`.
- Manual stop (issue #25): `POST /panel/api/runs/:id/stop` / `stopRun` persists cancel state per stopped execution; a still-`sent` `create_agent_request` stays answerable (its answer stores agent/workspace ids on execution and session, never sends a prompt, then sends the cancel). A create that was lost, timed out, or never sent has no agent to cancel and marks the cancel `skipped` (stop never resends create_agent; a later message in the same conversation creates a fresh session/agent with the full Hub GitHub env). Cancels are skipped if a newer/live execution shares the agent session, bounded by 5 attempts / 30 minutes, and auto-archive waits for the cancel to become final (then skips if no workspace exists).
- Execution lifecycle: `.reference/hub/src/daemons/lifecycle.ts` lines ~430-470 (durable dispatch), ~640-800 (agent_update handling: spawning→running, idle handling, finish_execution), ~1800-1830 (deterministic executionId). Deadlines: startup / idle / hard.
- MCP completion endpoint: `.reference/hub/src/execution-capabilities/server.ts` — implement only JSON-RPC over HTTP POST (`initialize`, `notifications/initialized`, `tools/list`, `tools/call`) with tools `reply`, `finish_execution`, and the opt-in `rerun_failed_ci`; Bearer = completion token. Issue #4 serves MCP `2026-07-28` beside the legacy versions (including `2025-11-25`) on both the execution and session endpoints: stateless era selection after auth and JSON parse (`initialize` always legacy; modern when `_meta["io.modelcontextprotocol/protocolVersion"]` is present or `MCP-Protocol-Version: 2026-07-28`), Origin/header/version/capabilities validation in `mcp-protocol.ts`, modern `server/discover`/`tools/list`/`tools/call` with `resultType: "complete"` and `serverInfo` decorations, 202 notifications, unknown tools `-32602` in modern only, and authenticated GET/DELETE 405 with `Allow: POST` without activity. Both eras share the same tool semantics and storage path; no protocol-era state is stored.
- `rerun_failed_ci` (both eras, both endpoints): `rerun_failed_ci: true` freezes `rerunFailedCi: true` into `launch_intent` (only when set), adds `{kind:"mcp",server:"hub",tool:"rerun_failed_ci"}` to `toolPolicy.preapproved` only then, and adds `rerunFailedCi: true` to the continuation fingerprint only then so existing fingerprints do not change. The tool takes no arguments (the session endpoint adds `executionId`); unknown arguments are a tool error. It is listed only when the execution's frozen intent has the flag (session endpoint: any live execution of the session has it), but every call re-checks the target execution's own frozen intent; without the flag it behaves exactly like an unknown tool. `src/executions/ci-rerun.ts` derives everything from server state (execution → trigger_runs row: repo, installation id, item_number and context headSha, workflowRunId, workflowRunAttempt; run trigger event must be `github.pull_request_ci_failed`): validates live execution/run and positive-safe-integer/hex-SHA context values, requires an open PR at the same head SHA (`the PR has newer commits`), fetches the workflow run with the new `getWorkflowRun` client method (completed, conclusion failure/timed_out, event pull_request, same head SHA, same run_attempt; a different attempt means someone already re-ran it), claims a `ci_reruns` row in a transaction (re-checking execution liveness) before the API call so concurrent/repeated calls say `already re-run once` with no second POST, mints a token scoped to exactly this repo with exactly `{actions:"write"}` via `mintScopedToken`, calls `POST /repos/{repo}/actions/runs/{id}/rerun-failed-jobs` once with no automatic retry, revokes the token in `finally` (best effort, revoke failure does not change the result; never the cached installation token; never stored, logged, audited or returned), releases the claim on definite 4xx rejection (`403` or permission-failing mint says the GitHub App lacks Actions write permission), keeps the claim as `failed` on network/timeout/5xx unknown outcomes, and writes audit `ci.rerun` (actor `execution:<id>`, target run id, detail repo/workflowRunId/status) using fixed failure copy (never upstream bodies). Retention deletes `ci_reruns` rows older than 90 days. The agent's GitHub credential endpoint still mints only the step's configured permissions (for example `actions: read`); compile warns on `actions: write`.

Pending RPCs must be persisted before the frame is sent (§9 I8); the response may arrive after the DO was evicted, so matching is done from `pending_rpcs`, not from in-memory promises. Code that must wait for an answer returns and continues when `onMessage` sees the response (state machine), it never awaits a socket reply in memory.

## 6. Tasks

| ID | Owner dirs | Depends | Summary |
|---|---|---|---|
| T0 | root config, `src/db`, `src/security`, `src/hub/context.ts`, `src/hub/audit.ts`, `src/*/types.ts`, `test/` | — | Scaffold, interfaces, schema, crypto, test helpers |
| T1 | `src/github/{webhook,events,classification,author-association,match,invocation}.ts` | T0 | Port pure GitHub event logic + tests |
| T2 | `src/config/` | T0 | Config schema, compiler, templates, revision store + tests |
| T3 | `src/github/{app-auth,client}.ts`, `src/ai/classifier.ts` | T0 | GitHub API client, App auth, AI classifier + tests with fake fetch |
| T4 | `src/hub/{ingest,process,routing,replies,reconcile,retention,scheduler}.ts` | T1 T2 | Hub core flow + tests |
| T5 | `src/daemons/`, `src/executions/` | T0 T2 | Daemon enrollment, sessions, RPC, dispatcher, lifecycle, MCP, leases + tests |
| T6 | `src/worker.ts`, `src/hub/durable-object.ts`, `src/panel/`, `README.md` | T1–T5 | Worker + DO wiring, panel, deploy docs, end-to-end test |
| T7 | `test/acceptance/` | T6 | Acceptance tests from design §11 |

## 7. T4 / T5 boundary (read carefully — both tasks run in parallel)

Ownership of tables and state transitions:

| Concern | Owner |
|---|---|
| `receipts`, `pending_work`, `projects`/`config_revisions` reads | T4 |
| Create `trigger_runs` (status `accepted`), `routing_decisions`, all `step_runs` (status `pending`), one `wakeups` row (`available_at = now`, `waiting_for_daemon_id` = resolved daemon id, or NULL if the slug is not enrolled) — all in ONE `sql.transaction` | T4 |
| Feedback comments: 👀 reaction, auto-routing notice, invocation rejection, "device offline, queued" (once per run, use `queued_notice_sent`), unknown device slug | T4 (`src/hub/replies.ts`) |
| Wakeup due (`available_at <= now`) → call `ctx.dispatcher.tryDispatch(ctx, runId)`; outcome `offline` → post queued notice once, set `available_at = now + 60s`; `queued` → `available_at = now + 60s`; `debouncing` → no side effects, leave `available_at`/notice untouched (issue #32); `failed` → nothing (T5 already finalized the run) | T4 (`scheduler.ts`) |
| Startup timeout: run still has a wakeup and `now >= trigger_runs.startup_deadline_at` → run `timed_out`, delete wakeup, comment failure | T4 |
| `tryDispatch`: central debounce gate (no execution yet and `debounce_until > now` → `debouncing`, no side effects); resolve daemon, check `active` + `hub.execute` + connected + `max_concurrent`; create `executions` row for the next pending step (claim transaction re-checks run status), mint scoped token + lease, send `create_agent_request`; on send set run `running`, delete wakeup. `dispatchWaitingRuns` continues to the next run on `debouncing` | T5 |
| Everything after dispatch: execution state machine, step progression (step N succeeded → dispatch step N+1 on same daemon), run final status (`succeeded`/`failed`/`timed_out`), completion comments, token lease revocation, then trigger dispatch of the next queued wakeup for that daemon | T5 |
| `onConnected(daemonId)`: dispatch wakeups with `waiting_for_daemon_id = daemonId`, oldest first, up to `max_concurrent` | T5 |

Shared conventions:
- `trigger_runs.context` JSON: `{ repo, number, title, url, actor, headSha, labels: string[], body, isPullRequest, contextText }`. `contextText` is the formatted issue/PR context (title, url, body, labels) given to the agent as `paseo.context`. `trigger_runs.prompt` = full raw triggering comment, including the wake word, any text before it, and any signature (`paseo.prompt`). `trigger_runs.inputs` JSON = parsed invocation inputs (still parsed from the post-mention `key=value` headers).
- `trigger_runs.deadline_at` = created_at + trigger maxRuntimeMs. `startup_deadline_at` = created_at + first step startupTimeoutMs (default 30 min if unset). Issue #29: `max_runtime` is the time of the first deadline check — at dispatch a step gets its full `maxRuntimeMs` (`hard_deadline_at = now + step.maxRuntimeMs`, run `deadline_at` raised to at least that, in the claim transaction), and while the agent had activity in the last 30 min the hard deadline is extended by 30 min at a time (no overall cap, run deadline raised in the same transaction). Idle deadlines are no longer capped by the hard deadline; due startup/idle deadlines win over extension.
- `step_runs.execution_id` = deterministic id: `executionIdFor(runId, configVersion, triggerName, stepRunId)` exported by T4 from `src/hub/ids.ts`, ported from `.reference/hub/src/daemons/lifecycle.ts` ~1805-1826 (SHA-256 → UUID-v5-style string, WebCrypto; make it async).
- Template vars for steps (T5 renders at dispatch): `paseo.prompt`, `paseo.context` (= contextText), `event.repo|number|title|url|actor|head_sha`, `inputs.*`, `routing.environment`, `routing.daemon`.
- Compiled config for a run: `getRevision(sql, projectId, run.config_version)` from `src/config/store.ts` (the run keeps the version it was accepted with — design §8.1).
- Hidden marker appended to every comment the Hub posts: `<!-- forge:reply -->` (export `HUB_REPLY_MARKER` from `src/hub/replies.ts`; T5 may hardcode the same string). Events whose text contains it are dropped by T4 before matching (loop guard).
- Prompt framing (issue #35): `src/executions/prompt.ts` is the pure single source for the delivered prompt —
  `composeAgentPrompt({executionId, hasSession, stepPrompt, repo, itemNumber, github}) → {prefix, step, suffix}`;
  sent text is exactly `prefix + step + suffix`. A continuation execution gets `hasSession` true (`prefix =
  Hub execution: <id>...`); every prompt gets the fixed `suffix` instructions (plus the GitHub credential paragraph
  when `githubPermissionsFromIntent` is non-null). The old marker-sentence skip was removed (injection bug). The
  first `sendAgentPrompt` stores `{prefix, step, suffix}` in `executions.sent_prompt` (v19) before sending; resends
  and reconnects send the stored text byte-for-byte; unparseable stored JSON is recomposed and overwritten.
  `executions.sent_prompt` is never in the general `listExecutions` column list; run detail reads it separately
  and returns per execution `sentPrompt`: `{status:"sent", prefix, step, suffix}`, `{status:"not_sent"}`, or
  `{status:"no_record"}` (pre-v19 / invalid, never regenerated). Debug export allowlists `sent_prompt` through
  `parseSentPrompt` sanitizing. Config GUI preview calls the same `composeAgentPrompt` with placeholders; the
  activity detail shows the sent parts as plain text with a copy-exact-concatenation action. When the frozen
  intent has `rerunFailedCi: true`, the suffix appends one fixed sentence about the `rerun_failed_ci` tool (what it
  does, only for failures not caused by the PR, at most once, do not wait for the new run, say in the summary
  whether the re-run was started); prompts without the flag are byte-identical. The panel preview passes the
  authored step flag to the same composer. Retention deletes
  `sent_prompt` with the execution row. Tests: `src/executions/prompt.test.ts`,
  `test/acceptance/sent-prompt.test.ts`, web `ConfigGuiForm.test.tsx` / `ActivityDetail.test.tsx`, schema v19 and
  L4 data-exposure/canary classification.
