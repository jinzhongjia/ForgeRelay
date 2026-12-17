# Panel rewrite: SolidJS SPA

Goal: replace the server-rendered HTML panel (`src/panel/pages/*`) with a SolidJS single-page app, keep every feature, and make the UI feel like a finished product rather than a demo. Behavior, security model, and URLs stay the same.

## 1. Architecture

```
web/                         SolidJS app (Vite + vite-plugin-solid + @solidjs/router, TypeScript strict)
  index.html
  src/
    main.tsx, App.tsx        router with base "/panel"
    api/client.ts            typed fetch wrapper (imports types from src/panel/api/types.ts)
    ui/                      design system components (see §4)
    pages/                   one file per page
    styles/                  tokens.css (CSS variables) + global.css
src/panel/api/               JSON API handlers (Worker side)
  types.ts                   request/response types shared with web/ (type-only, no runtime imports from src/ in web/)
  router.ts                  /panel/api/* dispatch
  *.ts                       one module per area
```

- Built assets are served by Workers Static Assets with a binding (`ASSETS`). **Every `/panel` and `/panel/*` request runs the Worker first** (Access JWT check), then:
  - `/panel/api/*` → JSON API;
  - a real asset file (JS/CSS/fonts/images) → `env.ASSETS.fetch(...)`;
  - any other `/panel...` path → the SPA `index.html` (client-side routing).
- `GET /` keeps the unauthenticated 302 to `/panel`. Non-panel routes (`/webhook`, `/api/daemons/*`, `/api/v1/daemons/*`, `/agent-executions/*`, `/health`) are unchanged and must never be served from assets.
- `wrangler deploy` must build the web app automatically (wrangler `build.command`), so deployment stays one command.
- Allowed new dependencies: `solid-js`, `@solidjs/router`, `vite`, `vite-plugin-solid`, `lucide-solid` (icons), `@solidjs/testing-library` + `jsdom` (tests only). Nothing else without asking. No UI kit, no CSS framework.

## 2. Security (top priority — every item is an acceptance gate)

Security outranks features and polish. If a UI idea conflicts with a rule below, drop the idea.

**Authentication and routing**
- `run_worker_first` must make **every** request go through the Worker (no path where Cloudflare serves an asset without the Worker deciding). The Worker serves assets only for `/panel/*` and only after the Access JWT check passes; any other path never reaches `env.ASSETS`.
- Access JWT verification (existing `src/panel/auth.ts`) on every `/panel*` request: HTML shell, assets and API alike. API failures return 401 JSON (never a redirect); the SPA reacts to 401 by reloading the page so Access can re-authenticate.
- The asset directory contains only the built SPA. No source maps in the production build (`build.sourcemap: false`), no `.map` files deployed.

**CSRF and request validation**
- Mutations (`POST`/`PUT`/`DELETE`) require all of: `content-type: application/json` (reject form and text types — closes classic form CSRF), header `x-forge-csrf: 1`, and the existing Origin check (`checkCsrf`). Any miss → 403 JSON, no side effects.
- Every endpoint validates input with zod (strict objects, bounded strings/numbers). Body limits: config YAML ≤ 256 KiB, simulator payload ≤ 1 MiB, everything else ≤ 64 KiB; read bounded before parsing. List endpoints cap page size (≤ 100).
- Error responses never contain stack traces, SQL, or internal exception text; log details server-side (no secrets), return a code and a short message.
- Audit every write (actor = Access email), exactly as the HTML handlers do today.

**Secrets and data exposure**
- API responses never include secrets, tokens, verifiers, ciphertexts, or `launch_intent` env values. Review each response type in `src/panel/api/types.ts` for this explicitly. The daemon `machine_id` is never a raw response field; it is only used to build the opaque `executions[].paseoLink` in run detail (debug export still omits it).
- The pairing key is returned only in the create response, once. The SPA keeps it only in the dialog's local state, clears it on close, never logs it, never puts it in the URL or storage.
- No `localStorage`/`sessionStorage`/IndexedDB for anything sensitive; no third-party requests of any kind (no CDN, fonts, analytics) — everything self-hosted from the same origin.
- The Vite build must not inject environment variables into the bundle (no `import.meta.env` secrets; only `MODE`/`DEV` allowed).

