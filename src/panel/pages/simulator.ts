import { html, raw } from "../html";
import type { PanelPageContext, PanelHandlerResult } from "../services";
import { panelResult } from "../services";
import { escapePreText, formField, formFieldTrimmed, htmlResponse, seg } from "./shared";

// 模拟器 `/panel/simulator` (design §8): paste an event name + JSON payload
// (or load a recent receipt), optionally supply draft YAML, optionally call
// AI; the result is shown as pretty JSON plus a per-trigger table when the
// service returns one.

interface ReceiptSummaryRow {
  id: string;
  event_name: string;
  repository_full_name: string | null;
  received_at: number;
}

interface ReceiptRow {
  id: string;
  event_name: string;
  payload: string;
}

function loadReceipt(pc: PanelPageContext, receiptId: string): ReceiptRow | undefined {
  if (receiptId === "") return undefined;
  return pc.ctx.sql.one<ReceiptRow>(
    "SELECT id, event_name, payload FROM receipts WHERE id = ?",
    receiptId,
  );
}

function prefillFromQuery(pc: PanelPageContext): { eventName: string; payloadText: string } {
  const receiptId = pc.url.searchParams.get("receipt_id") ?? pc.url.searchParams.get("receiptId") ?? "";
  const receipt = loadReceipt(pc, receiptId);
  if (receipt !== undefined) {
    let pretty = receipt.payload;
    try {
      pretty = JSON.stringify(JSON.parse(receipt.payload) as unknown, null, 2);
    } catch {
      pretty = receipt.payload;
    }
    return { eventName: receipt.event_name, payloadText: pretty };
  }
  return {
    eventName: pc.url.searchParams.get("event") ?? pc.url.searchParams.get("event_name") ?? "",
    payloadText: pc.url.searchParams.get("payload") ?? "",
  };
}

function simulatorFormHtml(
  pc: PanelPageContext,
  state: { eventName: string; payloadText: string; yamlText: string; callAi: boolean },
): string {
  const recent = pc.ctx.sql.all<ReceiptSummaryRow>(
    "SELECT id, event_name, repository_full_name, received_at FROM receipts ORDER BY received_at DESC LIMIT 20",
  );
  const options = recent.map((row) =>
    html`<option value="${row.id}">${row.event_name} · ${row.repository_full_name ?? "—"} · ${row.id}</option>`,
  ).join("");
  return html`
    <h1>模拟器</h1>
    <p class="muted">粘贴事件名与 JSON payload 直接模拟；也可以从下方选择一条真实回执把它的 payload 载入。草稿 YAML 会临时覆盖生效配置参与模拟，不会保存。可选择是否真的调用 AI 分类。</p>
    <form method="post" action="/panel/simulator">
      <div class="field">
        <label for="event_name">事件名（event name）</label>
        <input type="text" id="event_name" name="event_name" value="${state.eventName}" style="width:100%" placeholder="github.issue_comment_created">
      </div>
      <div class="field">
        <label for="payload">JSON payload</label>
        <textarea id="payload" name="payload" rows="14" spellcheck="false" placeholder='{"action":"created", ...}'>${state.payloadText}</textarea>
      </div>
      <div class="field">
        <label for="yaml">草稿 YAML（可选，不保存）</label>
        <textarea id="yaml" name="yaml" rows="8" spellcheck="false">${state.yamlText}</textarea>
      </div>
      <div class="field">
        <label><input type="checkbox" name="call_ai" value="1" ${state.callAi ? "checked" : ""}> 调用 AI</label>
      </div>
      <div class="field">
        <label for="receipt_id">或选择最近回执载入（payload 为空时直接运行模拟即可载入所选回执）</label>
        <select id="receipt_id" name="receipt_id"><option value="">（不选择）</option>${raw(options)}</select>
      </div>
      <p class="muted">小贴士：也可以用浏览器地址栏打开 <code>/panel/simulator?receipt_id=&lt;id&gt;</code> 直接载入（未匹配页的链接即此形式）。</p>
      <button type="submit">运行模拟</button>
    </form>
  `;
}

