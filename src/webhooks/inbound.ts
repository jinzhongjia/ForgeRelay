import { z } from "zod";
import type { HubContext } from "../hub/context";
import { audit } from "../hub/audit";
import { checkRateLimit, clientIp } from "../auth/ratelimit";
import { getActiveConfig, getProject } from "../config/store";
import { WEBHOOK_RECEIVED_EVENT, type CompiledTrigger } from "../config/compile";
import type { JsonPrimitive } from "../github/invocation";
import { base64urlEncode, hmacSha256Hex, sha256Hex, timingSafeEqual } from "../security/crypto";

// Inbound webhook triggers (`webhook.received`, upstream hub 0.12 PR
// #223/#241): `POST /webhooks/:endpointId` with `Authorization: Bearer
// <secret>` starts a run of one configured trigger. Every endpoint belongs to
// exactly one (project, trigger) and has its own secret.
//
// Security model (docs/security/threat-model.md S-WH-*):
//  - The secret is `frwh_` + 32 random bytes (base64url). Only the verifier
//    HMAC-SHA256(pepper, domain || secret) is stored; the plaintext is
//    returned exactly once by create/rotate and never logged/audited.
//  - Authentication compares verifiers in constant time. Unknown endpoint,
//    missing/malformed header and wrong secret are indistinguishable: the
//    same 401 body, and an unknown endpoint still pays one HMAC against a
//    dummy verifier. Only AFTER authentication may the caller learn that
//    the endpoint is disabled (403) or its trigger is gone (409).
//  - Per-IP limit (DO rate_limits table) runs BEFORE authentication to
//    bound online guessing; the per-endpoint limit runs after it, inside
//    the accept transaction, so nobody without the secret can burn an
//    endpoint's quota.
//  - Idempotency-Key: (endpoint, key) -> pre-assigned run id, written in
//    the SAME transaction as the receipt + pending_work rows. A repeat with
//    the same body returns the same run id (200, nothing new written); a
//    repeat with a different body is a 409. Without a key every accepted
//    request gets a fresh random key (a new run).
//  - The accepted body becomes a receipt (event_name `webhook.received`)
//    and flows through the existing pending_work → processReceipt →
//    accept/route/dispatch pipeline (see src/webhooks/process.ts), so
//    crashes/retries reuse the GitHub path's at-most-once machinery.

export const WEBHOOK_SECRET_PREFIX = "frwh_";
export const WEBHOOK_SECRET_BYTES = 32;
export const WEBHOOK_ENDPOINT_PREFIX = "whk_";
export const WEBHOOK_ENDPOINT_BYTES = 16;
/** Max raw request body (bytes). Larger bodies are a 413. */
export const WEBHOOK_MAX_BODY_BYTES = 64 * 1024;
/** Accepted requests per endpoint per window. */
export const WEBHOOK_ENDPOINT_RATE_LIMIT = 60;
/** Requests (any outcome) per client IP per window, checked pre-auth. */
export const WEBHOOK_IP_RATE_LIMIT = 120;
export const WEBHOOK_RATE_WINDOW_MS = 60_000;
export const IDEMPOTENCY_KEY_MAX_LENGTH = 255;

const SECRET_DOMAIN = "forge-webhook-secret-v1\0";
/** Verifier compared against when the endpoint does not exist (timing parity). */
const DUMMY_VERIFIER = "0".repeat(64);
const IDEMPOTENCY_KEY = /^[\x21-\x7e]+$/u;
const ENDPOINT_ID = /^whk_[A-Za-z0-9_-]{16,64}$/u;

// ---------------------------------------------------------------------------
// Secrets and ids
// ---------------------------------------------------------------------------

export function generateWebhookSecret(randomBytes: (n: number) => Uint8Array): string {
  return WEBHOOK_SECRET_PREFIX + base64urlEncode(randomBytes(WEBHOOK_SECRET_BYTES));
}

