import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigGuiForm } from "./ConfigGuiForm";
import { formatGuiConfig, parseGuiConfig, type JsonRecord } from "../config/gui";
import { composeAgentPrompt } from "../../../src/executions/prompt";

const YAML = `repo: jinzhongjia/decky-music
environments:
  - name: linux
    kind: daemon
    daemon: jin-macbook-pro
    cwd: /Users/jin/code/decky-music
    worktree: { mode: branch-off, newBranch: "forge/issue-\${{ event.number }}" }
triggers:
  - name: fix
    on: github.issue_comment_created
    max_runtime: 2h
    filters: { pattern: "@forge", from_users: [jinzhongjia] }
    inputs:
      branch:
        type: string
        required: false
    steps:
      - id: fix
        environment: linux
        max_runtime: 1h
        idle_timeout: 10m
        agent: { provider: claude, mode: bypassPermissions, options: { fast: true } }
        env:
          EXTRA: value
        prompt:
          - text: "\${{ paseo.prompt }}"
          - text: "\${{ paseo.context }}"
        github: { permissions: { contents: write, issues: write, pull_requests: write } }
`;

function inputById(id: string): HTMLInputElement {
  return document.getElementById(id) as HTMLInputElement;
}

const DEVICES = [
  {
    id: "device-1",
    slug: "jin-macbook-pro",
    name: "Jin MacBook Pro",
    hostname: "jin-macbook-pro",
    platform: "macOS",
    version: "1.0.0",
    permissions: ["hub.execute"],
    canExecute: true,
    status: "active",
    generation: 1,
    maxConcurrent: 2,
    connected: true,
    lastSeenAt: null,
    createdAt: 0,
    runningCount: 0,
    queuedCount: 0,
  },
  {
    id: "device-2",
    slug: "win-box",
    name: "Windows Box",
    hostname: "win-box",
    platform: "Windows 11",
    version: "1.0.0",
    permissions: ["hub.execute"],
    canExecute: true,
    status: "active",
    generation: 1,
    maxConcurrent: 1,
    connected: false,
    lastSeenAt: null,
    createdAt: 0,
    runningCount: 0,
    queuedCount: 0,
  },
];

