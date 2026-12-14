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
// daemon-submitted credentialVerifier verbatim (bare SHA-256 of the
// credential). ForgeRelay stores HMAC-SHA256(pepper, submittedValue) and
// authenticates by comparing HMAC(pepper, bearer) — and, for daemons that
// submit the upstream sha256(credential) verifier, HMAC(pepper, that
// verifier) — against the stored value, in constant time either way.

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
  "status, generation, max_concurrent, connected, last_seen_at, created_at";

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

async function verifierFor(ctx: HubContext, value: string): Promise<string> {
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
  // Daemon submitted the raw credential: stored = HMAC(pepper, credential).
  const direct = await verifierFor(ctx, bearerCredential);
  if (timingSafeEqual(direct, expectedVerifier)) return true;
  // Upstream daemons submit sha256(credential) (base64url) as the verifier:
  // stored = HMAC(pepper, that verifier), recomputed here from the bearer.
  const upstreamVerifier = base64urlEncode(await sha256Bytes(bearerCredential));
  const viaUpstream = await verifierFor(ctx, upstreamVerifier);
  return timingSafeEqual(viaUpstream, expectedVerifier);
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

/**
 * Create a one-time enrollment token (32 random bytes, 10 minute lifetime).
 * Only its verifier is stored; the plaintext is returned exactly once.
 */
export async function createEnrollmentToken(
  ctx: HubContext,
): Promise<{ token: string; expiresAt: number }> {
  const token = base64urlEncode(ctx.randomBytes(32));
  const verifier = await verifierFor(ctx, token);
  const now = ctx.now();
  const expiresAt = now + ENROLLMENT_LIFETIME_MS;
  ctx.sql.transaction(() => {
    ctx.sql.run("DELETE FROM enrollment_tokens WHERE expires_at <= ?", now);
    ctx.sql.run(
      "INSERT INTO enrollment_tokens (id, verifier, expires_at, created_at) VALUES (?, ?, ?, ?)",
      ctx.uuid(),
      verifier,
      expiresAt,
      now,
    );
  });
  return { token, expiresAt };
}

// --- enrollment handler -----------------------------------------------------

const enrollmentBody = z
  .object({
    daemonId: z.uuid(),
    idempotencyKey: z.string(),
    hostname: z.string().trim().min(1).max(253).optional(),
    serverId: z.string(),
    daemonPublicKey: z.string().optional(),
    credentialVerifier: z.string().optional(),
    credential: z.string().optional(),
    permissions: z.array(z.string().min(1)).optional(),
    scopes: z.array(z.literal("hub.execution.*")).max(1).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.permissions !== undefined && value.scopes !== undefined) {
      context.addIssue({ code: "custom", message: "Use permissions or legacy scopes, not both" });
    }
    if (value.credentialVerifier === undefined && value.credential === undefined) {
      context.addIssue({
        code: "custom",
        message: "credentialVerifier is required",
      });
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

async function parsedJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

function daemonSlugConflict(slug: string): Response {
  return Response.json({ error: "daemon_slug_conflict", slug }, { status: 409 });
}

export async function handleEnroll(
  ctx: HubContext,
  request: Request,
): Promise<Response> {
  const token = bearer(request.headers.get("authorization"));
  if (token === undefined) return Response.json({ error: "unauthorized" }, { status: 401 });
  const input = enrollmentBody.safeParse(await parsedJson(request));
  if (!input.success) return Response.json({ error: "invalid enrollment" }, { status: 400 });

  const data = input.data;
  const submitted = data.credential ?? data.credentialVerifier ?? "";
  const fallbackSlug = `daemon-${data.daemonId.slice(0, 8)}`;
  const suggestedSlug =
    data.hostname === undefined ? fallbackSlug : slugify(data.hostname, fallbackSlug);
  const permissions = enrollmentPermissions(data);
  const credentialVerifier = await verifierFor(ctx, submitted);
  const tokenVerifier = await verifierFor(ctx, token);
  const now = ctx.now();
  const machineId = data.serverId !== "" ? data.serverId : null;

  type EnrollOutcome =
    | { kind: "ok"; daemon: DaemonRecord }
    | { kind: "invalid_token" }
    | { kind: "slug_conflict"; slug: string }
    | { kind: "machine_conflict" };

  const outcome = ctx.sql.transaction((): EnrollOutcome => {
    // Idempotent replay (upstream pg enrollDaemon): the same daemon retrying
    // after its first success — the token is already consumed — gets its
    // existing record back when identity, credential verifier, and the
    // original enrollment-token verifier (kept in meta, mirroring upstream's
    // daemons.enrollment_verifier) all match.
    const existing = getDaemonRow(ctx, data.daemonId);
    if (
      existing !== undefined &&
      existing.machine_id === machineId &&
      timingSafeEqual(existing.credential_verifier, credentialVerifier)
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
        return { kind: "ok", daemon: rowToDaemon(existing) };
      }
      if (replayToken === undefined) {
        // Daemon row seeded without a stored enrollment verifier: fall back
        // to the identity + credential match above.
        return { kind: "ok", daemon: rowToDaemon(existing) };
      }
    }

    const tokenRow = ctx.sql.one<{ verifier: string; expires_at: number }>(
      "SELECT verifier, expires_at FROM enrollment_tokens WHERE verifier = ?",
      tokenVerifier,
    );
    if (tokenRow === undefined || tokenRow.expires_at <= now) {
      return { kind: "invalid_token" };
    }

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
        "credential_verifier, status, generation, max_concurrent, connected, last_seen_at, created_at) " +
        "VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, 'active', 0, 1, 0, ?, ?)",
      data.daemonId,
      slug,
      machineId,
      data.hostname ?? slug,
      data.hostname ?? null,
      JSON.stringify(permissions),
      credentialVerifier,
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
  const input = permissionsBody.safeParse(await parsedJson(request));
  if (!input.success) return Response.json({ error: "invalid permissions" }, { status: 400 });
  const permissions = [...new Set(input.data.permissions)];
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
