import { jsonResponse, type PanelApiContext } from "./http";
import { encodeCursor, parsePagination } from "./pagination";
import { listDroppedReceipts } from "./queries";
import type { InboxResponse } from "./types";

// Inbox (§3): dropped receipts, cursor-paginated (50/page, cap 100),
// newest first — the same rows the unmatched page lists.

export function handleListInbox(ac: PanelApiContext): Response {
  const { limit, cursor } = parsePagination(ac.url);
  const rows = listDroppedReceipts(ac.ctx.sql, limit + 1, cursor);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > limit && last !== undefined
      ? encodeCursor({ at: last.received_at, id: last.id })
      : null;
  const body: InboxResponse = {
    receipts: page.map((row) => ({
      id: row.id,
      eventName: row.event_name,
      action: row.action,
      repositoryFullName: row.repository_full_name,
      senderLogin: row.sender_login,
      dropReason: row.drop_reason,
      receivedAt: row.received_at,
      processedAt: row.processed_at,
    })),
    nextCursor,
  };
  return jsonResponse(body);
}
