import { createEffect, createResource, createSignal, For, on, Show } from "solid-js";
import { useSearchParams } from "@solidjs/router";
import { Play } from "lucide-solid";
import { api } from "../api/client";
import {
  Button,
  Card,
  Checkbox,
  CodeBlock,
  DropReasonPill,
  Field,
  Input,
  KeyValue,
  PageHeader,
  Select,
  StatusPill,
  useToast,
  YamlEditor,
} from "../ui";
import { cellText, errorMessage, paramText, stringifyUnknown, usePageTitle } from "./format";

interface TriggerCard {
  name: string;
  entries: Array<[string, unknown]>;
  matched: boolean | null;
}

/** Semantic events (mirrors src/github/classification.ts). */
export const SEMANTIC_EVENTS = [
  "github.issue_created",
  "github.pull_request_created",
  "github.pull_request_ready_for_review",
  "github.pull_request_synchronized",
  "github.issue_comment_created",
  "github.pull_request_comment_created",
  "github.issue_label_added",
  "github.pull_request_label_added",
  "github.pull_request_ci_failed",
] as const;

const CUSTOM_EVENT = "__custom__";

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** Extract per-trigger results from a simulate() result of unknown shape. */
export function extractTriggers(result: unknown): TriggerCard[] | null {
  const record = asRecord(result);
  if (record === null) return null;
  const candidate = record["perTrigger"] ?? record["per_trigger"] ?? record["triggers"];
  if (candidate === undefined) return null;

  const toCard = (name: string, value: unknown): TriggerCard => {
    const entry = asRecord(value);
    if (entry === null) {
      return { name, entries: [["value", value]], matched: null };
    }
    const matchedRaw = entry["matched"];
    const matched = typeof matchedRaw === "boolean" ? matchedRaw : null;
    return { name, entries: Object.entries(entry), matched };
  };

  if (Array.isArray(candidate)) {
    if (candidate.length === 0) return null;
    return candidate.map((entry, index) => {
      const recordEntry = asRecord(entry);
      const name =
        recordEntry !== null
          ? String(
              recordEntry["trigger"] ??
                recordEntry["name"] ??
                recordEntry["id"] ??
                `触发器 ${index + 1}`,
            )
          : `触发器 ${index + 1}`;
      return toCard(name, entry);
    });
  }

  const mapEntry = asRecord(candidate);
  if (mapEntry === null) return null;
  const entries = Object.entries(mapEntry);
  if (entries.length === 0) return null;
  return entries.map(([name, value]) => toCard(name, value));
}

