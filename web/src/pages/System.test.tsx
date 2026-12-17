import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../i18n";
import { SystemPage } from "./System";

function fakeResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function LocaleButton() {
  const i18n = useI18n();
  return (
    <button type="button" data-testid="switch-zh" onClick={() => i18n.setLocale("zh-CN")}>
      zh
    </button>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SystemPage i18n", () => {
  it("refetches server-localized checklist text when the panel language changes", async () => {
    const systemLocales: Array<string | null> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (url === "/panel/api/system") {
          const locale = headers["x-forge-locale"] ?? null;
          systemLocales.push(locale);
          return fakeResponse(200, {
            checklist: [
              {
                ok: true,
                label: locale === "zh-CN" ? "Webhook 密钥" : "Webhook secret",
                detail: locale === "zh-CN" ? "已设置" : "Configured",
              },
            ],
            lastSync: null,
            counts: {},
          });
        }
        if (url.startsWith("/panel/api/audit")) {
          return fakeResponse(200, { audit: [], nextCursor: null });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );

    render(() => (
      <I18nProvider>
        <LocaleButton />
        <SystemPage />
      </I18nProvider>
    ));

    await waitFor(() => expect(screen.getByText("Webhook secret")).not.toBeNull());
    fireEvent.click(screen.getByTestId("switch-zh"));
    await waitFor(() => expect(screen.getByText("Webhook 密钥")).not.toBeNull());
    expect(systemLocales).toEqual(["en", "zh-CN"]);
  });
});
