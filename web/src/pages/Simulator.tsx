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
import { useI18n, type TranslationKey } from "../i18n";
import type { MessageParams } from "../../../src/i18n/core/messages";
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

type ReasonTranslator = (entry: Record<string, unknown>, fallback: string) => string;

function invocationRejectionText(
  invocation: unknown,
  t: (key: TranslationKey, params?: MessageParams) => string,
): string | null {
  const invocationRecord = asRecord(invocation);
  const rejection = asRecord(invocationRecord?.["rejection"]);
  if (rejection === null) return null;
  const code = rejection["code"];
  const inputName = typeof rejection["inputName"] === "string" ? rejection["inputName"] : "";
  const expectedType =
    typeof rejection["expectedType"] === "string" ? rejection["expectedType"] : "";
  switch (code) {
    case "invalid_choice":
      return t("simulator.invocation.invalidChoice", { inputName });
    case "invalid_type":
      return t("simulator.invocation.invalidType", { inputName, expectedType });
    case "duplicate_input":
      return t("simulator.invocation.duplicateInput", { inputName });
    case "missing_required":
      return t("simulator.invocation.missingRequired", { inputName });
    case "invalid_default_type":
      return t("simulator.invocation.invalidDefaultType", { inputName, expectedType });
    case "invalid_default_choice":
      return t("simulator.invocation.invalidDefaultChoice", { inputName });
    default:
      return null;
  }
}

/** Localize the additive structured simulator reason while keeping unknown future reasons raw. */
export function simulatorReasonText(
  entry: Record<string, unknown>,
  t: ReturnType<typeof useI18n>["t"],
): string {
  const fallback = typeof entry["reason"] === "string" ? entry["reason"] : "";
  const params = asRecord(entry["reasonParams"]);
  switch (entry["reasonCode"]) {
    case "event_type_mismatch":
      return t("simulator.reason.eventTypeMismatch", {
        triggerOn: String(params?.["triggerOn"] ?? ""),
      });
    case "filters_do_not_match":
      return t("simulator.reason.filtersDoNotMatch");
    case "dropped_before_matching":
      return t("simulator.reason.droppedBeforeMatching", {
        reason: String(params?.["reason"] ?? ""),
      });
    case "input_filters_do_not_match":
      return t("simulator.reason.inputFiltersDoNotMatch");
    case "matched":
      return t("simulator.reason.matched");
    case "invocation_rejected": {
      const detail =
        invocationRejectionText(entry["invocation"], t) ??
        fallback.replace(/^invocation rejected: /u, "");
      return t("simulator.reason.invocationRejected", { reason: detail });
    }
    default:
      return fallback;
  }
}

