import { bytesToHex, sha256Bytes, sha256HexSync } from "../security/crypto";

// Deterministic execution id (implementation plan §7), ported from upstream
// `.reference/hub/src/daemons/lifecycle.ts` `durableExecutionId` (~1805-1826):
// SHA-256 over a domain-separated tuple, first 16 bytes formatted as a
// UUID-v5-style string (version/variant bits forced). WebCrypto makes this
// async; callers must compute ids before opening a sql.transaction.

const encoder = new TextEncoder();

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Synchronous variant (pure-JS SHA-256) so a scheduled accept transaction
 * can derive execution ids without awaiting inside SQLite transactions.
 * Produces exactly the same id as the WebCrypto async variant.
 */
export function executionIdForSync(
  runId: string,
  configVersion: number | string,
  triggerName: string,
  stepRunId: string,
): string {
  const hex = sha256HexSync(
    `paseo-durable-execution-v1\0${runId}\0${String(configVersion)}\0${triggerName}\0${stepRunId ?? ""}`,
  );
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const out = bytesToHex(bytes);
  return `${out.slice(0, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}-${out.slice(16, 20)}-${out.slice(20)}`;
}

export async function executionIdFor(
  runId: string,
  configVersion: number | string,
  triggerName: string,
  stepRunId: string,
): Promise<string> {
  const digest = await sha256Bytes(
    concatBytes([
      encoder.encode("paseo-durable-execution-v1\0"),
      encoder.encode(runId),
      encoder.encode("\0"),
      encoder.encode(String(configVersion)),
      encoder.encode("\0"),
      encoder.encode(triggerName),
      encoder.encode("\0"),
      encoder.encode(stepRunId ?? ""),
    ]),
  );
  const bytes = digest.subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface ExecutionIdIntent {
  triggerRunId: string;
  configurationRevisionId: number | string;
  triggerName: string;
  workflowStepRunId?: string;
}

/** Upstream-shaped alias accepting an intent object. */
export async function durableExecutionId(intent: ExecutionIdIntent): Promise<string> {
  return executionIdFor(
    intent.triggerRunId,
    intent.configurationRevisionId,
    intent.triggerName,
    intent.workflowStepRunId ?? "",
  );
}
