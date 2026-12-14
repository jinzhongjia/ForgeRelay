import { html, raw } from "../html";
import type { PanelPageContext, PanelHandlerResult } from "../services";
import { panelResult } from "../services";
import { formatTime, htmlResponse, seg } from "./shared";

// 未匹配 `/panel/inbox` (design §8): dropped receipts with their drop reason,
// each linking into the simulator prefilled with that receipt.

interface DroppedReceiptRow {
  id: string;
  event_name: string;
  action: string | null;
  repository_full_name: string | null;
  sender_login: string | null;
  drop_reason: string | null;
  received_at: number;
  processed_at: number | null;
}

export function handleInbox(pc: PanelPageContext): PanelHandlerResult {
  const rows = pc.ctx.sql.all<DroppedReceiptRow>(
    "SELECT id, event_name, action, repository_full_name, sender_login, drop_reason, received_at, processed_at " +
      "FROM receipts WHERE status = 'dropped' ORDER BY received_at DESC LIMIT 100",
  );
  const bodyRows = rows.map((row) =>
    html`<tr>
      <td>${row.event_name}${row.action !== null ? ` (${row.action})` : ""}</td>
      <td>${row.drop_reason ?? "—"}</td>
      <td>${row.sender_login ?? "—"}</td>
      <td>${row.repository_full_name ?? "—"}</td>
      <td>${formatTime(row.received_at)}</td>
      <td><a href="/panel/simulator?receipt_id=${seg(row.id)}">在模拟器中打开</a></td>
    </tr>`,
  ).join("");

  const body = html`
    <h1>未匹配</h1>
    <p class="muted">被丢弃（dropped）的回执及丢弃原因。点击链接会在模拟器中载入该回执的 payload，方便复现匹配问题。</p>
    <table>
      <thead><tr><th>事件</th><th>丢弃原因</th><th>发送者</th><th>仓库</th><th>接收时间</th><th>操作</th></tr></thead>
      <tbody>${raw(bodyRows === "" ? `<tr><td colspan="6" class="muted">暂无被丢弃的回执</td></tr>` : bodyRows)}</tbody>
    </table>
  `;
  return panelResult(htmlResponse(pc, "未匹配", "inbox", body));
}
