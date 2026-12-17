import { translateForLocale, type TranslationKey } from "../i18n";
import type { DeviceProviderEntry, DeviceProviderModel } from "../../../src/panel/api/types";

// Pure helpers for the config form's provider/model/mode/thinking pickers,
// ported from upstream `.reference/hub/src/triggers/provider-catalog.ts`
// (selectedProviderModel / selectableModels / providerCatalogFailure /
// changeTriggerModel). Upstream stores `provider/model` as one string; the
// ForgeRelay schema keeps provider and model as separate agent fields.

export function findEntry(
  entries: readonly DeviceProviderEntry[],
  provider: string,
): DeviceProviderEntry | undefined {
  return entries.find((entry) => entry.provider === provider);
}

export function findModel(
  entry: DeviceProviderEntry | undefined,
  model: string,
): DeviceProviderModel | undefined {
  if (entry === undefined || model === "") return undefined;
  return entry.models.find(
    (candidate) => candidate.id === model || candidate.aliases.includes(model),
  );
}

/** The models a reader can pick from one provider: none while it is not ready or is switched off. */
export function selectableModels(entry: DeviceProviderEntry | undefined): DeviceProviderModel[] {
  if (entry === undefined || entry.status !== "ready" || !entry.enabled) return [];
  return entry.models.filter((model) => model.isSelectable);
}

/** Providers worth offering: ready, enabled, and with at least one selectable model or mode. */
export function selectableProviders(
  entries: readonly DeviceProviderEntry[],
): DeviceProviderEntry[] {
  return entries.filter(
    (entry) =>
      entry.status === "ready" &&
      entry.enabled &&
      (selectableModels(entry).length > 0 || entry.modes.length > 0),
  );
}

/**
 * The provider failures that stand between the author and an agent, as one
 * line: the chosen provider's own failure, or — when no provider offers a
 * model at all — every failure. Other providers' failures are noise.
 */
export function providerCatalogFailure(
  entries: readonly DeviceProviderEntry[],
  provider: string,
  t: (key: TranslationKey) => string = (key) => translateForLocale("zh-CN", key),
): string | undefined {
  const selected = findEntry(entries, provider);
  let failed: DeviceProviderEntry[];
  if (selected?.status === "error") failed = [selected];
  else if (entries.some((entry) => selectableModels(entry).length > 0)) failed = [];
  else failed = entries.filter((entry) => entry.status === "error");
  if (failed.length === 0) return undefined;
  return failed
    .map(
      (entry) =>
        `${entry.label ?? entry.provider}: ${entry.error ?? t("agent.providerUnavailable")}`,
    )
    .join(" ");
}

export interface AgentSelection {
  provider: string;
  model: string;
  mode: string;
  thinkingOptionId: string;
}

/**
 * Apply a provider or model choice and re-derive mode / thinking from the
 * snapshot: keep the current mode if the (same) provider still offers it,
 * else the provider's default mode, else its first mode; keep the thinking
 * option only for the same model, else the model's default, else its first.
 * Empty strings mean "leave unset".
 */
export function changeAgentSelection(
  entries: readonly DeviceProviderEntry[],
  previous: AgentSelection,
  next: { provider: string; model: string },
): AgentSelection {
  const previousEntry = findEntry(entries, previous.provider);
  const entry = findEntry(entries, next.provider);
  const model = findModel(entry, next.model);
  const sameProvider = previousEntry !== undefined && previousEntry.provider === entry?.provider;
  const modes = entry?.modes ?? [];
  const mode =
    (sameProvider ? modes.find((candidate) => candidate.id === previous.mode) : undefined) ??
    modes.find((candidate) => candidate.id === entry?.defaultModeId) ??
    modes[0];
  const previousModel = findModel(previousEntry, previous.model);
  const sameModel = sameProvider && previousModel !== undefined && previousModel.id === model?.id;
  const thinkingOptions = model?.thinkingOptions ?? [];
  const thinking =
    (sameModel
      ? thinkingOptions.find((candidate) => candidate.id === previous.thinkingOptionId)
      : undefined) ??
    thinkingOptions.find((candidate) => candidate.id === model?.defaultThinkingOptionId) ??
    thinkingOptions.find((candidate) => candidate.isDefault) ??
    thinkingOptions[0];
  return {
    provider: next.provider,
    model: next.model,
    // Without snapshot knowledge of the provider, keep what the author typed.
    mode: entry === undefined ? previous.mode : (mode?.id ?? ""),
    thinkingOptionId: entry === undefined ? previous.thinkingOptionId : (thinking?.id ?? ""),
  };
}

/** Plain-language hint for why the editor has no provider suggestions. */
export function providersUnavailableText(
  reason: string | null,
  t: (key: TranslationKey) => string,
): string {
  switch (reason) {
    case "offline":
      return t("agent.unavailableOffline");
    case "unsupported":
      return t("agent.unavailableUnsupported");
    case "timeout":
      return t("agent.unavailableTimeout");
    default:
      return t("agent.unavailableUnknown");
  }
}
