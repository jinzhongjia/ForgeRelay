import { cleanup, render, screen, waitFor } from "@solidjs/testing-library";
import { MemoryRouter, Route } from "@solidjs/router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GithubPage } from "./Github";
import type { GithubResponse } from "../../../src/panel/api/types";

function fakeResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function githubResponse(
  installation: Partial<GithubResponse["installations"][number]>,
): GithubResponse {
  return {
    webhookUrl: "https://hub.example.test/webhook",
    webhookConfigured: true,
    pepperConfigured: true,
    completionConfigured: true,
    installations: [
      {
        installationId: 42,
        accountLogin: "owner",
        suspended: false,
        updatedAt: 1_700_000_000_000,
        permissions: {},
        events: [],
        ...installation,
      },
    ],
    repositories: [],
    lastSync: null,
    recentReceipts: [],
  };
}

function renderPage(): void {
  render(() => (
    <MemoryRouter>
      <Route path="/" component={GithubPage} />
    </MemoryRouter>
  ));
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async () =>
    fakeResponse(404, { error: { code: "not_found", message: "not found" } }),
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GithubPage CI setup hints", () => {
  it("warns clearly when Actions read permission or Workflow run subscription is missing", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === "/panel/api/github") {
        return fakeResponse(
          200,
          githubResponse({ permissions: { metadata: "read" }, events: ["issues"] }),
        );
      }
      return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
    });

    renderPage();

    await waitFor(() => {
      expect(screen.getByText(/未授予/, { exact: false })).not.toBeNull();
    });
    expect(document.body.textContent).toContain("以下安装未授予 Actions: read");
    expect(document.body.textContent).toContain("以下安装未订阅 Workflow run webhook");
    expect(document.body.textContent).toContain("owner (#42)");
    expect(screen.getAllByText("未设置").length).toBeGreaterThanOrEqual(2);
  });

  it("does not warn when the installation grants Actions read and subscribes to Workflow run", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === "/panel/api/github") {
        return fakeResponse(
          200,
          githubResponse({
            permissions: { metadata: "read", actions: "read" },
            events: ["issues", "workflow_run"],
          }),
        );
      }
      return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
    });

    renderPage();

    await waitFor(() => {
      expect(screen.getByText("owner")).not.toBeNull();
    });
    expect(document.body.textContent).not.toContain("以下安装未授予 Actions: read");
    expect(document.body.textContent).not.toContain("以下安装未订阅 Workflow run webhook");
    expect(screen.getAllByText("已设置").length).toBeGreaterThanOrEqual(2);
  });
});
