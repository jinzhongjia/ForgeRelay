import { z } from "zod";
import type { HubContext } from "../hub/context";
import { audit } from "../hub/audit";
import {
  base64urlEncode,
  hmacSha256Bytes,
  sha256Bytes,
  timingSafeEqual,
} from "../security/crypto";

// Daemon enrollment / patch / delete (design §2.2, §4.2; plan §5).
// JSON contracts and status codes ported from upstream
// `.reference/hub/src/daemons/registration.ts`:
//   POST   /api/daemons/enroll     Bearer = one-time enrollment token
//   PATCH  /api/daemons/{id}       Bearer = daemon credential
//   DELETE /api/daemons/{id}       Bearer = daemon credential
//
// Deviation from upstream (design §4.2): upstream stores the
// daemon-submitted credentialVerifier verbatim and authenticates a bearer
// by checking sha256(bearer) == storedVerifier. ForgeRelay stores
// HMAC-SHA256(pepper, submittedVerifier) and authenticates a bearer by
// comparing HMAC(pepper, base64url(sha256(bearer))) against the stored
// value, in constant time. ONLY that upstream-contract derivation is
// accepted: the submitted verifier itself (whose preimage is the raw
// credential) never works as a bearer token, and there is no non-upstream
// raw `credential` enrollment field.

export const ENROLLMENT_LIFETIME_MS = 10 * 60_000;

export interface DaemonRecord {
  id: string;
  slug: string;
  machineId: string | null;
  name: string;
  hostname: string | null;
  platform: string | null;
  version: string | null;
  permissions: string[];
  status: "active" | "revoked";
  generation: number;
  maxConcurrent: number;
  connected: boolean;
  lastSeenAt: number | null;
  createdAt: number;
}

interface DaemonRow {
  id: string;
  slug: string;
  machine_id: string | null;
  name: string;
  hostname: string | null;
  platform: string | null;
  version: string | null;
  permissions: string;
  credential_verifier: string;
  idempotency_key: string | null;
  status: string;
  generation: number;
  max_concurrent: number;
  connected: number;
  last_seen_at: number | null;
  created_at: number;
}

export function rowToDaemon(row: DaemonRow): DaemonRecord {
  let permissions: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.permissions);
    if (Array.isArray(parsed)) {
      permissions = parsed.filter((value): value is string => typeof value === "string");
    }
  } catch {
    permissions = [];
  }
  return {
    id: row.id,
    slug: row.slug,
    machineId: row.machine_id,
    name: row.name,
    hostname: row.hostname,
    platform: row.platform,
    version: row.version,
    permissions,
    status: row.status === "revoked" ? "revoked" : "active",
    generation: row.generation,
    maxConcurrent: row.max_concurrent,
    connected: row.connected !== 0,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
  };
}

const DAEMON_COLUMNS =
  "id, slug, machine_id, name, hostname, platform, version, permissions, credential_verifier, " +
  "idempotency_key, status, generation, max_concurrent, connected, last_seen_at, created_at";

export function getDaemonRow(ctx: HubContext, daemonId: string): DaemonRow | undefined {
  return ctx.sql.one<DaemonRow>(
    `SELECT ${DAEMON_COLUMNS} FROM daemons WHERE id = ?`,
    daemonId,
  );
}

export function getDaemonById(ctx: HubContext, daemonId: string): DaemonRecord | undefined {
  const row = getDaemonRow(ctx, daemonId);
  return row === undefined ? undefined : rowToDaemon(row);
}

export function getDaemonBySlug(ctx: HubContext, slug: string): DaemonRecord | undefined {
  const row = ctx.sql.one<DaemonRow>(
    `SELECT ${DAEMON_COLUMNS} FROM daemons WHERE slug = ?`,
    slug,
  );
  return row === undefined ? undefined : rowToDaemon(row);
}

