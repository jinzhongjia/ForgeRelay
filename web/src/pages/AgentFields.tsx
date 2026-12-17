import type { JSX } from "solid-js";
import { For, Show } from "solid-js";
import { Button, Field, Input, Select } from "../ui";
import { useI18n } from "../i18n";
import type { DeviceProvidersResponse } from "../../../src/panel/api/types";
import { readString, setOptionalString, setRequiredString, type JsonRecord } from "../config/gui";
import {
  changeAgentSelection,
  findEntry,
  findModel,
  providerCatalogFailure,
  providersUnavailableText,
  selectableModels,
  selectableProviders,
} from "../config/providers";

/** What the form knows about one environment's daemon provider catalog. */
export type ProviderCatalogState =
  | { status: "loading" }
  | { status: "loaded"; response: DeviceProvidersResponse }
  | { status: "failed" };

export interface AgentFieldsProps {
  /** Element id prefix, e.g. `gui-step-0-1`; free-text inputs keep their historic ids. */
  idPrefix: string;
  agent: JsonRecord;
  /** Catalog for the step's environment; undefined when it has no literal daemon environment. */
  catalog: ProviderCatalogState | undefined;
  onAgentChange: (fn: (agent: JsonRecord) => void) => void;
  onRefresh?: () => void;
}

/**
 * Agent provider / model / mode / thinking fields. When the step's daemon
 * reported a provider snapshot, each field gets a picker built from it;
 * the free-text inputs always stay, so unknown values and offline daemons
 * remain editable (issue #1: never block editing on the daemon).
 */