const PROVIDER_ENTRIES = [
  {
    provider: "claude",
    label: "Claude",
    description: null,
    status: "ready",
    enabled: true,
    error: null,
    defaultModeId: "default",
    modes: [
      { id: "default", label: "Default", description: null },
      { id: "bypassPermissions", label: "Bypass permissions", description: null },
    ],
    models: [
      {
        id: "opus",
        label: "Opus",
        description: null,
        aliases: [],
        isDefault: false,
        isSelectable: true,
        thinkingOptions: [
          { id: "low", label: "Low", description: null, isDefault: false },
          { id: "max", label: "Max", description: null, isDefault: false },
        ],
        defaultThinkingOptionId: "max",
      },
    ],
  },
  {
    provider: "codex",
    label: "Codex",
    description: null,
    status: "error",
    enabled: true,
    error: "codex binary not found",
    defaultModeId: null,
    modes: [],
    models: [],
  },
];

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/panel/api/devices") {
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ devices: DEVICES }),
        } as unknown as Response;
      }
      if (String(input) === "/panel/api/devices/device-1/projects") {
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              projects: [
                {
                  id: "project-1",
                  name: "decky-music",
                  rootPath: "/Users/jin/code/decky-music",
                },
                {
                  id: "project-2",
                  name: "other-repo",
                  rootPath: "/Users/jin/code/other-repo",
                },
              ],
            }),
        } as unknown as Response;
      }
      if (
        String(input) ===
        `/panel/api/devices/device-1/providers?cwd=${encodeURIComponent("/Users/jin/code/decky-music")}`
      ) {
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              available: true,
              reason: null,
              generatedAt: null,
              entries: PROVIDER_ENTRIES,
            }),
        } as unknown as Response;
      }
      if (String(input) === "/panel/api/devices/device-2/projects") {
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              projects: [
                {
                  id: "project-win",
                  name: "decky-music",
                  rootPath: "D:\\src\\decky-music",
                },
              ],
            }),
        } as unknown as Response;
      }
      return {
        status: 404,
        ok: false,
        text: async () => JSON.stringify({ error: { code: "not_found", message: "not found" } }),
      } as unknown as Response;
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ConfigGuiForm", () => {
  it("offers the daemon's providers/models/modes/thinking and keeps free-text editing", async () => {
    const parsed = parseGuiConfig(YAML);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [doc, setDoc] = createSignal<JsonRecord>(parsed.doc);
    const apply = (mutator: (draft: JsonRecord) => void) => {
      const draft = JSON.parse(JSON.stringify(doc())) as JsonRecord;
      mutator(draft);
      setDoc(draft);
    };
    render(() => <ConfigGuiForm doc={doc()} onChange={apply} />);
    const agentOf = () =>
      (triggerSteps(doc())[0] as Record<string, unknown>)["agent"] as Record<string, unknown>;

    await waitFor(() => expect(document.getElementById("gui-step-0-0-model-pick")).not.toBeNull());
    expect(screen.getByText("已从设备加载 1 个可用 provider")).toBeTruthy();
    const providerPick = document.getElementById("gui-step-0-0-provider-pick") as HTMLSelectElement;
    expect(Array.from(providerPick.options).map((option) => option.value)).toEqual(["", "claude"]);

    // A model choice re-derives mode (kept: still offered) and thinking (model default).
    fireEvent.change(document.getElementById("gui-step-0-0-model-pick")!, {
      target: { value: "opus" },
    });
    expect(agentOf()).toMatchObject({
      provider: "claude",
      model: "opus",
      mode: "bypassPermissions",
      thinkingOptionId: "max",
    });
    expect(agentOf()["options"]).toEqual({ fast: true });
    const thinkingPick = document.getElementById("gui-step-0-0-thinking-pick") as HTMLSelectElement;
    expect(Array.from(thinkingPick.options).map((option) => option.value)).toEqual([
      "",
      "low",
      "max",
    ]);

    // Free text stays available for values the daemon does not list.
    fireEvent.input(inputById("gui-step-0-0-provider"), { target: { value: "codex" } });
    expect(agentOf()["provider"]).toBe("codex");
    expect(screen.getByRole("alert").textContent).toBe("Codex: codex binary not found");
  });

  it("renders values from YAML and edits trigger fields while preserving advanced fields", async () => {
    const parsed = parseGuiConfig(YAML);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const [doc, setDoc] = createSignal<JsonRecord>(parsed.doc);
    const output: JsonRecord[] = [];
    const apply = (mutator: (draft: JsonRecord) => void) => {
      const draft = JSON.parse(JSON.stringify(doc())) as JsonRecord;
      mutator(draft);
      output.push(draft);
      setDoc(draft);
    };

    render(() => (
      <>
        <ConfigGuiForm doc={doc()} onChange={apply} />
        <pre data-testid="preview">{formatGuiConfig(doc())}</pre>
      </>
    ));

    expect(inputById("gui-repo").value).toBe("jinzhongjia/decky-music");
    await waitFor(() => {
      expect((document.getElementById("gui-env-0-daemon") as HTMLElement).tagName).toBe("SELECT");
    });
    const daemonSelect = document.getElementById("gui-env-0-daemon") as HTMLSelectElement;
    expect(daemonSelect.value).toBe("jin-macbook-pro");
    const options = Array.from(daemonSelect.options).map((option) => option.value);
    expect(options).toContain("win-box");
    expect(screen.getByRole("option", { name: /Windows Box.*离线/ })).toBeTruthy();
    await waitFor(() => {
      expect(document.getElementById("gui-env-0-cwd-project")).not.toBeNull();
    });
    const projectSelect = document.getElementById("gui-env-0-cwd-project") as HTMLSelectElement;
    expect(Array.from(projectSelect.options).map((option) => option.value)).toContain(
      "/Users/jin/code/other-repo",
    );
    fireEvent.change(projectSelect, { target: { value: "/Users/jin/code/other-repo" } });
    expect(inputById("gui-env-0-cwd").value).toBe("/Users/jin/code/other-repo");

    fireEvent.change(daemonSelect, { target: { value: "win-box" } });
    expect((doc()["environments"] as Array<Record<string, unknown>>)[0]!["daemon"]).toBe("win-box");
    await waitFor(() => {
      const winSelect = document.getElementById("gui-env-0-cwd-project") as HTMLSelectElement;
      expect(Array.from(winSelect.options).map((option) => option.value)).toContain(
        "D:\\src\\decky-music",
      );
    });
    fireEvent.change(daemonSelect, { target: { value: "jin-macbook-pro" } });

    expect(inputById("gui-trigger-0-name").value).toBe("fix");
    expect(inputById("gui-trigger-0-pattern").value).toBe("@forge");
    const continuationMode = document.getElementById(
      "gui-step-0-0-continuation-mode",
    ) as HTMLSelectElement;
    expect(continuationMode.value).toBe("new");
    fireEvent.change(continuationMode, { target: { value: "key" } });
    expect(
      (document.getElementById("gui-step-0-0-continuation-key") as HTMLInputElement).value,
    ).toBe("");
    fireEvent.input(document.getElementById("gui-step-0-0-continuation-key")!, {
      target: { value: "same-thread" },
    });
    expect((doc()["triggers"] as Array<Record<string, unknown>>)[0]!["steps"]).toMatchObject([
      { continuation: { mode: "key", key: "same-thread" } },
    ]);
    fireEvent.change(continuationMode, { target: { value: "new" } });
    expect(screen.getByTestId("preview").textContent ?? "").not.toContain("continuation:");
    expect(inputById("gui-step-0-0-id").value).toBe("fix");
    expect(inputById("gui-step-0-0-perm-contents-level")).toBeTruthy();

    fireEvent.input(inputById("gui-trigger-0-pattern"), { target: { value: "!ask" } });
    expect(inputById("gui-trigger-0-pattern").value).toBe("!ask");

    // The unshown advanced fields survive a form edit.
    const preview = screen.getByTestId("preview").textContent ?? "";
    expect(preview).toContain('pattern: "!ask"');
    expect(preview).toContain("inputs:");
    expect(preview).toContain("branch:");
    expect(preview).toContain("fast: true");
    expect(preview).toContain("EXTRA: value");

    // Editing the CSV allowlist updates the array (trailing comma stays editable).
    fireEvent.input(inputById("gui-trigger-0-from-users"), {
      target: { value: "jinzhongjia, alice" },
    });
    expect(readTriggerUsers(doc())).toEqual(["jinzhongjia", "alice"]);
    expect(inputById("gui-trigger-0-from-users").value).toBe("jinzhongjia, alice");
  });

  it("adds and removes environments, triggers and steps", () => {
    const parsed = parseGuiConfig(YAML);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const [doc, setDoc] = createSignal<JsonRecord>(parsed.doc);
    const apply = (mutator: (draft: JsonRecord) => void) => {
      const draft = JSON.parse(JSON.stringify(doc())) as JsonRecord;
      mutator(draft);
      setDoc(draft);
    };

    render(() => <ConfigGuiForm doc={doc()} onChange={apply} />);

    fireEvent.click(screen.getByRole("button", { name: "添加环境" }));
    expect((doc()["environments"] as unknown[]).length).toBe(2);
    expect(inputById("gui-env-1-name").value).toBe("env-2");

    fireEvent.click(screen.getByRole("button", { name: "添加触发器" }));
    expect((doc()["triggers"] as unknown[]).length).toBe(2);
    expect(inputById("gui-trigger-1-name").value).toBe("trigger-2");

    // Existing steps without auto_archive show unchecked (omitted -> false).
    const firstArchive = inputById("gui-step-0-0-auto-archive") as HTMLInputElement;
    expect(firstArchive.checked).toBe(false);
    fireEvent.click(firstArchive);
    expect((triggerSteps(doc())[0] as Record<string, unknown>)["auto_archive"]).toBe(true);
    fireEvent.click(inputById("gui-step-0-0-auto-archive"));
    expect("auto_archive" in (triggerSteps(doc())[0] as Record<string, unknown>)).toBe(false);

    fireEvent.click(screen.getAllByRole("button", { name: "添加步骤" })[0]!);
    expect(triggerSteps(doc()).length).toBe(2);
    expect(inputById("gui-step-0-1-id").value).toBe("step-2");
    // New steps created in the GUI opt into auto_archive explicitly.
    expect((triggerSteps(doc())[1] as Record<string, unknown>)["auto_archive"]).toBe(true);
    expect((inputById("gui-step-0-1-auto-archive") as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getAllByRole("button", { name: "删除步骤" })[0]!);
    expect(triggerSteps(doc()).length).toBe(1);

    fireEvent.click(screen.getAllByRole("button", { name: "删除触发器" })[1]!);
    expect((doc()["triggers"] as unknown[]).length).toBe(1);
  });

  it("exposes exact workflow-name filtering for the PR CI failure trigger", () => {
    const parsed = parseGuiConfig(YAML);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const [doc, setDoc] = createSignal<JsonRecord>(parsed.doc);
    const apply = (mutator: (draft: JsonRecord) => void) => {
      const draft = JSON.parse(JSON.stringify(doc())) as JsonRecord;
      mutator(draft);
      setDoc(draft);
    };

    render(() => <ConfigGuiForm doc={doc()} onChange={apply} />);

    expect(document.getElementById("gui-trigger-0-workflows")).toBeNull();
    fireEvent.change(document.getElementById("gui-trigger-0-on")!, {
      target: { value: "github.pull_request_ci_failed" },
    });

    const trigger = () => (doc()["triggers"] as Array<Record<string, unknown>>)[0]!;
    expect(trigger()["on"]).toBe("github.pull_request_ci_failed");
    expect(document.getElementById("gui-trigger-0-review-dedup")).toBeNull();

    fireEvent.input(document.getElementById("gui-trigger-0-workflows")!, {
      target: { value: "CI, Lint" },
    });
    const filters = trigger()["filters"] as Record<string, unknown>;
    expect(filters["workflows"]).toEqual(["CI", "Lint"]);

    fireEvent.change(document.getElementById("gui-trigger-0-on")!, {
      target: { value: "github.issue_comment_created" },
    });
    const filtersAfterSwitch = trigger()["filters"] as Record<string, unknown>;
    expect(filtersAfterSwitch["workflows"]).toBeUndefined();
  });

  it("renders include prompt blocks as an editable path field without corrupting them", () => {
    const includeYaml = YAML.replace(
      '- text: "${{ paseo.context }}"',
      '- text: "${{ paseo.context }}"\n          - include: "partials/shared.md"',
    );
    const parsed = parseGuiConfig(includeYaml);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const [doc, setDoc] = createSignal<JsonRecord>(parsed.doc);
    const apply = (mutator: (draft: JsonRecord) => void) => {
      const draft = JSON.parse(JSON.stringify(doc())) as JsonRecord;
      mutator(draft);
      setDoc(draft);
    };

    render(() => (
      <>
        <ConfigGuiForm doc={doc()} onChange={apply} />
        <pre data-testid="preview">{formatGuiConfig(doc())}</pre>
      </>
    ));

    const includeInput = document.getElementById(
      "gui-step-0-0-prompt-2-include",
    ) as HTMLInputElement;
    expect(includeInput).not.toBeNull();
    expect(includeInput.value).toBe("partials/shared.md");
    // The text textarea for block 2 must not exist (it is an include).
    expect(document.getElementById("gui-step-0-0-prompt-2")).toBeNull();
    expect(screen.getByTestId("preview").textContent ?? "").toContain(
      "include: partials/shared.md",
    );

    fireEvent.input(includeInput, { target: { value: "partials/other.md" } });
    const steps = (
      (doc()["triggers"] as Array<Record<string, unknown>>)[0]!["steps"] as Array<
        Record<string, unknown>
      >
    )[0]!;
    const prompt = steps["prompt"] as Array<Record<string, unknown>>;
    expect(prompt[2]).toEqual({ include: "partials/other.md" });
    expect(screen.getByTestId("preview").textContent ?? "").toContain("include: partials/other.md");
  });
  it("shows the debounce field only for pull_request_synchronized and removes it on event change", () => {
    const parsed = parseGuiConfig(YAML);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [doc, setDoc] = createSignal<JsonRecord>(parsed.doc);
    const apply = (mutator: (draft: JsonRecord) => void) => {
      const draft = JSON.parse(JSON.stringify(doc())) as JsonRecord;
      mutator(draft);
      setDoc(draft);
    };
    render(() => <ConfigGuiForm doc={doc()} onChange={apply} />);
    const trigger = () => (doc()["triggers"] as Array<Record<string, unknown>>)[0]!;
    expect(document.getElementById("gui-trigger-0-debounce")).toBeNull();
    fireEvent.change(document.getElementById("gui-trigger-0-on")!, {
      target: { value: "github.pull_request_synchronized" },
    });
    const input = document.getElementById("gui-trigger-0-debounce") as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.input(input, { target: { value: "30s" } });
    expect(trigger()["debounce"]).toBe("30s");
    fireEvent.change(document.getElementById("gui-trigger-0-on")!, {
      target: { value: "github.pull_request_created" },
    });
    expect(document.getElementById("gui-trigger-0-debounce")).toBeNull();
    expect(trigger()["debounce"]).toBeUndefined();
  });

  it("shows the rerun_failed_ci checkbox only for PR CI failure triggers and previews its sentence", () => {
    const parsed = parseGuiConfig(YAML);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [doc, setDoc] = createSignal<JsonRecord>(parsed.doc);
    const apply = (mutator: (draft: JsonRecord) => void) => {
      const draft = JSON.parse(JSON.stringify(doc())) as JsonRecord;
      mutator(draft);
      setDoc(draft);
    };
    render(() => <ConfigGuiForm doc={doc()} onChange={apply} />);
    const trigger = () => (doc()["triggers"] as Array<Record<string, unknown>>)[0]!;
    const step = () =>
      (trigger()["steps"] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;

    expect(document.getElementById("gui-step-0-0-rerun-failed-ci")).toBeNull();
    expect(screen.getByTestId("gui-step-0-0-hub-attachment").textContent).not.toContain(
      "rerun_failed_ci",
    );

    fireEvent.change(document.getElementById("gui-trigger-0-on")!, {
      target: { value: "github.pull_request_ci_failed" },
    });
    const checkbox = inputById("gui-step-0-0-rerun-failed-ci");
    expect(checkbox).not.toBeNull();
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(step()["rerun_failed_ci"]).toBe(true);
    expect(screen.getByTestId("gui-step-0-0-hub-attachment").textContent).toContain(
      "rerun_failed_ci",
    );
    fireEvent.click(inputById("gui-step-0-0-rerun-failed-ci"));
    expect("rerun_failed_ci" in step()).toBe(false);

    fireEvent.click(inputById("gui-step-0-0-rerun-failed-ci"));
    expect(step()["rerun_failed_ci"]).toBe(true);
    fireEvent.change(document.getElementById("gui-trigger-0-on")!, {
      target: { value: "github.issue_comment_created" },
    });
    expect(document.getElementById("gui-step-0-0-rerun-failed-ci")).toBeNull();
    expect("rerun_failed_ci" in step()).toBe(false);
  });

  it("shows a collapsed read-only Hub attachment preview that follows github and continuation settings", () => {
    const parsed = parseGuiConfig(YAML);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [doc, setDoc] = createSignal<JsonRecord>(parsed.doc);
    const apply = (mutator: (draft: JsonRecord) => void) => {
      const draft = JSON.parse(JSON.stringify(doc())) as JsonRecord;
      mutator(draft);
      setDoc(draft);
    };
    render(() => <ConfigGuiForm doc={doc()} onChange={apply} />);
    const details = screen.getByTestId("gui-step-0-0-hub-attachment") as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.querySelector("summary")?.textContent).toBe("Hub 自动附加内容");
    expect(details.open).toBe(false);
    const pres = () =>
      Array.from(details.querySelectorAll("pre")).map((pre) => pre.textContent ?? "");
    const suffixText = () => pres().at(-1) ?? "";

    const expectedSuffix = (hasSession: boolean, github: boolean) =>
      composeAgentPrompt({
        executionId: "<执行 ID>",
        hasSession,
        stepPrompt: "",
        repo: "jinzhongjia/decky-music#编号",
        itemNumber: null,
        github,
      }).suffix;

    // Default: continuation new (no prefix) + github block present.
    expect(pres()).toHaveLength(1);
    expect(details.textContent).toContain("（无；仅在使用会话延续时添加）");
    expect(suffixText()).toBe(expectedSuffix(false, true));
    expect(suffixText()).toContain("jinzhongjia/decky-music#编号");
    expect(suffixText()).toContain("git forge-gh");

    // continuation=conversation -> prefix appears with the placeholder id.
    const mode = document.getElementById("gui-step-0-0-continuation-mode") as HTMLSelectElement;
    fireEvent.change(mode, { target: { value: "conversation" } });
    expect(pres()).toHaveLength(2);
    expect(pres()[0]).toBe(
      "Hub execution: <执行 ID>\nUse this executionId for Hub tool calls for this request.\n\n",
    );
    expect(suffixText()).toBe(expectedSuffix(true, true));
    expect(suffixText()).toContain("jinzhongjia/decky-music#编号");

    // continuation=key with a blank key behaves like new; a non-blank key gets the prefix.
    fireEvent.change(mode, { target: { value: "key" } });
    expect(pres()).toHaveLength(1);
    fireEvent.input(document.getElementById("gui-step-0-0-continuation-key")!, {
      target: { value: "thread-key" },
    });
    expect(pres()).toHaveLength(2);
    expect(pres()[0]).toContain("Hub execution: <执行 ID>");
    fireEvent.change(mode, { target: { value: "new" } });
    expect(pres()).toHaveLength(1);

    // github removed -> no GitHub instructions.
    const setGithub = (value: unknown) => {
      apply((draft) => {
        const step = (
          (draft["triggers"] as Array<Record<string, unknown>>)[0]!["steps"] as Array<
            Record<string, unknown>
          >
        )[0]!;
        if (value === undefined) delete step["github"];
        else step["github"] = value;
      });
    };
    setGithub(undefined);
    expect(suffixText()).toBe(expectedSuffix(false, false));
    expect(suffixText()).not.toContain("git forge-gh");
    // An empty permissions object matches githubPermissionsFromIntent -> null.
    setGithub({ permissions: {} });
    expect(suffixText()).toBe(expectedSuffix(false, false));
    expect(suffixText()).not.toContain("git forge-gh");
    // `github: {}` compiles to the default contents: read -> instructions present.
    setGithub({});
    expect(suffixText()).toBe(expectedSuffix(false, true));
    expect(suffixText()).toContain("git forge-gh");
  });

  it("shows a read-only if/output hint and preserves those fields when saving from the form", () => {
    const conditional = `repo: jinzhongjia/decky-music
environments:
  - name: linux
    kind: daemon
    daemon: jin-macbook-pro
    cwd: /Users/jin/code/decky-music
triggers:
  - name: fix
    on: github.issue_comment_created
    max_runtime: 2h
    filters: { pattern: "@forge", from_users: [jinzhongjia] }
    steps:
      - id: classify
        environment: linux
        max_runtime: 1h
        idle_timeout: 10m
        agent: { provider: claude, mode: bypassPermissions }
        prompt: [ { text: "Classify \${{ paseo.prompt }}" } ]
        output:
          schema:
            type: object
            required: [kind]
            additionalProperties: false
            properties:
              kind: { type: string, enum: [question, code] }
      - id: answer
        environment: linux
        max_runtime: 1h
        idle_timeout: 10m
        agent: { provider: claude, mode: bypassPermissions }
        if: "\${{ steps.classify.outputs.kind == 'question' }}"
        prompt: [ { text: "Answer \${{ steps.classify.outputs.kind }}" } ]
`;
    const parsed = parseGuiConfig(conditional);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [doc, setDoc] = createSignal<JsonRecord>(parsed.doc);
    const apply = (mutator: (draft: JsonRecord) => void) => {
      const draft = JSON.parse(JSON.stringify(doc())) as JsonRecord;
      mutator(draft);
      setDoc(draft);
    };
    render(() => <ConfigGuiForm doc={doc()} onChange={apply} />);
    expect(screen.getByTestId("gui-step-0-0-advanced-hint").textContent).toContain("if / output");
    expect(screen.queryByTestId("gui-step-0-1-advanced-hint")).not.toBeNull();

    // Editing an unrelated field keeps if/output untouched.
    fireEvent.input(document.getElementById("gui-step-0-0-title")!, {
      target: { value: "Classify comment" },
    });
    const saved = formatGuiConfig(doc());
    expect(saved).toContain("Classify comment");
    expect(saved).toContain("steps.classify.outputs.kind == 'question'");
    expect(saved).toContain("enum:");
    expect(saved).toContain("additionalProperties: false");
    const steps = triggerSteps(doc()) as Array<Record<string, unknown>>;
    expect(steps[0]?.["output"]).toEqual({
      schema: {
        type: "object",
        required: ["kind"],
        additionalProperties: false,
        properties: { kind: { type: "string", enum: ["question", "code"] } },
      },
    });
    expect(steps[1]?.["if"]).toBe("${{ steps.classify.outputs.kind == 'question' }}");
  });
});