export function listDaemonRows(ctx: HubContext): DaemonRow[] {
  return ctx.sql.all<DaemonRow>(
    `SELECT ${DAEMON_COLUMNS} FROM daemons ORDER BY slug ASC, id ASC`,
  );
}

export { rowToDaemon as daemonRowToRecord };

/** Ported from upstream `.reference/hub/src/slug.ts`. */
export function slugify(value: string, fallback: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return slug.length > 0 ? slug.slice(0, 72).replace(/-+$/u, "") : fallback;
}

/** Fail closed when the pepper secret is not configured (F2). */
function assertPepperConfigured(ctx: HubContext): void {
  if (!ctx.secrets.pepper) {
    throw new Error("hub_secrets_unconfigured: pepper is empty");
  }
}

function pepperConfigured(ctx: HubContext): boolean {
  return Boolean(ctx.secrets.pepper);
}

async function verifierFor(ctx: HubContext, value: string): Promise<string> {
  assertPepperConfigured(ctx);
  return base64urlEncode(await hmacSha256Bytes(ctx.secrets.pepper, value));
}

/** Verifier stored for an enrollment token or daemon credential (design §4.2). */
export async function credentialVerifierFor(
  ctx: HubContext,
  credentialOrVerifier: string,
): Promise<string> {
  return verifierFor(ctx, credentialOrVerifier);
}

function bearer(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  return value.startsWith("Bearer ") ? value.slice("Bearer ".length) : undefined;
}

async function matchesStoredVerifier(
  ctx: HubContext,
  bearerCredential: string,
  expectedVerifier: string,
): Promise<boolean> {
  // F1/F2: refuse (fail closed) when the pepper is unconfigured, and accept
  // ONLY the upstream contract: stored =
  // HMAC(pepper, base64url(sha256(bearer))). Presenting the submitted
  // verifier itself as the bearer must not match — its preimage is the
  // credential, so accepting HMAC(pepper, bearer) directly would let a
  // leaked verifier authenticate.
  if (!pepperConfigured(ctx)) return false;
  const upstreamVerifier = base64urlEncode(await sha256Bytes(bearerCredential));
  const recomputed = await verifierFor(ctx, upstreamVerifier);
  return timingSafeEqual(recomputed, expectedVerifier);
}

type HeaderSource =
  | Headers
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined | null>
  | { headers: unknown };

function readHeader(source: HeaderSource, name: string): string | undefined {
  const anySource = source as { get?: unknown; headers?: unknown };
  if (typeof anySource.get === "function") {
    const value = (anySource.get as (n: string) => unknown).call(source, name);
    return typeof value === "string" ? value : undefined;
  }
  if (anySource.headers !== undefined && anySource.headers !== source) {
    return readHeader(anySource.headers as HeaderSource, name);
  }
  const record = source as Record<string, string | string[] | undefined | null>;
  const wanted = name.toLowerCase();
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() === wanted) {
      const value = record[key];
      if (Array.isArray(value)) return value[0];
      return value ?? undefined;
    }
  }
  return undefined;
}

/**
 * Authenticate a daemon by its credential (bare or `Bearer …`).
 * Returns the record only for an active daemon whose verifier matches.
 */
export async function authenticateDaemonById(
  ctx: HubContext,
  daemonId: string,
  credential: string | undefined,
): Promise<DaemonRecord | null> {
  if (credential === undefined || credential === "") return null;
  const row = getDaemonRow(ctx, daemonId);
  if (row === undefined || row.status !== "active") return null;
  if (!(await matchesStoredVerifier(ctx, credential, row.credential_verifier))) return null;
  return rowToDaemon(row);
}

/**
 * Authenticate from request headers: `Authorization: Bearer <credential>`
 * plus `x-paseo-daemon-id` (design §2.2). Constant-time verifier compare;
 * only active daemons authenticate.
 */
