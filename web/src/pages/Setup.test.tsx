import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { MemoryRouter, Route } from "@solidjs/router";
import type { MemoryHistory } from "@solidjs/router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SetupPage } from "./Setup";

const RECOVERY_CODES = [
  "AAAA-BBBB-1111",
  "CCCC-DDDD-2222",
  "EEEE-FFFF-3333",
  "GGGG-HHHH-4444",
  "IIII-JJJJ-5555",
  "KKKK-LLLL-6666",
  "MMMM-NNNN-7777",
  "OOOO-PPPP-8888",
  "QQQQ-RRRR-9999",
  "SSSS-TTTT-0000",
];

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

describe("SetupPage flow", () => {
  it("enrolls TOTP, shows recovery codes once, and requires the saved checkbox", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url === "/panel/api/auth/setup/start") {
        return fakeResponse(200, {
          username: "jinzhongjia",
          secret: "JBSWY3DPEHPK3PXP",
          otpauthUrl:
            "otpauth://totp/ForgeRelay:jinzhongjia?secret=JBSWY3DPEHPK3PXP&issuer=ForgeRelay",
          expiresAt: Date.now() + 600_000,
        });
      }
      if (url === "/panel/api/auth/setup/finish") {
        return fakeResponse(200, {
          ok: true,
          username: "jinzhongjia",
          recoveryCodes: RECOVERY_CODES,
        });
      }
      return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(() => (
      <MemoryRouter history={makeHistory("/setup")}>
        <Route path="/setup" component={SetupPage} />
        <Route path="/" component={() => <p>面板首页</p>} />
      </MemoryRouter>
    ));

    fireEvent.input(inputById("setup-token"), { target: { value: "setup-token-value" } });
    fireEvent.input(inputById("setup-password"), { target: { value: "correct-horse-12" } });
    fireEvent.input(inputById("setup-password-confirm"), {
      target: { value: "correct-horse-12" },
    });
    fireEvent.click(screen.getByRole("button", { name: "继续绑定验证器" }));

    // Enrollment step: grouped secret + QR (svg only).
    await waitFor(() => {
      expect(document.body.textContent).toContain("JBSW Y3DP EHPK 3PXP");
    });
    expect(document.querySelector("svg.qr-code")).not.toBeNull();
    expect(document.querySelector("img")).toBeNull();

    fireEvent.input(inputById("setup-totp-code"), { target: { value: "654321" } });

    // Recovery step: all 10 codes shown, continue blocked until the checkbox.
    await waitFor(() => {
      expect(document.body.textContent).toContain(RECOVERY_CODES[0]);
    });
    for (const code of RECOVERY_CODES) {
      expect(document.body.textContent).toContain(code);
    }
    const done = screen.getByRole("button", { name: "进入面板" }) as HTMLButtonElement;
    expect(done.disabled).toBe(true);

    const checkbox = screen.getByLabelText(/我已保存恢复码/) as HTMLInputElement;
    fireEvent.click(checkbox);
    await waitFor(() => {
      expect(done.disabled).toBe(false);
    });

    fireEvent.click(done);
    await waitFor(() => {
      expect(screen.getByText("面板首页")).not.toBeNull();
    });
    // Secrets are gone from the DOM after leaving the setup page.
    expect(document.body.textContent).not.toContain(RECOVERY_CODES[0]);
    expect(document.body.textContent).not.toContain("JBSWY3DPEHPK3PXP");
  });
});
