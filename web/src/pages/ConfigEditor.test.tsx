import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { MemoryRouter, Route } from "@solidjs/router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigNewPage } from "./ConfigEditor";
import { ToastProvider } from "../ui/Toast";

const STARTER = `repo: owner/repo
environments:
  - name: linux
    kind: daemon
    daemon: linux-box
    cwd: /src/repo
triggers:
  - name: fix
    on: github.issue_comment_created
    max_runtime: 2h
    filters: { pattern: "@forge", from_users: [me] }
    steps:
      - id: fix
        environment: linux
        max_runtime: 1h
        idle_timeout: 10m
        agent: { provider: claude, mode: bypassPermissions }
        prompt:
          - text: "\${{ paseo.prompt }}"
          - text: "\${{ paseo.context }}"
        github: { permissions: { contents: write, issues: write, pull_requests: write } }
`;

function fakeResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function WrappedNewPage() {
  return (
    <ToastProvider>
      <ConfigNewPage />
    </ToastProvider>
  );
}

function renderNewPage() {
  return render(() => (
    <MemoryRouter>
      <Route path="/" component={WrappedNewPage} />
    </MemoryRouter>
  ));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ConfigEditor form/YAML modes", () => {
  it("opens the form by default and switches to the YAML editor without losing the document", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/panel/api/configs/starter") {
          return fakeResponse(200, { yaml: STARTER });
        }
        if (String(input) === "/panel/api/devices") {
          return fakeResponse(200, { devices: [] });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );

    renderNewPage();

    await waitFor(() => {
      expect(document.getElementById("gui-repo")).not.toBeNull();
    });
    expect((document.getElementById("gui-repo") as HTMLInputElement).value).toBe("owner/repo");
    const formTab = screen.getByRole("tab", { name: "表单" });
    const yamlTab = screen.getByRole("tab", { name: "YAML" });
    expect(formTab.getAttribute("aria-selected")).toBe("true");
    expect(yamlTab.getAttribute("aria-selected")).toBe("false");
    expect(document.getElementById("config-yaml")).toBeNull();

    fireEvent.input(document.getElementById("gui-trigger-0-pattern")!, {
      target: { value: "!ask" },
    });
    expect((document.getElementById("gui-trigger-0-pattern") as HTMLInputElement).value).toBe(
      "!ask",
    );

    fireEvent.click(yamlTab);
    await waitFor(() => {
      expect(document.getElementById("config-yaml")).not.toBeNull();
    });
    const yamlValue = (document.getElementById("config-yaml") as HTMLTextAreaElement).value;
    expect(yamlValue).toContain('pattern: "!ask"');

    fireEvent.click(formTab);
    await waitFor(() => {
      expect(document.getElementById("gui-repo")).not.toBeNull();
    });
    expect((document.getElementById("gui-trigger-0-pattern") as HTMLInputElement).value).toBe(
      "!ask",
    );
  });

  it("generates a draft with AI, shows the diff, and only loads it into the editor on confirmation", async () => {
    const generated = STARTER.replace('pattern: "@forge"', 'pattern: "!ask"').replace(
      "name: fix",
      "name: ask",
    );
    const calls: Array<{ url: string; method?: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          url,
          method: init?.method,
          body: init?.body !== undefined ? JSON.parse(String(init.body)) : null,
        });
        if (url === "/panel/api/configs/starter") {
          return fakeResponse(200, { yaml: STARTER });
        }
        if (url === "/panel/api/configs/generate" && init?.method === "POST") {
          return fakeResponse(200, {
            ok: true,
            yaml: generated,
            explanation: "把唤醒词改为 !ask",
            model: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
            attempts: 2,
            warnings: [],
            diff: [
              { op: "-", line: 'pattern: "@forge"' },
              { op: "+", line: 'pattern: "!ask"' },
            ],
          });
        }
        if (String(input) === "/panel/api/devices") {
          return fakeResponse(200, { devices: [] });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );

    renderNewPage();
    await waitFor(() => {
      expect(document.getElementById("gui-repo")).not.toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: /AI 生成/ }));
    await waitFor(() => {
      expect(document.getElementById("ai-config-description")).not.toBeNull();
    });
    fireEvent.input(document.getElementById("ai-config-description")!, {
      target: { value: "把唤醒词改成 !ask" },
    });
    fireEvent.click(screen.getByRole("button", { name: "生成配置" }));

    await waitFor(() => {
      expect(document.body.textContent).toContain("把唤醒词改为 !ask");
    });
    expect(document.body.textContent).toContain("@cf/deepseek-ai/deepseek-v4.1-flash-1214");
    expect(document.body.textContent).toContain("第 2 次尝试");
    expect(document.body.textContent).toContain('pattern: "!ask"');
    const generateCall = calls.find((call) => call.url === "/panel/api/configs/generate");
    expect(generateCall?.body).toMatchObject({
      description: "把唤醒词改成 !ask",
      currentYaml: STARTER,
    });
    // Loading the draft is an explicit click; it must not save a config.
    expect(calls.some((call) => call.url === "/panel/api/configs/save")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "载入到编辑器" }));
    await waitFor(() => {
      expect(document.getElementById("config-yaml")).not.toBeNull();
    });
    const yamlValue = (document.getElementById("config-yaml") as HTMLTextAreaElement).value;
    expect(yamlValue).toContain('pattern: "!ask"');
    expect(calls.some((call) => call.url === "/panel/api/configs/save")).toBe(false);
  });

  it("shows AI generation errors and validation issues inline", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/panel/api/configs/starter") {
          return fakeResponse(200, { yaml: STARTER });
        }
        if (url === "/panel/api/configs/generate" && init?.method === "POST") {
          return fakeResponse(502, {
            error: {
              code: "config_generation_failed",
              message: "AI generated invalid config",
              details: {
                attempts: 2,
                issues: [{ path: ["triggers", 0, "filters"], message: "allowlist required" }],
              },
            },
          });
        }
        if (String(input) === "/panel/api/devices") {
          return fakeResponse(200, { devices: [] });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );

    renderNewPage();
    await waitFor(() => {
      expect(document.getElementById("gui-repo")).not.toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: /AI 生成/ }));
    await waitFor(() => {
      expect(document.getElementById("ai-config-description")).not.toBeNull();
    });
    fireEvent.input(document.getElementById("ai-config-description")!, {
      target: { value: "生成一个触发器" },
    });
    fireEvent.click(screen.getByRole("button", { name: "生成配置" }));

    await waitFor(() => {
      expect(document.body.textContent).toContain("AI generated invalid config");
    });
    expect(document.body.textContent).toContain("allowlist required");
    expect(
      (screen.getByRole("button", { name: "载入到编辑器" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("stays in YAML mode when the text is not parseable as an object", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/panel/api/configs/starter") {
          return fakeResponse(200, { yaml: STARTER });
        }
        if (String(input) === "/panel/api/devices") {
          return fakeResponse(200, { devices: [] });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );

    renderNewPage();

    await waitFor(() => {
      expect(document.getElementById("gui-repo")).not.toBeNull();
    });
    fireEvent.click(screen.getByRole("tab", { name: "YAML" }));
    await waitFor(() => {
      expect(document.getElementById("config-yaml")).not.toBeNull();
    });

    fireEvent.input(document.getElementById("config-yaml")!, { target: { value: "repo: [oops" } });
    fireEvent.click(screen.getByRole("tab", { name: "表单" }));
    expect(screen.getByRole("tab", { name: "YAML" }).getAttribute("aria-selected")).toBe("true");
    expect(document.getElementById("gui-repo")).toBeNull();
  });
});