export function AgentFields(props: AgentFieldsProps): JSX.Element {
  const { t } = useI18n();
  const provider = () => readString(props.agent, "provider");
  const model = () => readString(props.agent, "model");
  const mode = () => readString(props.agent, "mode");
  const thinking = () => readString(props.agent, "thinkingOptionId");

  const response = () => (props.catalog?.status === "loaded" ? props.catalog.response : undefined);
  const entries = () => (response()?.available === true ? response()!.entries : []);
  const entry = () => findEntry(entries(), provider());
  const models = () => selectableModels(entry());
  const modes = () =>
    entry()?.status === "ready" && entry()?.enabled === true ? entry()!.modes : [];
  const thinkingOptions = () => findModel(entry(), model())?.thinkingOptions ?? [];
  const failure = () => providerCatalogFailure(entries(), provider(), t);

  const select = (next: { provider: string; model: string }) => {
    const chosen = changeAgentSelection(
      entries(),
      { provider: provider(), model: model(), mode: mode(), thinkingOptionId: thinking() },
      next,
    );
    props.onAgentChange((target) => {
      setRequiredString(target, "provider", chosen.provider);
      setOptionalString(target, "model", chosen.model);
      setOptionalString(target, "mode", chosen.mode);
      setOptionalString(target, "thinkingOptionId", chosen.thinkingOptionId);
    });
  };

  return (
    <fieldset class="config-fieldset">
      <legend>{t("agent.legend")}</legend>
      <Show when={props.catalog !== undefined}>
        <div class="section-head">
          <span class="field-help" data-testid={`${props.idPrefix}-catalog-status`}>
            <Show when={props.catalog?.status === "loading"}>{t("agent.loadingProviders")}</Show>
            <Show when={props.catalog?.status === "failed"}>
              {providersUnavailableText(null, t)}
            </Show>
            <Show when={response() !== undefined && response()!.available === false}>
              {providersUnavailableText(response()?.reason ?? null, t)}
            </Show>
            <Show when={response()?.available === true}>
              {t("agent.loadedProviders", { count: selectableProviders(entries()).length })}
            </Show>
          </span>
          <Show when={props.onRefresh !== undefined && props.catalog?.status !== "loading"}>
            <Button variant="ghost" size="sm" onClick={() => props.onRefresh?.()}>
              {t("agent.refreshProvider")}
            </Button>
          </Show>
        </div>
      </Show>
      <Show when={failure() !== undefined}>
        <span class="field-error" role="alert">
          {failure()}
        </span>
      </Show>
      <div class="field-row">
        <Field label={t("agent.provider")} id={`${props.idPrefix}-provider`} required>
          <Show when={selectableProviders(entries()).length > 0}>
            <Select
              id={`${props.idPrefix}-provider-pick`}
              ariaLabel={t("agent.selectProvider")}
              value={
                selectableProviders(entries()).some((e) => e.provider === provider())
                  ? provider()
                  : ""
              }
              onChange={(event) => {
                const value = event.currentTarget.value;
                if (value === "") return;
                const nextEntry = findEntry(entries(), value);
                const defaultModel =
                  selectableModels(nextEntry).find((candidate) => candidate.isDefault)?.id ?? "";
                select({ provider: value, model: value === provider() ? model() : defaultModel });
              }}
            >
              <option value="">{t("agent.chooseFromDevice")}</option>
              <For each={selectableProviders(entries())}>
                {(candidate) => (
                  <option value={candidate.provider}>
                    {candidate.label ?? candidate.provider}
                  </option>
                )}
              </For>
            </Select>
          </Show>
          <Input
            id={`${props.idPrefix}-provider`}
            value={provider()}
            placeholder="claude"
            onInput={(event) => {
              const value = event.currentTarget.value;
              props.onAgentChange((target) => setRequiredString(target, "provider", value));
            }}
          />
        </Field>
        <Field label={t("agent.modelOptional")} id={`${props.idPrefix}-model`}>
          <Show when={models().length > 0}>
            <Select
              id={`${props.idPrefix}-model-pick`}
              ariaLabel={t("agent.selectModel")}
              value={findModel(entry(), model())?.id ?? ""}
              onChange={(event) =>
                select({ provider: provider(), model: event.currentTarget.value })
              }
            >
              <option value="">{t("agent.modelDefault")}</option>
              <For each={models()}>
                {(candidate) => <option value={candidate.id}>{candidate.label}</option>}
              </For>
            </Select>
          </Show>
          <Input
            id={`${props.idPrefix}-model`}
            value={model()}
            placeholder="sonnet"
            onInput={(event) => {
              const value = event.currentTarget.value;
              props.onAgentChange((target) => setOptionalString(target, "model", value));
            }}
          />
        </Field>
        <Field label={t("agent.modeOptional")} id={`${props.idPrefix}-mode`}>
          <Show when={modes().length > 0}>
            <Select
              id={`${props.idPrefix}-mode-pick`}
              ariaLabel={t("agent.selectMode")}
              value={modes().some((candidate) => candidate.id === mode()) ? mode() : ""}
              onChange={(event) => {
                const value = event.currentTarget.value;
                props.onAgentChange((target) => setOptionalString(target, "mode", value));
              }}
            >
              <option value="">{t("agent.notSet")}</option>
              <For each={modes()}>
                {(candidate) => <option value={candidate.id}>{candidate.label}</option>}
              </For>
            </Select>
          </Show>
          <Input
            id={`${props.idPrefix}-mode`}
            value={mode()}
            placeholder="bypassPermissions"
            onInput={(event) => {
              const value = event.currentTarget.value;
              props.onAgentChange((target) => setOptionalString(target, "mode", value));
            }}
          />
        </Field>
        <Field label={t("agent.thinkingOptional")} id={`${props.idPrefix}-thinking`}>
          <Show when={thinkingOptions().length > 0}>
            <Select
              id={`${props.idPrefix}-thinking-pick`}
              ariaLabel={t("agent.selectThinking")}
              value={
                thinkingOptions().some((candidate) => candidate.id === thinking()) ? thinking() : ""
              }
              onChange={(event) => {
                const value = event.currentTarget.value;
                props.onAgentChange((target) =>
                  setOptionalString(target, "thinkingOptionId", value),
                );
              }}
            >
              <option value="">{t("agent.notSet")}</option>
              <For each={thinkingOptions()}>
                {(candidate) => <option value={candidate.id}>{candidate.label}</option>}
              </For>
            </Select>
          </Show>
          <Input
            id={`${props.idPrefix}-thinking`}
            value={thinking()}
            onInput={(event) => {
              const value = event.currentTarget.value;
              props.onAgentChange((target) => setOptionalString(target, "thinkingOptionId", value));
            }}
          />
        </Field>
      </div>
    </fieldset>
  );
}
