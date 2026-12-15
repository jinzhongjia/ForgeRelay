import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigGuiForm } from "./ConfigGuiForm";
import { formatGuiConfig, parseGuiConfig, type JsonRecord } from "../config/gui";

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

afterEach(() => {
  cleanup();
});

describe("ConfigGuiForm", () => {
  it("renders values from YAML and edits trigger fields while preserving advanced fields", () => {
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
    expect(inputById("gui-trigger-0-name").value).toBe("fix");
    expect(inputById("gui-trigger-0-pattern").value).toBe("@forge");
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

    fireEvent.click(screen.getAllByRole("button", { name: "添加步骤" })[0]!);
    expect(triggerSteps(doc()).length).toBe(2);
    expect(inputById("gui-step-0-1-id").value).toBe("step-2");

    fireEvent.click(screen.getAllByRole("button", { name: "删除步骤" })[0]!);
    expect(triggerSteps(doc()).length).toBe(1);

    fireEvent.click(screen.getAllByRole("button", { name: "删除触发器" })[1]!);
    expect((doc()["triggers"] as unknown[]).length).toBe(1);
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