/** Extract per-trigger results from a simulate() result of unknown shape. */
export function extractTriggers(
  result: unknown,
  fallbackTriggerName: (index: number) => string,
  translateReason?: ReasonTranslator,
): TriggerCard[] | null {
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
    const entries = Object.entries(entry)
      .filter(([key]) => key !== "reasonCode" && key !== "reasonParams")
      .map(([key, value]): [string, unknown] =>
        key === "reason" && translateReason !== undefined
          ? [key, translateReason(entry, String(value ?? ""))]
          : [key, value],
      );
    return { name, entries, matched };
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
                fallbackTriggerName(index + 1),
            )
          : fallbackTriggerName(index + 1);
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
  const { t } = useI18n();
  usePageTitle(() => t("simulator.title"));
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
      toast.success(t("simulator.receiptLoaded"));
      return true;
    } catch (error) {
      toast.error(
        t("simulator.receiptLoadFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
      return false;
    }
  };

  // /simulator?receipt_id=<id> (from the unmatched page) and ?event=&payload= prefill.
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
      setFormError(t("simulator.eventRequired"));
      return;
    }
    if (text.trim() === "") {
      setFormError(t("simulator.payloadRequired"));
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(text) as unknown;
    } catch (error) {
      const detail = error instanceof Error ? error.message : t("simulator.payloadParseFallback");
      setFormError(t("simulator.payloadParseFailed", { message: detail }));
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
      toast.success(t("simulator.simulationDone"));
    } catch (error) {
      setFormError(
        t("simulator.runFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
    } finally {
      setPending(false);
    }
  };

  const triggers = () => {
    const current = result();
    return current === null
      ? null
      : extractTriggers(
          current,
          (index) => t("simulator.triggerFallback", { index }),
          (entry) => simulatorReasonText(entry, t),
        );
  };

  const dropReason = () => {
    const record = asRecord(result());
    const value = record?.["dropReason"];
    return typeof value === "string" && value.length > 0 ? value : null;
  };

  return (
    <>
      <PageHeader title={t("simulator.title")} description={t("simulator.description")} />
      <Card title={t("simulator.form")}>
        <Show when={formError() !== null}>
          <p class="banner banner-error" role="alert">
            {formError()}
          </p>
        </Show>
        <div class="filter-bar">
          <div class="filter-repo">
            <Field label={t("simulator.loadRecent")} id="sim-receipt-id">
              <Select
                id="sim-receipt-id"
                value={receiptId()}
                onChange={(event) => setReceiptId(event.currentTarget.value)}
              >
                <option value="">{t("simulator.noReceipt")}</option>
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
              {t("simulator.load")}
            </Button>
          </div>
        </div>
        <Field label={t("simulator.eventName")} id="sim-event-name" required>
          <Select
            id="sim-event-name"
            value={eventMode()}
            ariaLabel={t("simulator.eventName")}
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
              {t("simulator.selectEvent")}
            </option>
            <For each={SEMANTIC_EVENTS}>{(name) => <option value={name}>{name}</option>}</For>
            <option value={CUSTOM_EVENT}>{t("simulator.customOption")}</option>
          </Select>
        </Field>
        <Show when={eventMode() === CUSTOM_EVENT}>
          <Field label={t("simulator.customEvent")} id="sim-event-custom" required>
            <Input
              id="sim-event-custom"
              value={eventName()}
              placeholder="github.issue_comment_created"
              ariaLabel={t("simulator.customEvent")}
              onInput={(event) => setEventName(event.currentTarget.value)}
            />
          </Field>
        </Show>
        <Field label={t("simulator.payload")} id="sim-payload" required>
          <YamlEditor
            id="sim-payload"
            lang="json"
            rows={12}
            value={payloadText()}
            placeholder='{"action":"created", …}'
            ariaLabel={t("simulator.payload")}
            onInput={setPayloadText}
          />
        </Field>
        <Field label={t("simulator.draftYaml")} id="sim-yaml">
          <YamlEditor
            id="sim-yaml"
            rows={6}
            compact
            value={yamlText()}
            ariaLabel={t("simulator.draftYaml")}
            onInput={setYamlText}
          />
        </Field>
        <Field label={t("simulator.advanced")}>
          <Checkbox
            checked={callAi()}
            onChange={setCallAi}
            label={t("simulator.callAi")}
            id="sim-call-ai"
          />
        </Field>
        <Button loading={pending()} disabled={pending()} onClick={() => void run()}>
          <Play size={16} />
          {t("simulator.run")}
        </Button>
      </Card>

      <Show when={result() !== null}>
        <section class="stack" aria-label={t("simulator.result")}>
          <h2 class="section-title">{t("simulator.result")}</h2>
          <Show when={dropReason() !== null}>
            <p class="banner banner-warning">
              {t("simulator.droppedBeforeMatch")}
              <DropReasonPill value={dropReason()!} />
            </p>
          </Show>
          <Show
            when={triggers() !== null}
            fallback={<p class="muted">{t("simulator.noTriggerDetails")}</p>}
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
            <summary>{t("simulator.rawJson")}</summary>
            <CodeBlock
              code={stringifyUnknown(result())}
              title={t("simulator.resultJson")}
              lang="json"
              wrap
            />
          </details>
        </section>
      </Show>
    </>
  );
}
