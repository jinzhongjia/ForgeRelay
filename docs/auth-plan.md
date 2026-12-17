# Own authentication (replaces Cloudflare Access)

Decisions (by the owner): remove Cloudflare Access completely; single account `jinzhongjia`; password + **mandatory TOTP**; per-account API keys for scripts and debugging; a read-only debug export pulled locally with an API key.

Security is the top priority. Every item below is an acceptance gate. `docs/panel-spa-plan.md` §2 still applies (CSP, CSRF, no secrets in responses, no innerHTML, etc.) except where this document replaces the Access parts.

## 1. What goes away

- `src/panel/auth.ts` Access JWT verification, `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` vars, the Access checklist item, README Access instructions.
- `DEV_ALLOW_UNAUTHENTICATED` and the dev-bypass banner: removed entirely. Local dev and e2e use the real setup + login flow (tests compute TOTP codes from the secret returned at setup).

## 2. Data (schema migration, additive, idempotent)

- `accounts(id TEXT PK, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, totp_secret_ciphertext TEXT NOT NULL, totp_last_counter INTEGER, failed_logins INTEGER NOT NULL DEFAULT 0, locked_until INTEGER, password_changed_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`
- `recovery_codes(id TEXT PK, account_id TEXT NOT NULL, code_hash TEXT NOT NULL UNIQUE, used_at INTEGER)` — 10 codes, single use.
- `sessions(id_hash TEXT PK, account_id TEXT NOT NULL, created_at, last_seen_at, idle_expires_at, expires_at, revoked_at INTEGER, user_agent TEXT, ip TEXT)` (times INTEGER ms).
- `mfa_challenges(id_hash TEXT PK, account_id TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)` — the step between password and TOTP.
- `api_keys(id TEXT PK, account_id TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, expires_at INTEGER NOT NULL, last_used_at INTEGER, last_used_ip TEXT, created_at INTEGER NOT NULL, revoked_at INTEGER)`
- `rate_limits(key TEXT PK, window_start INTEGER NOT NULL, count INTEGER NOT NULL)` — in the DO, so limits survive isolates (unlike the Worker in-memory limiter).
- `device_authorizations` (v7; v18 adds nullable `token_lifetime_seconds INTEGER`) — device-flow rows store only HMAC code hashes; the human-chosen token lifetime is written on the row in the same approve UPDATE (NULL falls back to 7 d).

## 3. Credentials and crypto (WebCrypto only)

- **Password hash**: PBKDF2-SHA256 with a 16-byte random salt, then HMAC-SHA256 with the server `PEPPER` over the derived key (a DB leak alone cannot be brute-forced). Iterations: the highest the Workers runtime supports — **verify the runtime limit** (workerd is believed to cap PBKDF2 at 100,000; check docs/runtime and use the cap if so, otherwise 600,000). Stored format `pbkdf2-sha256$<iter>$<salt b64url>$<hash b64url>`; verify supports upgrading the iteration count on next successful login.
- Password policy: 12–256 characters, not equal to the username, rejected if it is in a small built-in list of the most common passwords (top ~1,000 is enough).
- **Unknown username**: still run a full PBKDF2 against a dummy hash (no timing oracle); same generic error "用户名、密码或验证码错误".
- **TOTP**: RFC 6238, HMAC-SHA1, 6 digits, 30 s step, accept ±1 step, reject reuse of a counter ≤ `totp_last_counter` (replay). Secret: 20 random bytes, stored encrypted with `encryptToken(pepper, …)` (AES-GCM, existing helper). Recovery codes: 10 × 10 random base32 chars, stored as HMAC(pepper, code), shown once.
- **Session token**: 32 random bytes base64url, stored only as SHA-256. Cookie `__Host-forge_session`, `Secure; HttpOnly; SameSite=Strict; Path=/`. Idle timeout 12 h (sliding, update `last_seen_at` at most once per minute), absolute 7 days. MFA challenge cookie `__Host-forge_mfa`, same flags, 5-minute lifetime, max 5 TOTP attempts per challenge.
- **API keys**: `frk_` + 32 random bytes base64url; stored as HMAC(pepper, key); `prefix` = first 12 chars for display. Scopes: fixed enum, initially only `debug:read`. Expiry required from the exact server allowlist (seconds): account `debug:read` keys allow 1 h (3600), 8 h (28800), 1 d (86400), 7 d (604800), 30 d (2592000, default), or 90 d (7776000); device-flow `config:*` tokens allow only 1 h, 8 h, 1 d, 7 d, or 30 d (default 7 d; 90 d rejected). Device-token lifetime comes only from the human-approved `device_authorizations` row (`token_lifetime_seconds`, NULL or tampered falls back to 7 d, never longer) and the `POST /api/device/code` schema rejects any client-supplied lifetime. Keys/tokens stop working exactly at `expires_at`; existing rows keep their stored expiry. Shown once at creation. Accepted ONLY as `Authorization: Bearer frk_…`, ONLY on `GET /panel/api/debug/*`, ONLY with scope `debug:read`. API keys can never use the panel API, mutate anything, or create other keys.
- All comparisons constant-time. Never log passwords, TOTP codes, recovery codes, tokens, keys, or the setup token.