export function SimulatorPage() {
  usePageTitle("模拟器");
  const toast = useToast();
  const [searchParams] = useSearchParams();

  const [eventName, setEventName] = createSignal("");
  const [eventMode, setEventMode] = createSignal("");
  const [payloadText, setPayloadText] = createSignal("");
  const [yamlText, setYamlText] = createSignal("");
  const [callAi, setCallAi] = createSignal(false);
  const [receiptId, setReceiptId] = createSignal("");
  const [result, setResult] = createSignal<unknown>(null);
  const [pending, setPending] = createSignal(false);
  const [formError, setFormError] = createSignal<string | null>(null);

  const [receiptsRes] = createResource(() => api.receipts());
  const recentReceipts = () => receiptsRes()?.receipts ?? [];

  /** Set the event name and sync the select: known semantic events select
   * themselves, anything else switches to the custom text input. */
  const applyEventName = (name: string) => {
    setEventName(name);
    setEventMode(
      (SEMANTIC_EVENTS as readonly string[]).includes(name)
        ? name
        : name === ""
          ? ""
          : CUSTOM_EVENT,
    );
  };

  const loadReceipt = async (id: string): Promise<boolean> => {
    if (id === "") return false;
    try {
      const receipt = await api.receipt(id);
      applyEventName(receipt.eventName);
      setPayloadText(
        typeof receipt.payload === "string" ? receipt.payload : stringifyUnknown(receipt.payload),
      );
      setReceiptId(id);
      toast.success("已载入回执 payload");
      return true;
    } catch (error) {
      toast.error(`回执载入失败：${errorMessage(error)}`);
      return false;
    }
  };

  // /simulator?receipt_id=<id> (from 未匹配 page) and ?event=&payload= prefill.
  createEffect(
    on(
      () => paramText(searchParams.receipt_id) || paramText(searchParams.receiptId),
      (id) => {
        if (id !== "") void loadReceipt(id);
      },
    ),
  );
  createEffect(() => {
    const event = paramText(searchParams.event) || paramText(searchParams.event_name);
    const payload = paramText(searchParams.payload);
    if (event !== "" && eventName() === "") applyEventName(event);
    if (payload !== "" && payloadText() === "") setPayloadText(payload);
  });

  const run = async () => {
    setFormError(null);
    let name = eventName().trim();
    let text = payloadText();

    // Picking a receipt loads its payload when the textarea is empty.
    if (text.trim() === "" && receiptId() !== "") {
      const loaded = await loadReceipt(receiptId());
      if (!loaded) return;
      name = eventName().trim();
      text = payloadText();
    }

    if (name === "") {
      setFormError("事件名不能为空");
      return;
    }
    if (text.trim() === "") {
      setFormError("JSON payload 不能为空");
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(text) as unknown;
    } catch (error) {
      const detail = error instanceof Error ? error.message : "JSON 解析失败";
      setFormError(`JSON payload 解析失败：${detail}`);
      return;
    }

    setPending(true);
    try {
      const response = await api.simulate({
        eventName: name,
        payload,
        ...(yamlText().trim() !== "" ? { yaml: yamlText() } : {}),
        callAi: callAi(),
      });
      setResult(response.result);
      toast.success("模拟完成");
    } catch (error) {
      setFormError(`模拟失败：${errorMessage(error)}`);
    } finally {
      setPending(false);
    }
  };

  const triggers = () => {
    const current = result();
    return current === null ? null : extractTriggers(current);
  };

  const dropReason = () => {
    const record = asRecord(result());
    const value = record?.["dropReason"];
    return typeof value === "string" && value.length > 0 ? value : null;
  };

  return (
    <>
      <PageHeader
        title="模拟器"
        description="用事件与 JSON 内容模拟触发，可选草稿 YAML 覆盖配置参与模拟。"
      />
      <Card title="模拟表单">
        <Show when={formError() !== null}>
          <p class="banner banner-error" role="alert">
            {formError()}
          </p>
        </Show>
        <div class="filter-bar">
          <div class="filter-repo">
            <Field label="从最近回执载入" id="sim-receipt-id">
              <Select
                id="sim-receipt-id"
                value={receiptId()}
                onChange={(event) => setReceiptId(event.currentTarget.value)}
              >
                <option value="">（不选择）</option>
                <For each={recentReceipts()}>
                  {(receipt) => (
                    <option value={receipt.id}>
                      {receipt.eventName} · {receipt.repositoryFullName ?? "—"}
                    </option>
                  )}
                </For>
              </Select>
            </Field>
          </div>
          <div class="filter-actions">
            <Button
              variant="secondary"
              disabled={receiptId() === ""}
              onClick={() => void loadReceipt(receiptId())}
            >
              载入
            </Button>
          </div>
        </div>
        <Field label="事件名" id="sim-event-name" required>
          <Select
            id="sim-event-name"
            value={eventMode()}
            ariaLabel="事件名"
            onChange={(event) => {
              const mode = event.currentTarget.value;
              setEventMode(mode);
              if (mode === CUSTOM_EVENT) {
                setEventName("");
              } else {
                setEventName(mode);
              }
            }}
          >
            <option value="" disabled={eventMode() !== ""}>
              请选择事件
            </option>
            <For each={SEMANTIC_EVENTS}>{(name) => <option value={name}>{name}</option>}</For>
            <option value={CUSTOM_EVENT}>自定义…</option>
          </Select>
        </Field>
        <Show when={eventMode() === CUSTOM_EVENT}>
          <Field label="自定义事件名" id="sim-event-custom" required>
            <Input
              id="sim-event-custom"
              value={eventName()}
              placeholder="github.issue_comment_created"
              ariaLabel="自定义事件名"
              onInput={(event) => setEventName(event.currentTarget.value)}
            />
          </Field>
        </Show>
        <Field label="事件内容（JSON）" id="sim-payload" required>
          <YamlEditor
            id="sim-payload"
            lang="json"
            rows={12}
            value={payloadText()}
            placeholder='{"action":"created", …}'
            ariaLabel="事件内容（JSON）"
            onInput={setPayloadText}
          />
        </Field>
        <Field label="草稿 YAML（可选，不保存）" id="sim-yaml">
          <YamlEditor
            id="sim-yaml"
            rows={6}
            compact
            value={yamlText()}
            ariaLabel="草稿 YAML"
            onInput={setYamlText}
          />
        </Field>
        <Field label="高级选项">
          <Checkbox checked={callAi()} onChange={setCallAi} label="调用 AI 分类" id="sim-call-ai" />
        </Field>
        <Button loading={pending()} disabled={pending()} onClick={() => void run()}>
          <Play size={16} />
          运行模拟
        </Button>
      </Card>

      <Show when={result() !== null}>
        <section class="stack" aria-label="模拟结果">
          <h2 class="section-title">模拟结果</h2>
          <Show when={dropReason() !== null}>
            <p class="banner banner-warning">
              事件会在匹配前丢弃：
              <DropReasonPill value={dropReason()!} />
            </p>
          </Show>
          <Show
            when={triggers() !== null}
            fallback={<p class="muted">结果中没有逐触发器明细，请查看下方原始 JSON。</p>}
          >
            <div class="trigger-grid">
              <For each={triggers() ?? []}>
                {(card) => (
                  <Card title={card.name}>
                    <div class="stack">
                      <Show when={card.matched !== null}>
                        <span>
                          <StatusPill value={card.matched === true ? "matched" : "not_matched"} />
                        </span>
                      </Show>
                      <KeyValue
                        items={card.entries.map(([key, value]) => ({
                          label: key,
                          value: cellText(value),
                        }))}
                      />
                    </div>
                  </Card>
                )}
              </For>
            </div>
          </Show>
          <details class="raw-json">
            <summary>原始 JSON</summary>
            <CodeBlock code={stringifyUnknown(result())} title="模拟结果 JSON" lang="json" wrap />
          </details>
        </section>
      </Show>
    </>
  );
}
