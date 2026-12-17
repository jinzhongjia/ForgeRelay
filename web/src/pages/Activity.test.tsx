import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { MemoryRouter, Route } from "@solidjs/router";
import type { MemoryHistory } from "@solidjs/router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunSummary } from "../../../src/panel/api/types";
import { I18nProvider } from "../i18n";
import { ActivityPage } from "./Activity";

function makeHistory(initial: string): MemoryHistory {
  let current = initial;
  const listeners = new Set<(value: string) => void>();
  return {
    get: () => current,
    set: ({ value }) => {
      current = value;
      for (const listener of listeners) listener(value);
    },
    go: () => undefined,
    listen: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function fakeResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function run(overrides: Partial<RunSummary> & { id: string }): RunSummary {
  return {
    status: "failed",
    triggerName: "fix",
    repoFullName: "acme/widgets",
    itemNumber: 123,
    createdAt: 1_700_000_000_000,
    daemonSlug: "box-a",
    environment: null,
    routingSource: "explicit",
    error: null,
    debounceUntil: null,
    ...overrides,
  };
}

function renderActivity(initial: string) {
  const history = makeHistory(initial);
  render(() => (
    <I18nProvider>
      <MemoryRouter history={history}>
        <Route path="/activity" component={ActivityPage} />
      </MemoryRouter>
    </I18nProvider>
  ));
  return history;
}

function isFiltersUrl(url: string): boolean {
  return new URL(url, "https://hub.test").pathname === "/panel/api/runs/filters";
}

function isRunsUrl(url: string): boolean {
  return new URL(url, "https://hub.test").pathname === "/panel/api/runs";
}

function paramsOf(url: string): URLSearchParams {
  return new URL(url, "https://hub.test").searchParams;
}

function stubFilters() {
  return fakeResponse(200, {
    triggers: ["fix", "review"],
    repos: ["acme/widgets"],
    daemons: ["box-a", "box-b"],
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ActivityPage URL filters", () => {
  it("restores filters from a shared URL, shows from/to chips and reloads when a chip is removed", async () => {
    const runsUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (isFiltersUrl(url)) return stubFilters();
        if (isRunsUrl(url)) {
          runsUrls.push(url);
          return fakeResponse(200, {
            runs: [
              run({
                id: "run-alpha-123456",
                triggerName: "trig-fix",
                error: "superseded_by_newer_push",
              }),
            ],
            nextCursor: null,
          });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );

    const history = renderActivity(
      "/activity?status=failed&repo=acme%2Fwidgets&trigger=fix&daemon=box-a&reason=superseded_by_newer_push&q=alpha&from=1700000000000&to=1700001000000",
    );

    await waitFor(() => {
      expect(document.body.textContent).toContain("trig-fix");
    });
    expect(runsUrls).toHaveLength(1);
    const restored = paramsOf(runsUrls[0]!);
    expect(restored.get("status")).toBe("failed");
    expect(restored.get("repo")).toBe("acme/widgets");
    expect(restored.get("trigger")).toBe("fix");
    expect(restored.get("daemon")).toBe("box-a");
    expect(restored.get("reason")).toBe("superseded_by_newer_push");
    expect(restored.get("q")).toBe("alpha");
    expect(restored.get("from")).toBe("1700000000000");
    expect(restored.get("to")).toBe("1700001000000");
    expect(restored.get("cursor")).toBeNull();
    // Translated reason is shown next to the status.
    expect(document.body.textContent).toContain("Superseded by a newer push");

    const removeButtons = screen.getAllByLabelText("Remove filter");
    expect(removeButtons).toHaveLength(2);
    fireEvent.click(removeButtons[0]!);

    await waitFor(() => {
      expect(runsUrls.length).toBe(2);
    });
    const afterFromRemoved = paramsOf(runsUrls[1]!);
    expect(afterFromRemoved.get("from")).toBeNull();
    expect(afterFromRemoved.get("to")).toBe("1700001000000");
    expect(afterFromRemoved.get("trigger")).toBe("fix");
    expect(history.get()).toContain("to=1700001000000");
    expect(history.get()).not.toContain("from=");
  });

  it("ignores a slow stale response after the filters change", async () => {
    let resolveOld: ((response: Response) => void) | null = null;
    const history = renderActivityWithFetch((url) => {
      if (isFiltersUrl(url)) return Promise.resolve(stubFilters());
      if (isRunsUrl(url)) {
        const status = paramsOf(url).get("status");
        if (status === "running") {
          return new Promise<Response>((resolve) => {
            resolveOld = resolve;
          });
        }
        if (status === "failed") {
          return Promise.resolve(
            fakeResponse(200, {
              runs: [run({ id: "run-new", triggerName: "trig-new", status: "failed" })],
              nextCursor: null,
            }),
          );
        }
      }
      return Promise.resolve(
        fakeResponse(404, { error: { code: "not_found", message: "not found" } }),
      );
    }, "/activity?status=running");

    const statusSelect = document.getElementById("activity-status") as HTMLSelectElement;
    expect(statusSelect).not.toBeNull();
    await waitFor(() => {
      expect(resolveOld).not.toBeNull();
    });

    fireEvent.change(statusSelect, { target: { value: "failed" } });
    await waitFor(() => {
      expect(document.body.textContent).toContain("trig-new");
    });
    expect(history.get()).toContain("status=failed");

    resolveOld!(
      fakeResponse(200, {
        runs: [run({ id: "run-old", triggerName: "trig-old", status: "running" })],
        nextCursor: null,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.body.textContent).toContain("trig-new");
    expect(document.body.textContent).not.toContain("trig-old");
  });

  it("settles the loading state when a refresh replaces a pending first load", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (isFiltersUrl(url)) return stubFilters();
        calls += 1;
        if (calls === 1) return new Promise<Response>(() => undefined);
        return fakeResponse(200, {
          runs: [run({ id: "run-fresh", triggerName: "trig-fresh" })],
          nextCursor: null,
        });
      }),
    );
    renderActivity("/activity");
    await waitFor(() => expect(calls).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: /^(Refresh|刷新)/u }));
    await waitFor(() => expect(screen.getByText("trig-fresh")).toBeTruthy());
  });

  it("ignores a slow load-more response after the filters change", async () => {
    let resolveLoadMore: ((response: Response) => void) | null = null;
    renderActivityWithFetch((url) => {
      if (isFiltersUrl(url)) return Promise.resolve(stubFilters());
      if (isRunsUrl(url)) {
        const parsed = paramsOf(url);
        const status = parsed.get("status");
        if (status === "running" && parsed.get("cursor") === "cur-1") {
          return new Promise<Response>((resolve) => {
            resolveLoadMore = resolve;
          });
        }
        if (status === "running") {
          return Promise.resolve(
            fakeResponse(200, {
              runs: [run({ id: "run-first", triggerName: "trig-first", status: "running" })],
              nextCursor: "cur-1",
            }),
          );
        }
        if (status === "failed") {
          return Promise.resolve(
            fakeResponse(200, {
              runs: [run({ id: "run-filtered", triggerName: "trig-filtered", status: "failed" })],
              nextCursor: null,
            }),
          );
        }
      }
      return Promise.resolve(
        fakeResponse(404, { error: { code: "not_found", message: "not found" } }),
      );
    }, "/activity?status=running");

    await waitFor(() => {
      expect(document.body.textContent).toContain("trig-first");
    });
    fireEvent.click(screen.getByText("Load more"));
    await waitFor(() => {
      expect(resolveLoadMore).not.toBeNull();
    });

    const statusSelect = document.getElementById("activity-status") as HTMLSelectElement;
    fireEvent.change(statusSelect, { target: { value: "failed" } });
    await waitFor(() => {
      expect(document.body.textContent).toContain("trig-filtered");
    });

    resolveLoadMore!(
      fakeResponse(200, {
        runs: [run({ id: "run-old-more", triggerName: "trig-old-more", status: "running" })],
        nextCursor: null,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.body.textContent).toContain("trig-filtered");
    expect(document.body.textContent).not.toContain("trig-old-more");
    expect(document.body.textContent).not.toContain("trig-first");
  });
});

function renderActivityWithFetch(
  handler: (url: string) => Promise<Response>,
  initial = "/activity",
) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => handler(String(input))),
  );
  return renderActivity(initial);
}