export async function authenticateDaemon(
  ctx: HubContext,
  headers: HeaderSource,
): Promise<DaemonRecord | null> {
  const daemonId = readHeader(headers, "x-paseo-daemon-id");
  const credential = bearer(readHeader(headers, "authorization"));
  if (daemonId === undefined || daemonId === "" || credential === undefined) return null;
  return authenticateDaemonById(ctx, daemonId, credential);
}

// --- enrollment token -------------------------------------------------------

/** Permission set granted to a pairing code by default (F10). */
export const DEFAULT_ENROLLMENT_PERMISSIONS: readonly string[] = ["hub.execute"];

export interface CreateEnrollmentTokenOptions {
  /** Panel-approved permission set stored with the token (F10). */
  permissions?: string[];
}

/**
 * Create a one-time enrollment token (32 random bytes, 10 minute lifetime).
 * Only its verifier is stored; the plaintext is returned exactly once.
 * The panel-approved permission set (default ["hub.execute"]) is stored
 * with the token; enrollment grants the intersection of the daemon's
 * requested permissions and this approved set.
 */
export async function createEnrollmentToken(
  ctx: HubContext,
  options: CreateEnrollmentTokenOptions | string[] = {},
): Promise<{ token: string; expiresAt: number }> {
  const requested = Array.isArray(options) ? options : options.permissions;
  const permissions = [
    ...new Set(requested ?? DEFAULT_ENROLLMENT_PERMISSIONS),
  ];
  const token = base64urlEncode(ctx.randomBytes(32));
  const verifier = await verifierFor(ctx, token);
  const now = ctx.now();
  const expiresAt = now + ENROLLMENT_LIFETIME_MS;
  ctx.sql.transaction(() => {
    ctx.sql.run("DELETE FROM enrollment_tokens WHERE expires_at <= ?", now);
    ctx.sql.run(
      "INSERT INTO enrollment_tokens (id, verifier, permissions, expires_at, created_at) " +
        "VALUES (?, ?, ?, ?, ?)",
      ctx.uuid(),
      verifier,
      JSON.stringify(permissions),
      expiresAt,
      now,
    );
  });
  return { token, expiresAt };
}

/**
 * Parse the panel-approved permission set stored on an enrollment token.
 * NULL (rows predating the v2 column) means the default set; unparseable
 * values fail closed to no permissions.
 */
export function parseApprovedPermissions(value: string | null | undefined): string[] {
  if (value === null || value === undefined) {
    return [...DEFAULT_ENROLLMENT_PERMISSIONS];
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((entry): entry is string => typeof entry === "string"))];
  } catch {
    return [];
  }
}

// --- enrollment handler -----------------------------------------------------

// Upstream enrollment contract (.reference/hub/src/daemons/registration.ts):
// credentialVerifier is required and is base64url(sha256(credential)); the
// non-upstream raw `credential` field is rejected by .strict() (F1).
const enrollmentBody = z
  .object({
    daemonId: z.uuid(),
    idempotencyKey: z.string(),
    hostname: z.string().trim().min(1).max(253).optional(),
    serverId: z.string(),
    daemonPublicKey: z.string().optional(),
    credentialVerifier: z.string(),
    permissions: z.array(z.string().min(1)).optional(),
    scopes: z.array(z.literal("hub.execution.*")).max(1).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.permissions !== undefined && value.scopes !== undefined) {
      context.addIssue({ code: "custom", message: "Use permissions or legacy scopes, not both" });
    }
  });

const permissionsBody = z.object({ permissions: z.array(z.string().min(1)) }).strict();

export function enrollmentPermissions(input: {
  permissions?: string[] | undefined;
  scopes?: string[] | undefined;
}): string[] {
  if (input.permissions !== undefined) return [...new Set(input.permissions)];
  return input.scopes?.includes("hub.execution.*") === false ? [] : ["hub.execute"];
}

/** Maximum enrollment/PATCH body size read before JSON parsing (F11). */
export const MAX_ENROLLMENT_BODY_BYTES = 64 * 1024;