**Browser hardening** (headers on the HTML shell, assets and API)
- `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'`. No `'unsafe-inline'`, no `'unsafe-eval'`. The build must therefore emit no inline scripts or inline styles (use classes, not `style=` attributes; check Vite's module preload polyfill is disabled or external).
- `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`, `Strict-Transport-Security: max-age=31536000` (production).
- `cache-control: no-store` for API responses and the HTML shell; content-hashed assets `public, max-age=31536000, immutable`.
- The SPA never uses `innerHTML` (`innerHTML=` prop, `insertAdjacentHTML`, `document.write`) or `eval`/`new Function`. YAML, payloads, diffs and user-controlled strings are rendered as text nodes. Links built from data (e.g. GitHub URLs) only allow `https:` and get `rel="noopener noreferrer"`.

**Supply chain**
- Pin exact versions (no `^`/`~`) for every new dependency; lockfile committed; keep pnpm's build-script allowlist minimal (don't approve new install scripts unless required and justified).
- Run `pnpm audit --prod` and report the result; no known high/critical vulnerabilities in runtime dependencies.

**Security tests (required)**
- Unauthenticated requests to `/panel`, a client route, an asset path and an API path all get 401 (and never asset bytes).
- Non-panel paths are never served from assets; `/webhook` etc. behave exactly as before.
- Mutation without `x-forge-csrf`, with a cross-site Origin, or with `application/x-www-form-urlencoded` / `text/plain` → 403 and no DB change.
- Oversized bodies → 413; invalid bodies → 400 without internals.
- The HTML shell and API responses carry the CSP and other headers above; the built `index.html` contains no inline `<script>` content or `style=` attributes.
- No `.map` files in the build output; `grep` the bundle for `innerHTML`/`eval(` finds nothing from app code.
- API response snapshots for devices/github/runs contain no fields named like `token`, `secret`, `verifier`, `ciphertext`, `key` (except the one-time pairing create response).

## 3. API

JSON in, JSON out. Errors: `{ error: { code: string, message: string, details?: unknown } }` with a fitting status (400 validation, 401/403 auth, 404, 409 conflict). Endpoints mirror what the HTML pages and form handlers do today — read `src/panel/router.ts` and `src/panel/pages/*.ts` and keep every query and action:

| Area | Endpoints |
|---|---|
| Session | `GET /panel/api/me` → `{ email, publicUrl }` |
| Home | `GET /panel/api/overview` |
| Devices | `GET /panel/api/devices`; `POST /panel/api/devices/pairing-keys` `{ execute: boolean }` → `{ key, expiresAt, command }`; `POST /panel/api/devices/:id/execute` `{ enabled }`; `POST /panel/api/devices/:id/max-concurrent` `{ value }`; `POST /panel/api/devices/:id/rename` `{ slug }`; `POST /panel/api/devices/:id/revoke` `{ confirmSlug }`; `GET /panel/api/devices/:id/queue`; `POST /panel/api/runs/:id/cancel`; `POST /panel/api/runs/:id/stop`（手动停止执行中的 run） |
| GitHub | `GET /panel/api/github` (webhook URL, secret flags, installations, repositories, last sync, recent receipts); `POST /panel/api/github/sync`; `POST /panel/api/github/repositories/:installationId/:repositoryId/enabled` `{ enabled }`; `POST /panel/api/receipts/:id/replay` |
| Config | `GET /panel/api/configs`; `GET /panel/api/configs/:projectId` (active yaml, version, revisions); `GET /panel/api/configs/:projectId/revisions/:version`; `GET /panel/api/configs/:projectId/diff?from=&to=`; `POST /panel/api/configs/validate` `{ yaml }` → `{ ok, errors, warnings }`; `POST /panel/api/configs/save` `{ yaml, baseVersion, note, projectId? }` → `{ ok, projectId, version, warnings }` or 409 `{ conflict: { currentVersion, currentYaml, diff } }` or 400 with errors; `POST /panel/api/configs/:projectId/activate` `{ version }`; `GET /panel/api/configs/:projectId/export` (text/yaml attachment); `GET /panel/api/configs/starter` (starter YAML) |
| Simulator | `POST /panel/api/simulate` `{ eventName, payload, yaml?, callAi }`; `GET /panel/api/receipts/:id` (to load an event) |
| Activity | `GET /panel/api/runs?status=&range=&from=&to=&trigger=&repo=&daemon=&event=&reason=&q=&cursor=` (paginated, 50 per page; filters AND-combined; status accepts comma-separated known statuses); `GET /panel/api/runs/filters` (distinct triggers/repos/daemons, each capped at 100); `GET /panel/api/runs/:id` (run, routing decision, step runs, executions) |
| Inbox | `GET /panel/api/inbox?cursor=` |
| System | `GET /panel/api/system` (checklist, last sync, row counts); `GET /panel/api/audit?action=&cursor=` |

Times are epoch ms in JSON; the SPA formats them. All shared request/response shapes live in `src/panel/api/types.ts`.