export function generateEndpointId(randomBytes: (n: number) => Uint8Array): string {
  return WEBHOOK_ENDPOINT_PREFIX + base64urlEncode(randomBytes(WEBHOOK_ENDPOINT_BYTES));
}

/** The stored verifier: HMAC-SHA256(pepper, domain || secret), hex. */
export async function hashWebhookSecret(pepper: string, secret: string): Promise<string> {
  return hmacSha256Hex(pepper, SECRET_DOMAIN + secret);
}

/** Bearer token from an Authorization header, or null when absent/malformed. */
export function bearerToken(header: string | null): string | null {
  if (header === null) return null;
  const match = /^Bearer[ ]+(\S+)\s*$/u.exec(header);
  return match === null ? null : match[1]!;
}

// ---------------------------------------------------------------------------
// Endpoint rows
// ---------------------------------------------------------------------------

export interface WebhookEndpointRow {
  endpoint_id: string;
  project_id: string;
  trigger_name: string;
  secret_hash: string;
  enabled: number;
  rate_window_start: number;
  rate_window_count: number;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
}

/** Public view of an endpoint — never includes the verifier. */
export interface WebhookEndpointView {
  endpointId: string;
  projectId: string;
  repo: string | null;
  triggerName: string;
  enabled: boolean;
  /** True when the active config still has this trigger as webhook.received. */
  triggerActive: boolean;
  url: string;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export function webhookUrl(publicUrl: string, endpointId: string): string {
  return `${publicUrl}/webhooks/${encodeURIComponent(endpointId)}`;
}

function getEndpointRow(ctx: HubContext, endpointId: string): WebhookEndpointRow | undefined {
  return ctx.sql.one<WebhookEndpointRow>(
    "SELECT endpoint_id, project_id, trigger_name, secret_hash, enabled, rate_window_start, " +
      "rate_window_count, last_used_at, created_at, updated_at FROM trigger_webhooks WHERE endpoint_id = ?",
    endpointId,
  );
}

/** The active-config trigger for an endpoint, when it is still a webhook trigger. */
export function activeWebhookTrigger(
  ctx: HubContext,
  projectId: string,
  triggerName: string,
): { version: number; trigger: CompiledTrigger; repo: string } | undefined {
  const active = getActiveConfig(ctx.sql, projectId);
  if (active === undefined) return undefined;
  const trigger = active.config.triggers.find((candidate) => candidate.name === triggerName);
  if (trigger === undefined || trigger.on !== WEBHOOK_RECEIVED_EVENT) return undefined;
  return { version: active.version, trigger, repo: active.config.repo };
}

function toView(ctx: HubContext, row: WebhookEndpointRow): WebhookEndpointView {
  const project = getProject(ctx.sql, row.project_id);
  return {
    endpointId: row.endpoint_id,
    projectId: row.project_id,
    repo: project?.repo ?? null,
    triggerName: row.trigger_name,
    enabled: row.enabled === 1,
    triggerActive: activeWebhookTrigger(ctx, row.project_id, row.trigger_name) !== undefined,
    url: webhookUrl(ctx.publicUrl, row.endpoint_id),
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface WebhookTriggerCandidate {
  projectId: string;
  repo: string;
  triggerName: string;
  endpointId: string | null;
}

export function listWebhookEndpoints(ctx: HubContext): WebhookEndpointView[] {
  return ctx.sql
    .all<WebhookEndpointRow>(
      "SELECT endpoint_id, project_id, trigger_name, secret_hash, enabled, rate_window_start, " +
        "rate_window_count, last_used_at, created_at, updated_at FROM trigger_webhooks " +
        "ORDER BY project_id ASC, trigger_name ASC",
    )
    .map((row) => toView(ctx, row));
}

/** Every webhook.received trigger in an active config, with its endpoint id if any. */
export function listWebhookTriggers(ctx: HubContext): WebhookTriggerCandidate[] {
  const projects = ctx.sql.all<{ id: string }>(
    "SELECT id FROM projects WHERE active_version IS NOT NULL ORDER BY repo_full_name ASC",
  );
  const out: WebhookTriggerCandidate[] = [];
  for (const { id } of projects) {
    const active = getActiveConfig(ctx.sql, id);
    if (active === undefined) continue;
    for (const trigger of active.config.triggers) {
      if (trigger.on !== WEBHOOK_RECEIVED_EVENT) continue;
      const row = ctx.sql.one<{ endpoint_id: string }>(
        "SELECT endpoint_id FROM trigger_webhooks WHERE project_id = ? AND trigger_name = ?",
        id,
        trigger.name,
      );
      out.push({
        projectId: id,
        repo: active.config.repo,
        triggerName: trigger.name,
        endpointId: row?.endpoint_id ?? null,
      });
    }
  }
  return out;
}

export type WebhookAdminError =
  "pepper_unconfigured" | "trigger_not_found" | "endpoint_exists" | "endpoint_not_found";

export type WebhookSecretResult =
  | { ok: true; endpoint: WebhookEndpointView; secret: string }
  | { ok: false; error: WebhookAdminError };

/**
 * Create the endpoint for a webhook.received trigger. The returned `secret`
 * is the ONLY time the plaintext exists outside the caller's hands.
 */
export async function createWebhookEndpoint(
  ctx: HubContext,
  input: { projectId: string; triggerName: string; actor: string },
): Promise<WebhookSecretResult> {
  if (ctx.secrets.pepper === "") return { ok: false, error: "pepper_unconfigured" };
  if (activeWebhookTrigger(ctx, input.projectId, input.triggerName) === undefined) {
    return { ok: false, error: "trigger_not_found" };
  }
  const endpointId = generateEndpointId(ctx.randomBytes);
  const secret = generateWebhookSecret(ctx.randomBytes);
  const secretHash = await hashWebhookSecret(ctx.secrets.pepper, secret);
  const now = ctx.now();
  const created = ctx.sql.transaction((): boolean => {
    const result = ctx.sql.run(
      "INSERT INTO trigger_webhooks (endpoint_id, project_id, trigger_name, secret_hash, enabled, " +
        "rate_window_start, rate_window_count, last_used_at, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, 1, 0, 0, NULL, ?, ?) ON CONFLICT DO NOTHING",
      endpointId,
      input.projectId,
      input.triggerName,
      secretHash,
      now,
      now,
    );
    if (result.changes === 0) return false;
    audit(ctx, input.actor, "webhook.endpoint_created", endpointId, {
      projectId: input.projectId,
      trigger: input.triggerName,
    });
    return true;
  });
  if (!created) return { ok: false, error: "endpoint_exists" };
  const row = getEndpointRow(ctx, endpointId)!;
  return { ok: true, endpoint: toView(ctx, row), secret };
}

/** Replace the secret; the old one stops authenticating immediately. */
export async function rotateWebhookSecret(
  ctx: HubContext,
  endpointId: string,
  actor: string,
): Promise<WebhookSecretResult> {
  if (ctx.secrets.pepper === "") return { ok: false, error: "pepper_unconfigured" };
  if (getEndpointRow(ctx, endpointId) === undefined) {
    return { ok: false, error: "endpoint_not_found" };
  }
  const secret = generateWebhookSecret(ctx.randomBytes);
  const secretHash = await hashWebhookSecret(ctx.secrets.pepper, secret);
  const now = ctx.now();
  const rotated = ctx.sql.transaction((): boolean => {
    const result = ctx.sql.run(
      "UPDATE trigger_webhooks SET secret_hash = ?, updated_at = ? WHERE endpoint_id = ?",
      secretHash,
      now,
      endpointId,
    );
    if (result.changes === 0) return false;
    audit(ctx, actor, "webhook.secret_rotated", endpointId, null);
    return true;
  });
  if (!rotated) return { ok: false, error: "endpoint_not_found" };
  return { ok: true, endpoint: toView(ctx, getEndpointRow(ctx, endpointId)!), secret };
}

export function setWebhookEnabled(
  ctx: HubContext,
  endpointId: string,
  enabled: boolean,
  actor: string,
): WebhookEndpointView | undefined {
  return ctx.sql.transaction((): WebhookEndpointView | undefined => {
    const result = ctx.sql.run(
      "UPDATE trigger_webhooks SET enabled = ?, updated_at = ? WHERE endpoint_id = ?",
      enabled ? 1 : 0,
      ctx.now(),
      endpointId,
    );
    if (result.changes === 0) return undefined;
    audit(
      ctx,
      actor,
      enabled ? "webhook.endpoint_enabled" : "webhook.endpoint_disabled",
      endpointId,
      null,
    );
    return toView(ctx, getEndpointRow(ctx, endpointId)!);
  });
}

/** Delete an endpoint (its URL/secret stop working). Ledger rows are kept for audit. */
export function deleteWebhookEndpoint(ctx: HubContext, endpointId: string, actor: string): boolean {
  return ctx.sql.transaction((): boolean => {
    const result = ctx.sql.run("DELETE FROM trigger_webhooks WHERE endpoint_id = ?", endpointId);
    if (result.changes === 0) return false;
    audit(ctx, actor, "webhook.endpoint_deleted", endpointId, null);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Request body format
// ---------------------------------------------------------------------------

const PrimitiveSchema = z.union([z.string(), z.number().finite(), z.boolean()]);

/**
 * The request body (Content-Type application/json, ≤ 64 KiB; an empty body
 * means `{}`):
 *   prompt   → `${{ paseo.prompt }}` (and trigger_runs.prompt)
 *   title    → `${{ event.title }}`
 *   inputs   → validated against the trigger's declared inputs
 *              (type/choices/required/default, routing.input candidates)
 *   context  → `${{ paseo.context }}`: a string verbatim, any other JSON
 *              value pretty-printed
 * Unknown top-level keys are rejected so typos fail loudly.
 */
export const WebhookBodySchema = z.strictObject({
  prompt: z.string().optional(),
  title: z.string().max(1024).optional(),
  inputs: z.record(z.string(), PrimitiveSchema).optional(),
  context: z.unknown().optional(),
});

export type WebhookBody = z.infer<typeof WebhookBodySchema>;

/** What the receipt carries to src/webhooks/process.ts. */
export interface WebhookReceiptPayload {
  source: "webhook";
  endpointId: string;
  projectId: string;
  triggerName: string;
  runId: string;
  prompt: string;
  title: string;
  inputs: Record<string, JsonPrimitive>;
  contextText: string;
}

export type BodyParseResult =
  | { ok: true; body: WebhookBody }
  | {
      ok: false;
      status: 400 | 415;
      error: string;
      issues?: Array<{ path: (string | number)[]; message: string }>;
    };

export function parseWebhookBody(contentType: string | null, text: string): BodyParseResult {
  if (text.trim() === "") return { ok: true, body: {} };
  const mediaType = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  if (mediaType !== "application/json") {
    return { ok: false, status: 415, error: "unsupported_media_type" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, status: 400, error: "invalid_json" };
  }
  const result = WebhookBodySchema.safeParse(parsed);
  if (!result.success) {
    return {
      ok: false,
      status: 400,
      error: "invalid_body",
      issues: result.error.issues.map((issue) => ({
        path: issue.path.map((part) => (typeof part === "number" ? part : String(part))),
        message: issue.message,
      })),
    };
  }
  return { ok: true, body: result.data };
}

export function contextTextFor(context: unknown): string {
  if (context === undefined || context === null) return "";
  if (typeof context === "string") return context;
  return JSON.stringify(context, null, 2);
}

export type InputsResult =
  | { ok: true; inputs: Record<string, JsonPrimitive> }
  | { ok: false; error: string; inputName: string };

/**
 * Validate body inputs against the trigger: unknown names, wrong types and
 * values outside `choices` are rejected; defaults fill gaps; required
 * inputs must be present. `routing.input` accepts only routing candidates.
 */
export function resolveWebhookInputs(
  trigger: CompiledTrigger,
  raw: Readonly<Record<string, JsonPrimitive>> | undefined,
): InputsResult {
  const provided = raw ?? {};
  const out: Record<string, JsonPrimitive> = {};
  const routingInput = trigger.routing?.input;
  for (const [name, value] of Object.entries(provided)) {
    if (name === routingInput) {
      if (typeof value !== "string" || !trigger.routing!.candidates.includes(value)) {
        return { ok: false, error: "invalid_choice", inputName: name };
      }
      out[name] = value;
      continue;
    }
    const definition = trigger.inputs[name];
    if (definition === undefined) return { ok: false, error: "unknown_input", inputName: name };
    if (value === null || typeof value !== definition.type) {
      return { ok: false, error: "invalid_type", inputName: name };
    }
    if (
      definition.choices !== undefined &&
      !definition.choices.some((choice) => choice === value)
    ) {
      return { ok: false, error: "invalid_choice", inputName: name };
    }
    out[name] = value;
  }
  for (const [name, definition] of Object.entries(trigger.inputs)) {
    if (out[name] !== undefined) continue;
    if (definition.default !== undefined) {
      out[name] = definition.default;
    } else if (definition.required) {
      return { ok: false, error: "missing_required", inputName: name };
    }
  }
  if (trigger.filters?.inputs !== undefined) {
    for (const [name, expected] of Object.entries(trigger.filters.inputs)) {
      if (out[name] !== expected) return { ok: false, error: "filtered_out", inputName: name };
    }
  }
  return { ok: true, inputs: out };
}

// ---------------------------------------------------------------------------
// Accept decision (pure; mirrored by formal/tla/InboundWebhook.tla)
// ---------------------------------------------------------------------------

export interface RateWindow {
  start: number;
  count: number;
}

/** Fixed-window step: the new window and whether this hit is over the limit. */
export function stepRateWindow(
  window: RateWindow,
  nowMs: number,
  limit: number,
  windowMs: number,
): { window: RateWindow; limited: boolean } {
  if (nowMs - window.start >= windowMs || nowMs < window.start) {
    return { window: { start: nowMs, count: 1 }, limited: limit < 1 };
  }
  if (window.count >= limit) return { window, limited: true };
  return { window: { start: window.start, count: window.count + 1 }, limited: false };
}

// ---------------------------------------------------------------------------
// HTTP handler
// ---------------------------------------------------------------------------

function json(body: unknown, status: number, headers?: Record<string, string>): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store", ...(headers ?? {}) },
  });
}

const UNAUTHORIZED_BODY = { ok: false, error: "unauthorized" } as const;

function unauthorized(): Response {
  return json(UNAUTHORIZED_BODY, 401, { "www-authenticate": 'Bearer realm="forge-webhook"' });
}

class BodyTooLarge extends Error {}

async function readBoundedText(request: Request, limit: number): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) throw new BodyTooLarge();
  const body = request.body;
  if (body === null) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value !== undefined) {
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new BodyTooLarge();
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
  }
  chunks.push(decoder.decode());
  return chunks.join("");
}