type BoundedJson =
  | { kind: "ok"; value: unknown }
  | { kind: "too_large" }
  | { kind: "invalid" };

/**
 * Read at most MAX_ENROLLMENT_BODY_BYTES from the request body (streaming,
 * cancelling as soon as the cap is exceeded) and JSON-parse it. Bodies
 * larger than the cap are rejected with 413 by callers without ever being
 * fully buffered or parsed.
 */
async function readBoundedJson(request: Request): Promise<BoundedJson> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_ENROLLMENT_BODY_BYTES) {
    return { kind: "too_large" };
  }
  const decoder = new TextDecoder();
  try {
    const body = request.body as ReadableStream<Uint8Array> | null;
    if (body !== null && body !== undefined && typeof body.getReader === "function") {
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        total += value.byteLength;
        if (total > MAX_ENROLLMENT_BODY_BYTES) {
          try {
            await reader.cancel();
          } catch {
            // Cancel is best-effort; the 413 below is what matters.
          }
          return { kind: "too_large" };
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      try {
        return { kind: "ok", value: JSON.parse(decoder.decode(bytes)) as unknown };
      } catch {
        return { kind: "invalid" };
      }
    }
    if (typeof request.text === "function") {
      const text = await request.text();
      if (new TextEncoder().encode(text).byteLength > MAX_ENROLLMENT_BODY_BYTES) {
        return { kind: "too_large" };
      }
      try {
        return { kind: "ok", value: JSON.parse(text) as unknown };
      } catch {
        return { kind: "invalid" };
      }
    }
    return { kind: "ok", value: await request.json() };
  } catch {
    return { kind: "invalid" };
  }
}

function payloadTooLarge(): Response {
  return Response.json({ error: "payload_too_large" }, { status: 413 });
}

function hubSecretsUnconfigured(): Response {
  return Response.json({ error: "hub_secrets_unconfigured" }, { status: 503 });
}

/** Origin of PUBLIC_URL, or null when unset/unparseable (check skipped). */
export function publicUrlOrigin(publicUrl: string): string | null {
  if (publicUrl.trim() === "") return null;
  try {
    return new URL(publicUrl).origin;
  } catch {
    return null;
  }
}

/**
 * PUBLIC_URL mismatch guard (deployability Fix 2): when the request URL's
 * origin differs from PUBLIC_URL's origin, pairing/enrollment must fail
 * with 409 BEFORE any token/key is consumed — a misbound custom domain
 * otherwise burns the one-time credential against the wrong origin.
 */
export function publicUrlMismatchResponse(ctx: HubContext, request: Request): Response | null {
  const expected = publicUrlOrigin(ctx.publicUrl);
  if (expected === null) return null;
  let actual: string;
  try {
    actual = new URL(request.url).origin;
  } catch {
    return null;
  }
  if (actual === expected) return null;
  return Response.json({ error: "public_url_mismatch", expected }, { status: 409 });
}

// --- pairing key exchange (real Paseo CLI flow, deployability Fix 1) -------
//
// The real CLI has no `--enroll` option: `paseo hub connect <origin>
// --api-key <secret> --permission hub.execute` calls
// POST /api/v1/daemons/enrollment-tokens with `Authorization: Bearer
// <api-key>` and expects 201 `{token, expiresAt}` (upstream
// EnrollmentTokenSchema). The panel therefore issues a one-time *pairing
// key* (stored in pairing_keys with the panel-approved permissions); this
// exchange consumes it atomically and issues a normal enrollment token
// carrying the same approved permissions, which the daemon then spends at
// POST /api/daemons/enroll (already implemented above).

export const PAIRING_KEY_LIFETIME_MS = ENROLLMENT_LIFETIME_MS;

export interface CreatePairingKeyOptions {
  permissions?: string[];
}

/**
 * Create a one-time pairing key (32 random bytes base64url, 10 minutes).
 * Only its verifier is stored, together with the panel-approved
 * permission set. The plaintext is returned exactly once for the
 * `paseo hub connect --api-key` command.
 */
