import { z } from "zod";
import { parseJsonSafe } from "../pages/shared";
import { BODY_LIMIT_CONFIG, jsonResponse, notFound, parseWith, type PanelApiContext } from "./http";
import { getReceiptDetail } from "./queries";
import type { ReceiptDetailResponse } from "./types";

// Simulator (§3): dry-run an event (optionally against draft YAML), and
// load a stored receipt's payload to prefill the editor. Simulating is
// read-only — like the HTML handler, it writes no audit row.

const simulateSchema = z.strictObject({
  eventName: z.string().min(1).max(200),
  payload: z.unknown(),
  yaml: z.string().max(BODY_LIMIT_CONFIG).optional(),
  callAi: z.boolean(),
});

export async function handleSimulate(ac: PanelApiContext, rawBody: unknown): Promise<Response> {
  const input = parseWith(simulateSchema, rawBody);
  const result = await ac.services.simulate({
    eventName: input.eventName,
    payload: input.payload,
    ...(input.yaml !== undefined && input.yaml.trim() !== "" ? { yaml: input.yaml } : {}),
    callAi: input.callAi,
  });
  return jsonResponse({ result });
}

export function handleGetReceipt(ac: PanelApiContext, receiptId: string): Response {
  const receipt = getReceiptDetail(ac.ctx.sql, receiptId);
  if (receipt === undefined) throw notFound("receipt not found");
  const body: ReceiptDetailResponse = {
    id: receipt.id,
    eventName: receipt.event_name,
    action: receipt.action,
    repositoryFullName: receipt.repository_full_name,
    senderLogin: receipt.sender_login,
    status: receipt.status,
    receivedAt: receipt.received_at,
    payload: parseJsonSafe(receipt.payload, receipt.payload),
  };
  return jsonResponse(body);
}
