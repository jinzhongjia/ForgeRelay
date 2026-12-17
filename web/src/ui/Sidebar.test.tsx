import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { MemoryRouter, Route } from "@solidjs/router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isNavActive, NAV_ITEMS, Sidebar } from "./Sidebar";
import { I18nProvider } from "../i18n";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// B1: the root item must not prefix-match every page.
describe("isNavActive", () => {
  it("matches '/' exactly only", () => {
    expect(isNavActive("/", "/")).toBe(true);
    expect(isNavActive("/", "/devices")).toBe(false);
    expect(isNavActive("/", "/activity/run-1")).toBe(false);
    expect(isNavActive("/", "/config/new")).toBe(false);
  });

  it("prefix-matches section pages, including nested routes", () => {
    expect(isNavActive("/devices", "/devices")).toBe(true);
    expect(isNavActive("/config", "/config/abc/revisions/2")).toBe(true);
    expect(isNavActive("/activity", "/activity/run-1")).toBe(true);
    expect(isNavActive("/activity", "/activityx")).toBe(false);
    expect(isNavActive("/devices", "/")).toBe(false);
  });

  it("includes the account security entry", () => {
    expect(NAV_ITEMS.map((item) => item.href)).toContain("/account");
    expect(NAV_ITEMS.map((item) => item.labelKey)).toContain("nav.account");
    expect(isNavActive("/account", "/account")).toBe(true);
  });
});

describe("Sidebar logout", () => {
  it("renders navigation labels in English through the i18n provider", () => {
    render(() => (
      <I18nProvider>
        <MemoryRouter>
          <Route
            path="/"
            component={() => (
              <Sidebar>
                <p>protected</p>
              </Sidebar>
            )}
          />
        </MemoryRouter>
      </I18nProvider>
    ));

    expect(screen.getByText("Account & security")).not.toBeNull();
    expect(screen.getByText("Devices")).not.toBeNull();
    expect(screen.getByRole("button", { name: /Sign out/ })).not.toBeNull();
  });

  it("posts to the logout endpoint and routes to the login page", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ ok: true }),
        } as unknown as Response;
      }),
    );

    function Homeish() {
      return (
        <Sidebar>
          <p>受保护内容</p>
        </Sidebar>
      );
    }
    function Loginish() {
      return <p>登录页面</p>;
    }

    render(() => (
      <MemoryRouter>
        <Route path="/" component={Homeish} />
        <Route path="/login" component={Loginish} />
      </MemoryRouter>
    ));

    expect(screen.getByText("账户与安全")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /退出登录/ }));

    await waitFor(() => {
      expect(screen.getByText("登录页面")).not.toBeNull();
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/panel/api/auth/logout");
    expect(calls[0]!.init?.method).toBe("POST");
    const headers = (calls[0]!.init?.headers ?? {}) as Record<string, string>;
    expect(headers["x-forge-csrf"]).toBe("1");
  });
});