export async function createPairingKey(
  ctx: HubContext,
  options: CreatePairingKeyOptions | string[] = {},
): Promise<{ token: string; expiresAt: number }> {
  const requested = Array.isArray(options) ? options : options.permissions;
  const permissions = [...new Set(requested ?? DEFAULT_ENROLLMENT_PERMISSIONS)];
  const token = base64urlEncode(ctx.randomBytes(32));
  const verifier = await verifierFor(ctx, token);
  const now = ctx.now();
  const expiresAt = now + PAIRING_KEY_LIFETIME_MS;
  ctx.sql.transaction(() => {
    ctx.sql.run("DELETE FROM pairing_keys WHERE expires_at <= ?", now);
    ctx.sql.run(
      "INSERT INTO pairing_keys (id, verifier, permissions, expires_at, created_at) " +
        "VALUES (?, ?, ?, ?, ?)",
      ctx.uuid(),
      verifier,
      JSON.stringify(permissions),
      expiresAt,
      now,
    );
  });
  return { token, expiresAt };
}

/**
 * POST /api/v1/daemons/enrollment-tokens — exchange a panel-issued pairing
 * key (Bearer) for a one-time enrollment token. 201 `{token, expiresAt}`
 * exactly (upstream EnrollmentTokenSchema: token min 32 chars, ISO-8601
 * expiresAt). 401 for a missing/invalid/expired key, 503 when hub secrets
 * are unconfigured, 409 on PUBLIC_URL mismatch (key NOT consumed).
 */
