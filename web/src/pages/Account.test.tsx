import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountPage, CreateApiKeyDialog } from "./Account";

const API_KEY = "frk_test_secret_key_0123456789abcdef";
const LONG_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36";
const now = Date.now();

function fakeResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function inputById(id: string): HTMLInputElement {
  return document.getElementById(id) as HTMLInputElement;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("CreateApiKeyDialog", () => {
  it("shows the key once with the exact Keychain command and clears it on close", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          url,
          body: init?.body !== undefined ? JSON.parse(String(init.body)) : null,
        });
        if (url === "/panel/api/account/api-keys" && init?.method === "POST") {
          return fakeResponse(200, {
            ok: true,
            apiKey: API_KEY,
            id: "key-1",
            prefix: API_KEY.slice(0, 12),
            name: "本机调试",
            scopes: ["debug:read"],
            expiresAt: now + 30 * 86_400_000,
            createdAt: now,
          });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );

    const onClose = vi.fn();
    const onCreated = vi.fn();
    render(() => (
      <CreateApiKeyDialog open={true} onClose={onClose} onCreated={onCreated} />
    ));

    fireEvent.input(inputById("api-key-name"), { target: { value: "本机调试" } });
    fireEvent.input(inputById("api-key-code"), { target: { value: "123456" } });
    // Scope checkbox is checked by default; expiry defaults to 30 days.
    const scope = screen.getByLabelText(/debug:read/) as HTMLInputElement;
    expect(scope.checked).toBe(true);
    expect(inputById("api-key-expiry").value).toBe("30");

    fireEvent.click(screen.getByRole("button", { name: /创建密钥/ }));

    await waitFor(() => {
      expect(document.body.textContent).toContain(API_KEY);
    });
    expect(document.body.textContent).toContain(
      `security add-generic-password -U -s forge-relay -a debug-api-key -w '${API_KEY}'`,
    );
    expect(calls[0]!.body).toEqual({ name: "本机调试", code: "123456", expiresInDays: 30 });
    expect(onCreated).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain(API_KEY);
    expect(document.body.textContent).not.toContain("security add-generic-password");
  });
});

describe("AccountPage data sections", () => {
  it("lists sessions (current marked, UA shortened) and API keys (prefix, scopes, expiry)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/panel/api/account/sessions") {
          return fakeResponse(200, {
            sessions: [
              {
                id: "hash-current",
                createdAt: now - 3_600_000,
                lastSeenAt: now - 60_000,
                idleExpiresAt: now + 3_600_000,
                expiresAt: now + 86_400_000,
                ip: "203.0.113.7",
                userAgent: LONG_UA,
                current: true,
              },
              {
                id: "hash-other",
                createdAt: now - 86_400_000,
                lastSeenAt: now - 3_600_000,
                idleExpiresAt: now + 3_600_000,
                expiresAt: now + 86_400_000,
                ip: "198.51.100.2",
                userAgent: "curl/8.0",
                current: false,
              },
            ],
          });
        }
        if (url === "/panel/api/account/api-keys") {
          return fakeResponse(200, {
            apiKeys: [
              {
                id: "key-1",
                name: "本机调试",
                prefix: "frk_test_sec",
                scopes: ["debug:read"],
                expiresAt: now + 30 * 86_400_000,
                lastUsedAt: null,
                lastUsedIp: null,
                createdAt: now - 86_400_000,
                revokedAt: null,
              },
            ],
          });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );

    render(() => <AccountPage />);

    await waitFor(() => {
      expect(screen.getByText("当前会话")).not.toBeNull();
    });
    expect(document.body.textContent).toContain("203.0.113.7");
    // Full UA stays available via title; the cell shows a shortened form.
    const uaCell = screen.getByTitle(LONG_UA);
    expect(uaCell.textContent).not.toBe(LONG_UA);
    expect((uaCell.textContent ?? "").endsWith("…")).toBe(true);

    await waitFor(() => {
      expect(screen.getByText("debug:read")).not.toBeNull();
    });
    expect(document.body.textContent).toContain("frk_test_sec");
    expect(document.body.textContent).toContain("从未使用");
    expect(screen.getByText("退出其他所有会话")).not.toBeNull();
  });
});
