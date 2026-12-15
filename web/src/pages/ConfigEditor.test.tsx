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

    fireEvent.input(document.getElementById("gui-trigger-0-pattern")!, { target: { value: "!ask" } });
    expect((document.getElementById("gui-trigger-0-pattern") as HTMLInputElement).value).toBe("!ask");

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
    expect((document.getElementById("gui-trigger-0-pattern") as HTMLInputElement).value).toBe("!ask");
  });

  it("stays in YAML mode when the text is not parseable as an object", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/panel/api/configs/starter") {
          return fakeResponse(200, { yaml: STARTER });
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
