import { describe, expect, it } from "vitest";
import type { DeviceProviderEntry } from "../../../src/panel/api/types";
import {
  changeAgentSelection,
  findModel,
  providerCatalogFailure,
  selectableModels,
  selectableProviders,
} from "./providers";

function entry(
  overrides: Partial<DeviceProviderEntry> & { provider: string },
): DeviceProviderEntry {
  return {
    label: null,
    description: null,
    status: "ready",
    enabled: true,
    error: null,
    models: [],
    modes: [],
    defaultModeId: null,
    ...overrides,
  };
}

const model = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  label: id,
  description: null,
  aliases: [],
  isDefault: false,
  isSelectable: true,
  thinkingOptions: [],
  defaultThinkingOptionId: null,
  ...extra,
});

const ENTRIES: DeviceProviderEntry[] = [
  entry({
    provider: "claude",
    defaultModeId: "default",
    modes: [
      { id: "default", label: "Default", description: null },
      { id: "bypassPermissions", label: "Bypass", description: null },
    ],
    models: [
      model("sonnet", {
        aliases: ["sonnet-latest"],
        thinkingOptions: [
          { id: "low", label: "Low", description: null, isDefault: false },
          { id: "high", label: "High", description: null, isDefault: false },
        ],
        defaultThinkingOptionId: "high",
      }),
      model("opus", {
        thinkingOptions: [{ id: "max", label: "Max", description: null, isDefault: true }],
      }),
      model("hidden", { isSelectable: false }),
    ],
  }),
  entry({ provider: "codex", status: "error", error: "not installed", models: [model("gpt")] }),
  entry({ provider: "off", enabled: false, models: [model("x")] }),
];

describe("provider catalog helpers", () => {
  it("only offers selectable models of ready, enabled providers", () => {
    expect(selectableModels(ENTRIES[0]).map((m) => m.id)).toEqual(["sonnet", "opus"]);
    expect(selectableModels(ENTRIES[1])).toEqual([]);
    expect(selectableModels(ENTRIES[2])).toEqual([]);
    expect(selectableProviders(ENTRIES).map((e) => e.provider)).toEqual(["claude"]);
    expect(findModel(ENTRIES[0], "sonnet-latest")?.id).toBe("sonnet");
  });

  it("reports the chosen provider's failure, or all failures when nothing is selectable", () => {
    expect(providerCatalogFailure(ENTRIES, "codex")).toBe("codex: not installed");
    expect(providerCatalogFailure(ENTRIES, "claude")).toBeUndefined();
    expect(providerCatalogFailure([ENTRIES[1]!], "")).toBe("codex: not installed");
  });

  it("derives mode and thinking defaults on provider/model change", () => {
    const start = { provider: "", model: "", mode: "", thinkingOptionId: "" };
    const picked = changeAgentSelection(ENTRIES, start, { provider: "claude", model: "sonnet" });
    expect(picked).toEqual({
      provider: "claude",
      model: "sonnet",
      mode: "default",
      thinkingOptionId: "high",
    });
    const kept = changeAgentSelection(
      ENTRIES,
      { ...picked, mode: "bypassPermissions", thinkingOptionId: "low" },
      { provider: "claude", model: "sonnet" },
    );
    expect(kept).toMatchObject({ mode: "bypassPermissions", thinkingOptionId: "low" });
    const switched = changeAgentSelection(ENTRIES, kept, { provider: "claude", model: "opus" });
    expect(switched).toMatchObject({ mode: "bypassPermissions", thinkingOptionId: "max" });
    const unknown = changeAgentSelection(ENTRIES, kept, { provider: "custom", model: "m" });
    expect(unknown).toEqual({
      provider: "custom",
      model: "m",
      mode: "bypassPermissions",
      thinkingOptionId: "low",
    });
  });
});
