import { cleanup, render, screen, waitFor } from "@solidjs/testing-library";
import { MemoryRouter, Route } from "@solidjs/router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthGate } from "./AuthGate";

function fakeResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function stubMe(status: number, body: unknown) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === "/panel/api/auth/me") return fakeResponse(status, body);
    return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderGate() {
  render(() => (
    <MemoryRouter root={AuthGate}>
      <Route path="/" component={() => <p>受保护首页</p>} />
      <Route path="/login" component={() => <p>登录页</p>} />
      <Route path="/setup" component={() => <p>设置页</p>} />
    </MemoryRouter>
  ));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AuthGate routing", () => {
  it("routes a 401 probe to the login page", async () => {
    stubMe(401, { username: null, setupRequired: false });
    renderGate();
    await waitFor(() => {
      expect(screen.getByText("登录页")).not.toBeNull();
    });
    expect(screen.queryByText("受保护首页")).toBeNull();
  });

  it("routes setupRequired to the setup page", async () => {
    stubMe(401, { username: null, setupRequired: true });
    renderGate();
    await waitFor(() => {
      expect(screen.getByText("设置页")).not.toBeNull();
    });
    expect(screen.queryByText("受保护首页")).toBeNull();
    expect(screen.queryByText("登录页")).toBeNull();
  });

  it("renders the app for a valid session", async () => {
    stubMe(200, { username: "jinzhongjia", setupRequired: false });
    renderGate();
    await waitFor(() => {
      expect(screen.getByText("受保护首页")).not.toBeNull();
    });
    expect(screen.getByText("账户与安全")).not.toBeNull();
  });
});
