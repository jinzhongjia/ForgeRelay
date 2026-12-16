import type { HubContext } from "./context";
import { isRecord } from "../github/events";

export { replayReceipt } from "./process";

// Webhook ingest (design §2.3/§9 I2/I3, plan §7): claim the receipt and
// register pending work in ONE sql.transaction, with no network calls, so a
// crash before commit simply leaves GitHub to redeliver (reconciliation
// covers the rest). A UNIQUE conflict on delivery_id or signature_hash is a
// duplicate delivery: return it without touching anything.

export interface IngestInput {
  deliveryId: string;
  eventName: string;
  signatureHash?: string | null;
  payload: unknown;
  /** Raw body, used only when `payload` is absent. */
  body?: string;
}

export interface IngestResult {
  status: "accepted" | "duplicate";
}

/** Alias matching the plan §1 name (`hub.ingest`). */
export type VerifiedWebhook = IngestInput;

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function nestedRecord(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const child = value[key];
  return isRecord(child) ? child : undefined;
}

function resolvePayload(input: IngestInput): {
  text: string;
  object: Record<string, unknown> | undefined;
} {
  let obj: Record<string, unknown> | undefined;
  let text: string;
  if (typeof input.payload === "string") {
    text = input.payload;
    try {
      const parsed: unknown = JSON.parse(text);
      obj = isRecord(parsed) ? parsed : undefined;
    } catch {
      obj = undefined;
    }
  } else if (input.payload !== undefined && input.payload !== null) {
    obj = isRecord(input.payload) ? input.payload : undefined;
    text = JSON.stringify(input.payload);
  } else if (input.body !== undefined) {
    text = input.body;
    try {
      const parsed: unknown = JSON.parse(text);
      obj = isRecord(parsed) ? parsed : undefined;
    } catch {
      obj = undefined;
    }
  } else {
    text = JSON.stringify(input.payload ?? null);
    obj = undefined;
  }
  return { text, object: obj };
}

export function ingest(ctx: HubContext, verified: IngestInput): IngestResult {
  const now = ctx.now();
  const receiptId = ctx.uuid();
  const { text: payloadText, object: payload } = resolvePayload(verified);
  const signatureHash =
    verified.signatureHash !== undefined &&
    verified.signatureHash !== null &&
    verified.signatureHash.length > 0
      ? verified.signatureHash
      : null;

  const installationId = numberOrNull(nestedRecord(payload, "installation")?.["id"]);
  const repository = nestedRecord(payload, "repository");
  const repositoryId = numberOrNull(repository?.["id"]);
  const repositoryFullName = stringOrNull(repository?.["full_name"]);
  const senderLogin = stringOrNull(nestedRecord(payload, "sender")?.["login"]);
  const action = stringOrNull(payload?.["action"]);

  return ctx.sql.transaction((): IngestResult => {
    const existing =
      signatureHash !== null
        ? ctx.sql.one<{ id: string }>(
            "SELECT id FROM receipts WHERE delivery_id = ? OR signature_hash = ? LIMIT 1",
            verified.deliveryId,
            signatureHash,
          )
        : ctx.sql.one<{ id: string }>(
            "SELECT id FROM receipts WHERE delivery_id = ? LIMIT 1",
            verified.deliveryId,
          );
    if (existing !== undefined) {
      return { status: "duplicate" };
    }

    ctx.sql.run(
      "INSERT INTO receipts (id, delivery_id, signature_hash, event_name, action, " +
        "installation_id, repository_id, repository_full_name, sender_login, payload, status, received_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?)",
      receiptId,
      verified.deliveryId,
      signatureHash,
      verified.eventName,
      action,
      installationId,
      repositoryId,
      repositoryFullName,
      senderLogin,
      payloadText,
      now,
    );
    ctx.sql.run(
      "INSERT INTO pending_work (receipt_id, available_at, attempts, last_error) " +
        "VALUES (?, ?, 0, NULL) ON CONFLICT(receipt_id) DO NOTHING",
      receiptId,
      now,
    );
    return { status: "accepted" };
  });
}