## 4. UI requirements ("not a demo")

Keep the primary color `#1a56db` and the light theme. Build a small design system first, then the pages.

- **Tokens** (`styles/tokens.css`): color scale around the primary (50–900), neutral gray scale, success/warning/danger/info, radius (6/8/12), spacing scale (4px base), shadows (subtle), font stack (system UI + `PingFang SC`/`Microsoft YaHei`), monospace stack, font sizes with a clear hierarchy.
- **Layout**: left sidebar navigation with icons (首页、设备、GitHub、配置、模拟器、活动、未匹配、系统), active state, product name at top, signed-in email and Hub URL at the bottom; content area with page header (title, short description, primary action on the right); max content width; responsive (sidebar collapses to a top bar under ~900px).
- **Components**: Button (primary/secondary/ghost/danger, sizes, loading state, disabled), Badge/StatusPill (run status, device online/offline, enabled/disabled — consistent colors everywhere), Card, Table (sticky header, zebra or row hover, right-aligned numbers, empty state row, loading skeleton), EmptyState (icon + one sentence + action), Dialog (confirm destructive actions, e.g. revoke requires typing the slug), Toast (success/error after actions, replaces `?flash=`), Field/Input/Select/Textarea/Switch/Checkbox with labels and help text, CodeBlock (monospace, copy button, line wrap toggle), CopyButton, RelativeTime (shows "3 分钟前", full timestamp on hover), IdText (monospace, truncated middle with copy), Tabs, KeyValue list, Skeleton, ErrorState (with retry).
- **Details that make it feel finished**: consistent spacing and alignment; tabular numbers; long IDs truncated with copy instead of overflowing; relative times; status pills instead of raw strings (`succeeded` → 成功, etc., Chinese labels with the raw value on hover); loading skeletons instead of blank pages; every list has an empty state that says what to do next; buttons show progress and are disabled while a request is in flight; errors shown inline near the cause; focus rings and keyboard support; page titles in the browser tab; no layout shift when data loads.
- **Page specifics**:
  - 首页: stat cards (devices online/total, running, queued, today's runs, unmatched 7d), recent runs table, quick links (pair device, new config).
  - 设备: device table with online dot, platform, version, execute switch, max-concurrent stepper, running/queued counts, last seen; row actions menu (rename, revoke); "配对新设备" dialog: execute checkbox → shows the command in a CodeBlock with copy and a 10-minute countdown, shown once; per-device queue drawer or expandable row with cancel.
  - GitHub: webhook URL with copy, secret status pills, sync button with last result, installations, repositories with enable switches, recent receipts with status and replay.
  - 配置: project list; editor page with a monospace YAML editor (textarea with line numbers is enough; no heavy editor dependency), validate on demand and before save, errors/warnings listed with their path and clicking an item focuses the line if feasible; save with note; conflict view shows a side-by-side or unified diff and keeps the user's text; history list with view, diff vs active, activate; import/export.
  - 模拟器: event name + payload editor, optional draft YAML, AI toggle, load from a recent receipt; result shown as per-trigger cards (matched or not, reason, invocation, routing) plus raw JSON in a collapsible CodeBlock.
  - 活动: filterable, paginated runs table; run detail page with a timeline (accepted → routed → dispatched → running → finished), a danger 停止 action with confirmation for live/running runs (取消排队 remains for queued/accepted without a live execution), and sections for routing decision, steps, executions. Run detail also offers 「在 Paseo 中打开」 (`paseo://h/<serverId>/agent/<agentId>`, plain same-tab `<a>`, rendered only when `executions[].paseoLink` starts with `paseo://h/`): the main button-style link in the overview card prefers a live linked execution then the newest one, each execution row with a link gets a small link in the agent cell, and a muted hint under the main button notes the local Paseo app/connected device plus hidden-background (`background`) and possibly-auto-archived (`autoArchive` on a terminal execution) caveats.
  - 未匹配: dropped receipts with reason pills and "在模拟器中打开".
  - 系统: checklist with pass/fail icons, audit log with filter and pagination, row counts.

## 5. Tasks

| ID | Scope | Depends |
|---|---|---|
| P1 | JSON API (`src/panel/api/*`, types), CSRF/auth for API, tests. Keep old HTML pages working for now. | — |
| P2 | SolidJS app in `web/` per §1 and §4, against `src/panel/api/types.ts`. | P1 |
| P3 | Asset serving + SPA fallback in the Worker, wrangler config (`assets`, `build.command`), remove old HTML pages and their tests, migrate `test/e2e/smoke.mjs` and `test/e2e/real-daemon.mjs` to the JSON API, README update. | P1, P2 |
