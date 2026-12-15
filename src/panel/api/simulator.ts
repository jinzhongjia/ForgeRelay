import { z } from "zod";
import { parseJsonSafe } from "./shared";
import { BODY_LIMIT_CONFIG, jsonResponse, notFound, parseWith, type PanelApiContext } from "./http";
import { encodeCursor, parsePagination } from "./pagination";
import { getReceiptDetail, listRecentReceiptsPage } from "./queries";
import type { ReceiptDetailResponse, ReceiptsResponse } from "./types";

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

/**
 * Paginated recent receipts (`GET /panel/api/receipts?cursor=`), newest
 * first — backs the simulator's receipt picker (previously it reused the
 * GitHub page's 20-row recentReceipts slice).
 */
export function handleListReceipts(ac: PanelApiContext): Response {
  const { limit, cursor } = parsePagination(ac.url);
  const rows = listRecentReceiptsPage(ac.ctx.sql, limit + 1, cursor);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > limit && last !== undefined
      ? encodeCursor({ at: last.received_at, id: last.id })
      : null;
  const body: ReceiptsResponse = {
    receipts: page.map((row) => ({
      id: row.id,
      deliveryId: row.delivery_id,
      eventName: row.event_name,
      action: row.action,
      repositoryFullName: row.repository_full_name,
      senderLogin: row.sender_login,
      status: row.status,
      dropReason: row.drop_reason,
      receivedAt: row.received_at,
    })),
    nextCursor,
  };
  return jsonResponse(body);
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