function stringifyCell(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

function perTriggerTable(result: unknown): string {
  if (result === null || typeof result !== "object") return "";
  const record = result as Record<string, unknown>;
  const candidate = record["perTrigger"] ?? record["per_trigger"];
  if (candidate === undefined) return "";

  let entries: Record<string, unknown>[];
  if (Array.isArray(candidate)) {
    entries = candidate.map((entry) =>
      entry !== null && typeof entry === "object" && !Array.isArray(entry)
        ? (entry as Record<string, unknown>)
        : { value: entry },
    );
  } else if (candidate !== null && typeof candidate === "object") {
    entries = Object.entries(candidate as Record<string, unknown>).map(([name, value]) => {
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        return { trigger: name, ...(value as Record<string, unknown>) };
      }
      return { trigger: name, value };
    });
  } else {
    return "";
  }
  if (entries.length === 0) return "";

  const keys: string[] = [];
  for (const entry of entries) {
    for (const key of Object.keys(entry)) {
      if (!keys.includes(key)) keys.push(key);
    }
  }
  const header = html`<tr>${raw(keys.map((key) => html`<th>${key}</th>`).join(""))}</tr>`;
  const rows = entries.map((entry) =>
    html`<tr>${raw(keys.map((key) => html`<td>${stringifyCell(entry[key])}</td>`).join(""))}</tr>`,
  ).join("");
  return html`<h2>每个触发器的结果</h2><table><thead>${raw(header)}</thead><tbody>${raw(rows)}</tbody></table>`;
}

export function handleSimulatorGet(pc: PanelPageContext): PanelHandlerResult {
  const prefill = prefillFromQuery(pc);
  const body = simulatorFormHtml(pc, {
    eventName: prefill.eventName,
    payloadText: prefill.payloadText,
    yamlText: "",
    callAi: false,
  });
  return panelResult(htmlResponse(pc, "模拟器", "simulator", body));
}

export async function handleSimulatorPost(pc: PanelPageContext): Promise<PanelHandlerResult> {
  const receiptId = formFieldTrimmed(pc, "receipt_id", "receiptId");
  let eventName = formFieldTrimmed(pc, "event_name", "eventName", "event");
  let payloadText = formField(pc, "payload", "payload_json", "json");
  const yamlText = formField(pc, "yaml", "draft_yaml", "draftYaml", "config_yaml");
  const callAiRaw = formField(pc, "call_ai", "callAi", "callAI");
  const callAi = callAiRaw !== "" && callAiRaw !== "0" && callAiRaw.toLowerCase() !== "false";

  // Picking a receipt loads its payload when the textarea is empty (or the
  // event name is empty and the receipt supplies it).
  if (receiptId !== "") {
    const receipt = loadReceipt(pc, receiptId);
    if (receipt !== undefined) {
      if (payloadText.trim() === "") payloadText = receipt.payload;
      if (eventName === "") eventName = receipt.event_name;
    }
  }

  const renderWithError = (message: string): PanelHandlerResult => {
    const body = html`<div class="flash error">${message}</div>
      ${raw(simulatorFormHtml(pc, { eventName, payloadText, yamlText, callAi }))}`;
    return panelResult(htmlResponse(pc, "模拟器", "simulator", body));
  };

  if (eventName === "") return renderWithError("事件名不能为空");
  if (payloadText.trim() === "") return renderWithError("JSON payload 不能为空");

  let payload: unknown;
  try {
    payload = JSON.parse(payloadText) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "JSON 解析失败";
    return renderWithError(`JSON payload 解析失败：${detail}`);
  }

  let result: unknown;
  try {
    result = await pc.services.simulate({
      eventName,
      payload,
      ...(yamlText.trim() !== "" ? { yaml: yamlText } : {}),
      callAi,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "模拟失败";
    return renderWithError(`模拟失败：${detail}`);
  }

  const pretty = JSON.stringify(result, null, 2) ?? String(result);
  const body = html`
    ${raw(simulatorFormHtml(pc, { eventName, payloadText, yamlText, callAi }))}
    <h2>模拟结果</h2>
    <pre>${raw(escapePreText(pretty))}</pre>
    ${raw(perTriggerTable(result))}
    <p class="muted">回执选择入口：<a href="/panel/simulator?receipt_id=${seg(receiptId)}">按所选回执载入</a></p>
  `;
  return panelResult(htmlResponse(pc, "模拟器", "simulator", body));
}
