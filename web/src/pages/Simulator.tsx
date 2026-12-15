import {
  createEffect,
  createResource,
  createSignal,
  For,
  on,
  Show,
} from "solid-js";
import { useSearchParams } from "@solidjs/router";
import { Play } from "lucide-solid";
import { api } from "../api/client";
import {
  Button,
  Card,
  Checkbox,
  CodeBlock,
  Field,
  Input,
  KeyValue,
  PageHeader,
  Select,
  StatusPill,
  Textarea,
  useToast,
} from "../ui";
import { cellText, errorMessage, paramText, stringifyUnknown, usePageTitle } from "./format";

interface TriggerCard {
  name: string;
  entries: Array<[string, unknown]>;
  matched: boolean | null;
}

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
          ? String(recordEntry["trigger"] ?? recordEntry["name"] ?? recordEntry["id"] ?? `触发器 ${index + 1}`)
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
  const [payloadText, setPayloadText] = createSignal("");
  const [yamlText, setYamlText] = createSignal("");
  const [callAi, setCallAi] = createSignal(false);
  const [receiptId, setReceiptId] = createSignal("");
  const [result, setResult] = createSignal<unknown>(null);
  const [pending, setPending] = createSignal(false);
  const [formError, setFormError] = createSignal<string | null>(null);

  const [githubRes] = createResource(() => api.github());
  const recentReceipts = () => githubRes()?.recentReceipts ?? [];

  const loadReceipt = async (id: string): Promise<boolean> => {
    if (id === "") return false;
    try {
      const receipt = await api.receipt(id);
      setEventName(receipt.eventName);
      setPayloadText(
        typeof receipt.payload === "string"
          ? receipt.payload
          : stringifyUnknown(receipt.payload),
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
    if (event !== "" && eventName() === "") setEventName(event);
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

  return (
    <>
      <PageHeader
        title="模拟器"
        description="粘贴事件名与 JSON payload 直接模拟；也可以从最近回执载入真实 payload 复现。草稿 YAML 临时覆盖生效配置参与模拟，不会保存。"
      />
      <Card title="模拟表单">
        <Show when={formError() !== null}>
          <p class="banner banner-error" role="alert">
            {formError()}
          </p>
        </Show>
        <Field label="事件名（event name）" id="sim-event-name" required>
          <Input
            id="sim-event-name"
            value={eventName()}
            placeholder="github.issue_comment_created"
            onInput={(event) => setEventName(event.currentTarget.value)}
          />
        </Field>
        <Field label="JSON payload" id="sim-payload" required>
          <Textarea
            id="sim-payload"
            rows={12}
            class="mono-area"
            value={payloadText()}
            placeholder='{"action":"created", …}'
            onInput={(event) => setPayloadText(event.currentTarget.value)}
          />
        </Field>
        <Field label="草稿 YAML（可选，不保存）" id="sim-yaml">
          <Textarea
            id="sim-yaml"
            rows={6}
            class="mono-area"
            value={yamlText()}
            onInput={(event) => setYamlText(event.currentTarget.value)}
          />
        </Field>
        <Field label="高级选项">
          <Checkbox checked={callAi()} onChange={setCallAi} label="调用 AI 分类" id="sim-call-ai" />
        </Field>
        <div class="field-row">
          <Field label="或选择最近回执载入" id="sim-receipt-id">
            <Select
              id="sim-receipt-id"
              value={receiptId()}
              onChange={(event) => setReceiptId(event.currentTarget.value)}
            >
              <option value="">（不选择）</option>
              <For each={recentReceipts()}>
                {(receipt) => (
                  <option value={receipt.id}>
                    {receipt.eventName} · {receipt.repositoryFullName ?? "—"} · {receipt.id}
                  </option>
                )}
              </For>
            </Select>
          </Field>
          <div class="field field-auto">
            <Button
              variant="secondary"
              disabled={receiptId() === ""}
              onClick={() => void loadReceipt(receiptId())}
            >
              载入所选回执
            </Button>
          </div>
        </div>
        <p class="muted">
          小贴士：也可以用浏览器地址栏打开 <code>/panel/simulator?receipt_id=&lt;id&gt;</code>{" "}
          直接载入（未匹配页的链接即此形式）。
        </p>
        <Button loading={pending()} disabled={pending()} onClick={() => void run()}>
          <Play size={16} />
          运行模拟
        </Button>
      </Card>

      <Show when={result() !== null}>
        <section class="stack" aria-label="模拟结果">
          <h2 class="section-title">模拟结果</h2>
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
            <CodeBlock code={stringifyUnknown(result())} title="模拟结果 JSON" wrap />
          </details>
        </section>
      </Show>
    </>
  );
}