function readTriggerUsers(doc: JsonRecord): unknown {
  const trigger = (doc["triggers"] as Array<Record<string, unknown>>)[0]!;
  const filters = trigger["filters"] as Record<string, unknown>;
  return filters["from_users"];
}

function triggerSteps(doc: JsonRecord): unknown[] {
  const trigger = (doc["triggers"] as Array<Record<string, unknown>>)[0]!;
  return trigger["steps"] as unknown[];
}

describe("ConfigGuiForm success_comment", () => {
  it("shows the checkbox checked by default, only writes false on uncheck, and preserves existing false", () => {
    const parsed = parseGuiConfig(YAML);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [doc, setDoc] = createSignal<JsonRecord>(parsed.doc);
    const apply = (mutator: (draft: JsonRecord) => void) => {
      const draft = JSON.parse(JSON.stringify(doc())) as JsonRecord;
      mutator(draft);
      setDoc(draft);
    };
    render(() => <ConfigGuiForm doc={doc()} onChange={apply} />);
    const trigger = () => (doc()["triggers"] as Array<Record<string, unknown>>)[0]!;
    const checkbox = () => inputById("gui-trigger-0-success-comment");

    expect(checkbox().checked).toBe(true);
    expect("success_comment" in trigger()).toBe(false);

    // Editing unrelated fields must not add the key.
    fireEvent.input(inputById("gui-trigger-0-name"), { target: { value: "renamed" } });
    expect("success_comment" in trigger()).toBe(false);

    fireEvent.click(checkbox());
    expect(checkbox().checked).toBe(false);
    expect(trigger()["success_comment"]).toBe(false);
    expect(formatGuiConfig(doc())).toContain("success_comment: false");

    fireEvent.click(checkbox());
    expect(checkbox().checked).toBe(true);
    expect("success_comment" in trigger()).toBe(false);
    expect(formatGuiConfig(doc())).not.toContain("success_comment");

    // An existing explicit false is shown unchecked and survives unrelated edits.
    const falseYaml = `${YAML.replace(
      "    max_runtime: 2h\n",
      "    max_runtime: 2h\n    success_comment: false\n",
    )}`;
    const parsedFalse = parseGuiConfig(falseYaml);
    expect(parsedFalse.ok).toBe(true);
    if (!parsedFalse.ok) return;
    const [docFalse, setDocFalse] = createSignal<JsonRecord>(parsedFalse.doc);
    const applyFalse = (mutator: (draft: JsonRecord) => void) => {
      const draft = JSON.parse(JSON.stringify(docFalse())) as JsonRecord;
      mutator(draft);
      setDocFalse(draft);
    };
    cleanup();
    render(() => <ConfigGuiForm doc={docFalse()} onChange={applyFalse} />);
    const triggerFalse = () => (docFalse()["triggers"] as Array<Record<string, unknown>>)[0]!;
    expect(checkbox().checked).toBe(false);
    fireEvent.input(inputById("gui-trigger-0-name"), { target: { value: "still-false" } });
    expect(triggerFalse()["success_comment"]).toBe(false);
  });
});