type AcceptOutcome =
  | { kind: "accepted"; runId: string; receiptId: string }
  | { kind: "duplicate"; runId: string }
  | { kind: "key_conflict" }
  | { kind: "rate_limited"; retryAfterSeconds: number }
  | { kind: "gone" };

/**
 * `POST /webhooks/:endpointId`. Order (fail closed, authenticate before
 * reading the body): 405 → 503 (no pepper) → 429 per-IP → 401 auth →
 * 403 disabled → 409 trigger gone → 413/415/400 body → 422 inputs →
 * 400 Idempotency-Key → [one transaction] duplicate 200 / 409 key reuse /
 * 429 per-endpoint / 202 accepted.
 */
export async function handleInboundWebhook(
  ctx: HubContext,
  request: Request,
  endpointIdRaw: string,
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return json({ ok: false, error: "method_not_allowed" }, 405, { allow: "POST" });
  }
  if (ctx.secrets.pepper === "") {
    return json({ ok: false, error: "hub_secrets_unconfigured" }, 503);
  }

  const ip = clientIp(request);
  const ipLimit = checkRateLimit(
    ctx.sql,
    `webhook-ip:${ip}`,
    WEBHOOK_IP_RATE_LIMIT,
    WEBHOOK_RATE_WINDOW_MS,
    ctx.now(),
  );
  if (ipLimit.limited) {
    return json({ ok: false, error: "rate_limited" }, 429, {
      "retry-after": String(ipLimit.retryAfterSeconds),
    });
  }

  // Authentication: every failure mode below is the same 401.
  const presented = bearerToken(request.headers.get("authorization"));
  const endpointId = ENDPOINT_ID.test(endpointIdRaw) ? endpointIdRaw : null;
  const row = endpointId === null ? undefined : getEndpointRow(ctx, endpointId);
  const presentedHash = await hashWebhookSecret(ctx.secrets.pepper, presented ?? "");
  const verified = timingSafeEqual(presentedHash, row?.secret_hash ?? DUMMY_VERIFIER);
  if (row === undefined || presented === null || !verified) {
    ctx.log("info", "webhook.auth_failed", { endpointKnown: row !== undefined, ip });
    return unauthorized();
  }

  if (row.enabled !== 1) {
    return json({ ok: false, error: "endpoint_disabled" }, 403);
  }
  const target = activeWebhookTrigger(ctx, row.project_id, row.trigger_name);
  if (target === undefined) {
    return json({ ok: false, error: "trigger_unavailable" }, 409);
  }

  let text: string;
  try {
    text = await readBoundedText(request, WEBHOOK_MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      return json({ ok: false, error: "payload_too_large", maxBytes: WEBHOOK_MAX_BODY_BYTES }, 413);
    }
    return json({ ok: false, error: "invalid_body" }, 400);
  }
  const parsed = parseWebhookBody(request.headers.get("content-type"), text);
  if (!parsed.ok) {
    return json(
      {
        ok: false,
        error: parsed.error,
        ...(parsed.issues !== undefined ? { issues: parsed.issues } : {}),
      },
      parsed.status,
    );
  }
  const inputs = resolveWebhookInputs(target.trigger, parsed.body.inputs);
  if (!inputs.ok) {
    return json({ ok: false, error: inputs.error, input: inputs.inputName }, 422);
  }

  const keyHeader = request.headers.get("idempotency-key");
  let idempotencyKey: string;
  if (keyHeader === null) {
    idempotencyKey = `auto:${ctx.uuid()}`;
  } else {
    const trimmed = keyHeader.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > IDEMPOTENCY_KEY_MAX_LENGTH ||
      !IDEMPOTENCY_KEY.test(trimmed) ||
      trimmed.startsWith("auto:")
    ) {
      return json({ ok: false, error: "invalid_idempotency_key" }, 400);
    }
    idempotencyKey = trimmed;
  }

  const requestHash = await sha256Hex(text);
  const runId = ctx.uuid();
  const receiptId = ctx.uuid();
  const payload: WebhookReceiptPayload = {
    source: "webhook",
    endpointId: row.endpoint_id,
    projectId: row.project_id,
    triggerName: row.trigger_name,
    runId,
    prompt: parsed.body.prompt ?? "",
    title: parsed.body.title ?? "",
    inputs: inputs.inputs,
    contextText: contextTextFor(parsed.body.context),
  };

  // One synchronous transaction: nothing can interleave between the
  // idempotency lookup, the endpoint re-check, the rate-limit step and the
  // inserts (the DO serializes, and there is no await in here).
  const outcome = ctx.sql.transaction((): AcceptOutcome => {
    const now = ctx.now();
    // Re-read the endpoint BEFORE the idempotency ledger: a duplicate must
    // not bypass a rotate/disable/delete that committed while this request
    // awaited the body or a hash.
    const current = getEndpointRow(ctx, row.endpoint_id);
    if (current === undefined || current.enabled !== 1 || current.secret_hash !== row.secret_hash) {
      return { kind: "gone" };
    }
    const existing = ctx.sql.one<{ run_id: string; request_hash: string }>(
      "SELECT run_id, request_hash FROM webhook_requests WHERE endpoint_id = ? AND idempotency_key = ?",
      row.endpoint_id,
      idempotencyKey,
    );
    if (existing !== undefined) {
      return existing.request_hash === requestHash
        ? { kind: "duplicate", runId: existing.run_id }
        : { kind: "key_conflict" };
    }
    const step = stepRateWindow(
      { start: current.rate_window_start, count: current.rate_window_count },
      now,
      WEBHOOK_ENDPOINT_RATE_LIMIT,
      WEBHOOK_RATE_WINDOW_MS,
    );
    ctx.sql.run(
      "UPDATE trigger_webhooks SET rate_window_start = ?, rate_window_count = ? WHERE endpoint_id = ?",
      step.window.start,
      step.window.count,
      row.endpoint_id,
    );
    if (step.limited) {
      return {
        kind: "rate_limited",
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((step.window.start + WEBHOOK_RATE_WINDOW_MS - now) / 1000),
        ),
      };
    }
    ctx.sql.run(
      "INSERT INTO receipts (id, delivery_id, signature_hash, event_name, action, installation_id, " +
        "repository_id, repository_full_name, sender_login, payload, status, received_at) " +
        "VALUES (?, ?, NULL, ?, NULL, NULL, NULL, ?, ?, ?, 'received', ?)",
      receiptId,
      `webhook:${row.endpoint_id}:${receiptId}`,
      WEBHOOK_RECEIVED_EVENT,
      target.repo,
      "webhook",
      JSON.stringify(payload),
      now,
    );
    ctx.sql.run(
      "INSERT INTO pending_work (receipt_id, available_at, attempts, last_error) VALUES (?, ?, 0, NULL)",
      receiptId,
      now,
    );
    ctx.sql.run(
      "INSERT INTO webhook_requests (endpoint_id, idempotency_key, request_hash, run_id, receipt_id, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?)",
      row.endpoint_id,
      idempotencyKey,
      requestHash,
      runId,
      receiptId,
      now,
    );
    ctx.sql.run(
      "UPDATE trigger_webhooks SET last_used_at = ? WHERE endpoint_id = ?",
      now,
      row.endpoint_id,
    );
    audit(ctx, `webhook:${row.endpoint_id}`, "webhook.received", runId, {
      projectId: row.project_id,
      trigger: row.trigger_name,
      receiptId,
      ip,
    });
    return { kind: "accepted", runId, receiptId };
  });

  switch (outcome.kind) {
    case "accepted":
      ctx.log("info", "webhook.accepted", {
        endpointId: row.endpoint_id,
        runId: outcome.runId,
        receiptId: outcome.receiptId,
      });
      return json({ ok: true, status: "accepted", runId: outcome.runId }, 202);
    case "duplicate":
      return json({ ok: true, status: "duplicate", runId: outcome.runId }, 200, {
        "idempotent-replayed": "true",
      });
    case "key_conflict":
      return json({ ok: false, error: "idempotency_key_reused" }, 409);
    case "rate_limited":
      return json({ ok: false, error: "rate_limited" }, 429, {
        "retry-after": String(outcome.retryAfterSeconds),
      });
    case "gone":
      return unauthorized();
  }
}