## 4. Flows

- **First-time setup** (only while no account exists): `SETUP_TOKEN` is a Cloudflare secret (≥ 32 random bytes). `POST /panel/api/auth/setup/start {setupToken, password}` → validates token (constant-time; rate-limited), password policy → returns a pending TOTP secret + `otpauth://` URI (issuer "ForgeRelay", account "jinzhongjia") kept server-side in a 10-minute pending setup row. `POST /panel/api/auth/setup/finish {code}` → verifies TOTP, creates the account, returns the 10 recovery codes once, starts a session. Once an account exists, both endpoints return 404 forever (even with the right token). System checklist warns while `SETUP_TOKEN` is still set after setup ("设置完成后请删除 SETUP_TOKEN secret").
- **Login**: `POST /panel/api/auth/login {username, password}` → on success creates an MFA challenge and sets the MFA cookie; `POST /panel/api/auth/mfa {code | recoveryCode}` → creates the session, clears the challenge. Session fixation: always a new session id.
- **Brute-force protection**: rate limits in the DO per IP (`cf-connecting-ip`) and global: login 5/min/IP and 30/min global; MFA 10/min/IP; setup 5/min/IP. Account lockout after 10 consecutive failures (password or TOTP): 1 min, doubling, max 1 h; reset on success. Lockout and rate-limit responses are generic (429) and never reveal whether the username exists. README adds a WAF rate-limiting rule for `/panel/api/auth/*`.
- **Logout**: revokes the session, clears cookies. **Sessions page**: list own sessions (created, last seen, IP, user agent), revoke any, "sign out everywhere else".
- **Change password**: requires current password + a TOTP code; revokes all other sessions. **Regenerate recovery codes**: requires TOTP. **Reset TOTP**: requires password + current TOTP or a recovery code.
- **API keys page**: list (name, prefix, scopes, expires, last used, created), create (requires a fresh TOTP code; select expiry 1 小时 / 8 小时 / 1 天 / 7 天 / 30 天 / 90 天, default 30 天), revoke; expired keys are shown as 已过期.
- Lost everything: documented break-glass — set a new `SETUP_TOKEN` and call `POST /panel/api/auth/reset` with it, which deletes the account, its sessions and API keys and reopens setup (audited, rate-limited, disabled when `SETUP_TOKEN` is unset).

## 5. Authorization model

- `GET /` → 302 `/panel`. The SPA shell and hashed assets under `/panel` are public (they contain no data); the SPA shows the login or setup page when `GET /panel/api/auth/me` returns 401.
- Every `/panel/api/*` endpoint except `auth/setup/*`, `auth/login`, `auth/mfa`, `auth/me` (returns 401 or `{username, setupRequired}`) requires a valid session. `/panel/api/debug/*` additionally accepts an API key as above. Mutations keep the existing CSRF gate (JSON + `x-forge-csrf: 1` + Origin = PUBLIC_URL); API-key requests are GET-only and need no CSRF header.
- Audit log (actor = `jinzhongjia` or `apikey:<prefix>`): setup, login success/failure (username attempted, IP; never the password), lockout, logout, session revoke, password change, TOTP reset, recovery code use, API key create/revoke/use (debug export), break-glass reset.

## 6. Debug export

`GET /panel/api/debug/snapshot?table=<name>&cursor=&limit=` (limit ≤ 1000) and `GET /panel/api/debug/tables` (names, row counts, exported columns, schema version). **Column allowlist per table** (new columns are not exported until added to the list). Never exported: tables `accounts`, `recovery_codes`, `sessions`, `mfa_challenges`, `api_keys`, `rate_limits`, `enrollment_tokens`, `pairing_keys`, `token_leases`, `installation_token_cache`; columns `daemons.credential_verifier`, `daemons.idempotency_key`, `executions.completion_token_hash`, the `env` object inside `executions.launch_intent`, `pending_rpcs.payload`, `trigger_runs.review_key`, the internal `device_authorizations.token_lifetime_seconds` (whole table never exported), and the internal v17 PR push debounce/ordering columns (`debounce_until`, `debounce_started_at`, `push_updated_at`, `push_before_sha`, `push_head_sha`); `meta` rows only for an explicit key allowlist (schema version, sync status, next-run timestamps). Every call audited; rate limit 60/min per key.

Local side: `pnpm data:pull` reads the key from the macOS Keychain (`security find-generic-password -s forge-relay -a debug-api-key -w`; fallback env `FORGE_DEBUG_API_KEY`), never prints it, pulls every table page by page, writes `.debug-data/<UTC timestamp>/snapshot.json` and builds `.debug-data/<timestamp>/hub.sqlite` (same schema via `src/db/schema.ts`), directory mode 0700 / files 0600, keeps the 5 most recent pulls. `.debug-data/` is gitignored.