describe("ConfigGuiForm schedule event", () => {
  it("switches to Schedule, creates defaults, removes inapplicable fields and preserves custom rules", () => {
    const parsed = parseGuiConfig(YAML);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [doc, setDoc] = createSignal<JsonRecord>(parsed.doc);
    const apply = (mutator: (draft: JsonRecord) => void) => {
      const draft = JSON.parse(JSON.stringify(doc())) as JsonRecord;
      mutator(draft);
      setDoc(draft);
    };
    render(() => <ConfigGuiForm doc={doc()} onChange={apply} />);
    const trigger = () => (doc()["triggers"] as Array<Record<string, unknown>>)[0]!;
    fireEvent.change(document.getElementById("gui-trigger-0-on")!, {
      target: { value: "schedule.tick" },
    });
    const schedule = () => trigger()["schedule"] as Record<string, unknown>;
    expect(schedule()["timezone"]).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
    expect(typeof schedule()["start"]).toBe("string");
    expect(String(schedule()["rule"])).toMatch(/^FREQ=DAILY/);
    expect(trigger()["filters"]).toBeUndefined();
    expect(trigger()["review_dedup"]).toBeUndefined();
    expect(document.getElementById("gui-trigger-0-schedule-start")).not.toBeNull();
    expect(document.getElementById("gui-trigger-0-schedule-timezone")).not.toBeNull();
    expect(document.getElementById("gui-trigger-0-schedule-frequency")).not.toBeNull();
    expect(inputById("gui-trigger-0-schedule-check-default_branch").checked).toBe(false);
    expect(inputById("gui-trigger-0-schedule-check-open_pull_requests").checked).toBe(false);
    expect(inputById("gui-trigger-0-schedule-check-open_issues").checked).toBe(false);

    // Add a paired time (08:15,16:45) -> exact BYSETPOS rule, no extra times.
    fireEvent.input(inputById("gui-trigger-0-schedule-time-0"), {
      target: { value: "08:15" },
    });
    fireEvent.click(screen.getByText("添加时间"));
    fireEvent.input(inputById("gui-trigger-0-schedule-time-1"), {
      target: { value: "16:45" },
    });
    expect(String(schedule()["rule"])).toContain("BYSETPOS=1,4");
    // Toggle a check.
    fireEvent.click(inputById("gui-trigger-0-schedule-check-default_branch"));
    expect(schedule()["only_if_changed"]).toEqual(["default_branch"]);

    // Custom rule opens as custom; editing a non-schedule field preserves it.
    fireEvent.change(inputById("gui-trigger-0-schedule-frequency"), {
      target: { value: "WEEKLY" },
    });
    expect(String(schedule()["rule"])).toContain("FREQ=WEEKLY");
    const before = JSON.stringify(schedule());
    fireEvent.input(inputById("gui-trigger-0-name"), { target: { value: "clocked" } });
    expect(JSON.stringify(schedule())).toBe(before);

    // Save custom YAML into the doc signal via parsing a second document path:
    // switching back removes schedule.
    fireEvent.change(document.getElementById("gui-trigger-0-on")!, {
      target: { value: "github.issue_comment_created" },
    });
    expect(trigger()["schedule"]).toBeUndefined();
  });
});
