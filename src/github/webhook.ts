import { hmacSha256Hex, sha256Hex, timingSafeEqual } from "../security/crypto";
import { isRecord } from "./events";

/**
 * GitHub webhook verification, ported to WebCrypto from the verification path of upstream
 * `.reference/hub/src/triggers/github/webhook.ts` (+ `readBoundedRequestBody` in
 * `.reference/hub/src/http/request-body.ts`). No `node:*`, no Node globals.
 *
 * Order of checks (fail-closed, authentication before parsing):
 *   503 secret missing/empty → 401 signature header missing → 413 bounded body read
 *   (declared length or stream exceeds `maxBytes`; the stream is cancelled, never fully
 *   buffered) → 401 signature mismatch (constant-time) → 400 required headers missing
 *   → 415 content type is not `application/json` → 400 body is not a JSON object.
 *
 * Deviations from upstream, per the T1 brief / design §1, §4.2:
 * - 415 for a non-`application/json` content type (upstream's generic webhook source
 *   accepted `+json`; the GitHub endpoint here accepts `application/json` only).
 * - Empty secret is treated like a missing secret (503), not just `undefined`.
 * - The result is a discriminated union instead of `Response`s, and the parsed payload is
 *   returned unvalidated beyond "is a JSON object" — normalization lives in `events.ts`.
 */

export const MAX_WEBHOOK_BYTES = 1_048_576;
const MAX_HEADER_LENGTH = 128;

export type WebhookVerification =
  | {
      ok: true;
      deliveryId: string;
      eventName: string;
      /** Raw `X-Hub-Signature-256` header value (`sha256=<hex>`). */
      signature: string;
      /** SHA-256 hex of the signature header string (receipts.signature_hash). */
      signatureHash: string;
      body: string;
      payload: unknown;
    }
  | {
      ok: false;
      status: 400 | 401 | 413 | 415 | 503;
      reason: string;
    };

type WebhookRejection = Extract<WebhookVerification, { ok: false }>;

function reject(status: WebhookRejection["status"], reason: string): WebhookRejection {
  return { ok: false, status, reason };
}

/** Verify `sha256=<hmac>` against the raw body. Async because WebCrypto is async. */
export async function verifySignature(
  secret: string,
  payload: string | Uint8Array,
  signature: string,
): Promise<boolean> {
  const expected = "sha256=" + (await hmacSha256Hex(secret, payload));
  return timingSafeEqual(expected, signature);
}

/** SHA-256 hex of a signature header value. Async because WebCrypto is async. */
export async function hashWebhookSignature(signature: string): Promise<string> {
  return sha256Hex(signature);
}

export async function verifyGitHubWebhook(
  request: Request,
  secret: string | undefined,
  maxBytes = MAX_WEBHOOK_BYTES,
): Promise<WebhookVerification> {
  // Fail closed: without a secret there is nothing to verify signatures against.
  if (secret === undefined || secret.length === 0) {
    return reject(503, "webhook_secret_unconfigured");
  }

  const signature = request.headers.get("X-Hub-Signature-256") ?? undefined;
  if (signature === undefined) {
    return reject(401, "signature_header_missing");
  }

  const captured = await readBoundedBody(request, maxBytes);
  if (captured.kind === "too_large") {
    return reject(413, "payload_too_large");
  }
  const bodyBytes = captured.bytes;

  if (!(await verifySignature(secret, bodyBytes, signature))) {
    return reject(401, "signature_verification_failed");
  }

  const eventName = request.headers.get("X-GitHub-Event") ?? undefined;
  const deliveryId = request.headers.get("X-GitHub-Delivery") ?? undefined;
  if (
    eventName === undefined ||
    deliveryId === undefined ||
    eventName.length > MAX_HEADER_LENGTH ||
    deliveryId.length > MAX_HEADER_LENGTH ||
    eventName.length === 0 ||
    deliveryId.length === 0
  ) {
    return reject(400, "required_headers_missing");
  }

  if (!isJsonContentType(request.headers.get("content-type"))) {
    return reject(415, "unsupported_content_type");
  }

  let body: string;
  let payload: unknown;
  try {
    body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bodyBytes);
    payload = JSON.parse(body) as unknown;
  } catch {
    return reject(400, "invalid_json");
  }

  if (!isRecord(payload)) {
    return reject(400, "invalid_payload");
  }

  return {
    ok: true,
    deliveryId,
    eventName,
    signature,
    signatureHash: await hashWebhookSignature(signature),
    body,
    payload,
  };
}

function isJsonContentType(contentType: string | null): boolean {
  if (contentType === null) return false;
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

/**
 * Bounded body read (upstream `readBoundedRequestBody`): reject from the declared
 * `content-length` without reading, and stop/cancel the stream as soon as the running
 * total exceeds `maxBytes` — an oversized body is never fully buffered.
 */
async function readBoundedBody(
  request: Request,
  maxBytes: number,
): Promise<{ kind: "ok"; bytes: Uint8Array } | { kind: "too_large" }> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null && /^\d+$/u.test(declaredLength)) {
    const bytes = Number(declaredLength);
    if (Number.isSafeInteger(bytes) && bytes > maxBytes) {
      await request.body?.cancel().catch(() => undefined);
      return { kind: "too_large" };
    }
  }
  if (request.body === null) return { kind: "ok", bytes: new Uint8Array() };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    byteLength += chunk.value.byteLength;
    if (byteLength > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { kind: "too_large" };
    }
    chunks.push(chunk.value);
  }
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: "ok", bytes };
}