export async function handleIssueEnrollmentToken(
  ctx: HubContext,
  request: Request,
): Promise<Response> {
  const mismatch = publicUrlMismatchResponse(ctx, request);
  if (mismatch !== null) return mismatch;
  if (!pepperConfigured(ctx)) return hubSecretsUnconfigured();
  const apiKey = bearer(request.headers.get("authorization"));
  if (apiKey === undefined || apiKey === "") {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const keyVerifier = await verifierFor(ctx, apiKey);
  const token = base64urlEncode(ctx.randomBytes(32));
  const tokenVerifier = await verifierFor(ctx, token);
  const now = ctx.now();
  const expiresAt = now + ENROLLMENT_LIFETIME_MS;

  type ExchangeOutcome = { kind: "ok" } | { kind: "invalid" };
  const outcome = ctx.sql.transaction((): ExchangeOutcome => {
    const row = ctx.sql.one<{ id: string; permissions: string | null; expires_at: number }>(
      "SELECT id, permissions, expires_at FROM pairing_keys WHERE verifier = ?",
      keyVerifier,
    );
    if (row === undefined) return { kind: "invalid" };
    if (row.expires_at <= now) {
      ctx.sql.run("DELETE FROM pairing_keys WHERE verifier = ?", keyVerifier);
      return { kind: "invalid" };
    }
    const permissions = parseApprovedPermissions(row.permissions);
    // Consume the pairing key and issue the enrollment token atomically.
    ctx.sql.run("DELETE FROM pairing_keys WHERE verifier = ?", keyVerifier);
    ctx.sql.run("DELETE FROM enrollment_tokens WHERE expires_at <= ?", now);
    ctx.sql.run(
      "INSERT INTO enrollment_tokens (id, verifier, permissions, expires_at, created_at) " +
        "VALUES (?, ?, ?, ?, ?)",
      ctx.uuid(),
      tokenVerifier,
      JSON.stringify(permissions),
      expiresAt,
      now,
    );
    return { kind: "ok" };
  });

  if (outcome.kind !== "ok") {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  return Response.json(
    { token, expiresAt: new Date(expiresAt).toISOString() },
    { status: 201 },
  );
}

function daemonSlugConflict(slug: string): Response {
  return Response.json({ error: "daemon_slug_conflict", slug }, { status: 409 });
}

export async function handleEnroll(
  ctx: HubContext,
  request: Request,
): Promise<Response> {
  // Fix 2: a mismatched PUBLIC_URL origin fails 409 before the one-time
  // token is looked up or consumed.
  const mismatch = publicUrlMismatchResponse(ctx, request);
  if (mismatch !== null) return mismatch;
  const token = bearer(request.headers.get("authorization"));
  if (token === undefined) return Response.json({ error: "unauthorized" }, { status: 401 });
  // F2: without a pepper no verifier can be computed safely — refuse with
  // 503 instead of storing/comparing verifiers under an empty key.
  if (!pepperConfigured(ctx)) return hubSecretsUnconfigured();
  const bounded = await readBoundedJson(request);
  if (bounded.kind === "too_large") return payloadTooLarge();
  const input = enrollmentBody.safeParse(bounded.kind === "ok" ? bounded.value : undefined);
  if (!input.success) return Response.json({ error: "invalid enrollment" }, { status: 400 });

  const data = input.data;
  const fallbackSlug = `daemon-${data.daemonId.slice(0, 8)}`;
  const suggestedSlug =
    data.hostname === undefined ? fallbackSlug : slugify(data.hostname, fallbackSlug);
  // F10: the daemon may request a permission set, but enrollment grants
  // only the intersection with the panel-approved set stored on the token.
  const requestedPermissions = enrollmentPermissions(data);
  const credentialVerifier = await verifierFor(ctx, data.credentialVerifier);
  const tokenVerifier = await verifierFor(ctx, token);
  const now = ctx.now();
  const machineId = data.serverId !== "" ? data.serverId : null;
  // F16: an empty idempotency key is stored as NULL and can never replay.
  const idempotencyKey = data.idempotencyKey !== "" ? data.idempotencyKey : null;

  type EnrollOutcome =
    | { kind: "ok"; daemon: DaemonRecord }
    | { kind: "invalid_token" }
    | { kind: "slug_conflict"; slug: string }
    | { kind: "machine_conflict" };

  const outcome = ctx.sql.transaction((): EnrollOutcome => {
    // Idempotent replay (upstream pg.ts enrollDaemon, ~1644-1650): find the
    // daemon by its stored idempotency_key, then require the daemon id, the
    // credential verifier, and the original enrollment-token verifier (kept
    // in meta, mirroring upstream's daemons.enrollment_verifier) to all
    // match — and (F16) the daemon to still be active. No stored key means
    // no replay, ever: a retry after success with a consumed token is 401.
    const existing = getDaemonRow(ctx, data.daemonId);
    if (idempotencyKey !== null) {
      const byKey = ctx.sql.one<DaemonRow>(
        `SELECT ${DAEMON_COLUMNS} FROM daemons WHERE idempotency_key = ?`,
        idempotencyKey,
      );
      if (
        byKey !== undefined &&
        byKey.id === data.daemonId &&
        byKey.status === "active" &&
        byKey.machine_id === machineId &&
        timingSafeEqual(byKey.credential_verifier, credentialVerifier)
      ) {
        const replayToken = ctx.sql.one<{ value: string | null }>(
          "SELECT value FROM meta WHERE key = ?",
          `daemon_enrollment_verifier:${data.daemonId}`,
        );
        if (
          replayToken?.value !== null &&
          replayToken?.value !== undefined &&
          timingSafeEqual(replayToken.value, tokenVerifier)
        ) {
          return { kind: "ok", daemon: rowToDaemon(byKey) };
        }
      }
    }

    const tokenRow = ctx.sql.one<{ verifier: string; expires_at: number; permissions: string | null }>(
      "SELECT verifier, expires_at, permissions FROM enrollment_tokens WHERE verifier = ?",
      tokenVerifier,
    );
    if (tokenRow === undefined || tokenRow.expires_at <= now) {
      return { kind: "invalid_token" };
    }
    const approvedPermissions = parseApprovedPermissions(tokenRow.permissions);
    const permissions = requestedPermissions.filter((permission) =>
      approvedPermissions.includes(permission),
    );

    const slugTaken = (slug: string): boolean =>
      ctx.sql.one<{ id: string }>("SELECT id FROM daemons WHERE slug = ?", slug) !== undefined;
    let slug = suggestedSlug;
    if (slugTaken(slug)) slug = `${suggestedSlug}-${data.daemonId.slice(0, 8)}`;
    if (slugTaken(slug)) return { kind: "slug_conflict", slug };

    if (machineId !== null) {
      const machineRow = ctx.sql.one<{ id: string }>(
        "SELECT id FROM daemons WHERE machine_id = ? AND id != ?",
        machineId,
        data.daemonId,
      );
      if (machineRow !== undefined) return { kind: "machine_conflict" };
    }
    if (existing !== undefined) return { kind: "machine_conflict" };

    // Consume the one-time token in the same transaction as the insert.
    ctx.sql.run("DELETE FROM enrollment_tokens WHERE verifier = ?", tokenVerifier);
    ctx.sql.run(
      "INSERT INTO daemons (id, slug, machine_id, name, hostname, platform, version, permissions, " +
        "credential_verifier, idempotency_key, status, generation, max_concurrent, connected, last_seen_at, created_at) " +
        "VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, 'active', 0, 1, 0, ?, ?)",
      data.daemonId,
      slug,
      machineId,
      data.hostname ?? slug,
      data.hostname ?? null,
      JSON.stringify(permissions),
      credentialVerifier,
      idempotencyKey,
      now,
      now,
    );
    ctx.sql.run(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      `daemon_enrollment_verifier:${data.daemonId}`,
      tokenVerifier,
    );
    audit(ctx, `daemon:${data.daemonId}`, "daemon.enroll", data.daemonId, {
      slug,
      permissions,
    });
    const created = getDaemonRow(ctx, data.daemonId);
    return { kind: "ok", daemon: rowToDaemon(created as DaemonRow) };
  });

  if (outcome.kind === "invalid_token") {
    return Response.json({ error: "invalid enrollment token" }, { status: 401 });
  }
  if (outcome.kind === "slug_conflict") return daemonSlugConflict(outcome.slug);
  if (outcome.kind === "machine_conflict") {
    return Response.json({ error: "daemon_conflict" }, { status: 409 });
  }

  const daemon = outcome.daemon;
  const webSocketUrl = new URL("/api/daemons/socket", ctx.publicUrl || request.url);
  webSocketUrl.protocol = webSocketUrl.protocol === "https:" ? "wss:" : "ws:";
  const response: Record<string, unknown> = {
    daemonId: daemon.id,
    slug: daemon.slug,
    webSocketUrl: webSocketUrl.toString(),
  };
  if (data.permissions === undefined) {
    response["scopes"] = daemon.permissions.includes("hub.execute") ? ["hub.execution.*"] : [];
  } else {
    response["permissions"] = daemon.permissions;
  }
  return Response.json(response);
}

// --- daemon-authenticated PATCH / DELETE ------------------------------------

function daemonIdFromRequest(request: Request, explicit: string | undefined): string {
  if (explicit !== undefined && explicit !== "") return explicit;
  try {
    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
    const last = segments[segments.length - 1];
    return last === undefined ? "" : decodeURIComponent(last);
  } catch {
    return "";
  }
}

async function authenticatedForPath(
  ctx: HubContext,
  request: Request,
  daemonId: string,
): Promise<DaemonRecord | null> {
  // Upstream PATCH/DELETE authenticate by path id + bearer credential (the
  // daemon side sends no x-paseo-daemon-id header on those calls).
  const credential = bearer(request.headers.get("authorization"));
  if (daemonId === "" || credential === undefined) return null;
  return authenticateDaemonById(ctx, daemonId, credential);
}

export async function handleDaemonPatch(
  ctx: HubContext,
  request: Request,
  daemonId?: string,
): Promise<Response>;
export async function handleDaemonPatch(
  ctx: HubContext,
  daemonId: string,
  request: Request,
): Promise<Response>;
export async function handleDaemonPatch(
  ctx: HubContext,
  requestOrDaemonId: Request | string,
  daemonIdOrRequest?: string | Request,
): Promise<Response> {
  const request = (
    typeof daemonIdOrRequest === "object" && daemonIdOrRequest !== null
      ? daemonIdOrRequest
      : requestOrDaemonId
  ) as Request;
  const explicitId =
    typeof requestOrDaemonId === "string"
      ? requestOrDaemonId
      : typeof daemonIdOrRequest === "string"
        ? daemonIdOrRequest
        : undefined;
  const daemonId = daemonIdFromRequest(request, explicitId);
  const daemon = await authenticatedForPath(ctx, request, daemonId);
  if (daemon === null) return Response.json({ error: "unauthorized" }, { status: 401 });
  const bounded = await readBoundedJson(request);
  if (bounded.kind === "too_large") return payloadTooLarge();
  const input = permissionsBody.safeParse(bounded.kind === "ok" ? bounded.value : undefined);
  if (!input.success) return Response.json({ error: "invalid permissions" }, { status: 400 });
  // F10: a daemon may only REMOVE permissions via PATCH — never add beyond
  // its currently granted set. Re-adding hub.execute after removal is a
  // panel-only operation (admin.setDaemonExecute). Intersection with the
  // current set gives exactly the daemon-requested removals.
  const permissions = [...new Set(input.data.permissions)].filter((permission) =>
    daemon.permissions.includes(permission),
  );
  ctx.sql.transaction(() => {
    ctx.sql.run("UPDATE daemons SET permissions = ? WHERE id = ?", JSON.stringify(permissions), daemonId);
    audit(ctx, `daemon:${daemonId}`, "daemon.permissions.update", daemonId, { permissions });
  });
  return Response.json({ permissions });
}

export async function handleDaemonDelete(
  ctx: HubContext,
  request: Request,
  daemonId?: string,
): Promise<Response>;
export async function handleDaemonDelete(
  ctx: HubContext,
  daemonId: string,
  request: Request,
): Promise<Response>;
export async function handleDaemonDelete(
  ctx: HubContext,
  requestOrDaemonId: Request | string,
  daemonIdOrRequest?: string | Request,
): Promise<Response> {
  const request = (
    typeof daemonIdOrRequest === "object" && daemonIdOrRequest !== null
      ? daemonIdOrRequest
      : requestOrDaemonId
  ) as Request;
  const explicitId =
    typeof requestOrDaemonId === "string"
      ? requestOrDaemonId
      : typeof daemonIdOrRequest === "string"
        ? daemonIdOrRequest
        : undefined;
  const daemonId = daemonIdFromRequest(request, explicitId);
  const daemon = await authenticatedForPath(ctx, request, daemonId);
  if (daemon === null) return Response.json({ error: "unauthorized" }, { status: 401 });
  ctx.sql.transaction(() => {
    ctx.sql.run(
      "UPDATE daemons SET status = 'revoked', connected = 0 WHERE id = ?",
      daemonId,
    );
    ctx.sql.run(
      "UPDATE pending_rpcs SET status = 'lost' WHERE daemon_id = ? AND status = 'sent'",
      daemonId,
    );
    audit(ctx, `daemon:${daemonId}`, "daemon.revoke", daemonId, { slug: daemon.slug });
  });
  ctx.sockets.close(daemonId, 4403, "revoked");
  return new Response(null, { status: 204 });
}

/** Aliases. */
export const patchDaemon = handleDaemonPatch;
export const deleteDaemon = handleDaemonDelete;
export const enrollDaemon = handleEnroll;
