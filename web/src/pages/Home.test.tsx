import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { MemoryRouter, Route } from "@solidjs/router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { HomePage } from "./Home";

function fakeResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("HomePage counter links", () => {
  it("links devices, running, queued, today and unmatched counters to the matching views", async () => {
    const now = Date.UTC(2026, 4, 17, 12, 34, 56);
    const dayStart = Date.UTC(2026, 4, 17, 0, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/panel/api/overview") {
          return fakeResponse(200, {
            devicesOnline: 1,
            devicesTotal: 2,
            runningToday: 3,
            queuedToday: 4,
            todayRuns: 5,
            unmatched7d: 6,
            recentRuns: [],
          });
        }
        if (url === "/panel/api/inbox?limit=5") {
          return fakeResponse(200, { receipts: [], nextCursor: null });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );

    render(() => (
      <I18nProvider>
        <MemoryRouter>
          <Route path="/" component={HomePage} />
        </MemoryRouter>
      </I18nProvider>
    ));

    await waitFor(() => {
      expect(document.querySelector('a[href="/devices"]')).not.toBeNull();
    });
    const hrefs = [...document.querySelectorAll("a")].map((anchor) => anchor.getAttribute("href"));
    expect(hrefs).toContain("/devices");
    expect(hrefs).toContain(`/activity?status=running&from=${dayStart}`);
    expect(hrefs).toContain(`/activity?status=queued%2Caccepted&from=${dayStart}`);
    expect(hrefs).toContain(`/activity?from=${dayStart}`);
    expect(hrefs).toContain("/inbox");
  });
});
