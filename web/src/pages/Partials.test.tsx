import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PartialsPage } from "./Partials";
import { ToastProvider } from "../ui/Toast";

const SUMMARY = {
  path: "partials/shared.md",
  version: 1,
  contentHash: "a".repeat(64),
  updatedAt: 1_700_000_000_000,
  updatedBy: "jinzhongjia",
  bytes: 22,
};

const DETAIL = {
  ...SUMMARY,
  content: "Shared ${{ event.title }}",
};

interface RecordedCall {
  url: string;
  method: string;
  body: unknown;
}

let calls: RecordedCall[] = [];
let putStatus = 200;
let deleteStatus = 200;

function fakeResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

beforeEach(() => {
  calls = [];
  putStatus = 200;
  deleteStatus = 200;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({
        url,
        method,
        body: init?.body !== undefined ? JSON.parse(String(init.body)) : null,
      });
      if (url === "/panel/api/partials" && method === "GET") {
        return fakeResponse(200, { partials: [SUMMARY] });
      }
      if (url === "/panel/api/partials/partials%2Fshared.md" && method === "GET") {
        return fakeResponse(200, DETAIL);
      }
      if (url === "/panel/api/partials/partials%2Fshared.md" && method === "PUT") {
        if (putStatus !== 200) {
          return fakeResponse(putStatus, {
            error: {
              code: "conflict",
              message: "prompt partial version conflict",
              details: { currentVersion: 9 },
            },
          });
        }
        return fakeResponse(200, { path: SUMMARY.path, version: 2, contentHash: "b".repeat(64) });
      }
      if (url === "/panel/api/partials/partials%2Fshared.md" && method === "DELETE") {
        if (deleteStatus !== 200) {
          return fakeResponse(deleteStatus, {
            error: {
              code: "partial_in_use",
              message: "prompt partial is still included by an active config",
              details: {
                usages: [
                  { projectId: "project-1", repo: "owner/repo", trigger: "fix", step: "fix" },
                ],
              },
            },
          });
        }
        return fakeResponse(200, { ok: true, path: SUMMARY.path, deleted: true });
      }
      return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderPage() {
  return render(() => (
    <ToastProvider>
      <PartialsPage />
    </ToastProvider>
  ));
}

describe("PartialsPage", () => {
  it("lists partials, edits one with its baseVersion, and saves", async () => {
    renderPage();

    await waitFor(() => {
      expect(document.body.textContent).toContain("partials/shared.md");
    });

    fireEvent.click(screen.getByRole("button", { name: /编辑/ }));

    const textarea = document.getElementById("partial-content") as HTMLTextAreaElement;
    await waitFor(() => {
      expect(textarea.value).toBe("Shared ${{ event.title }}");
    });
    fireEvent.input(textarea, { target: { value: "Shared v2 ${{ event.title }}" } });

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      const put = calls.find((call) => call.method === "PUT");
      expect(put?.body).toEqual({
        content: "Shared v2 ${{ event.title }}",
        baseVersion: 1,
        note: null,
      });
    });
  });

  it("surfaces a 409 version conflict on save", async () => {
    putStatus = 409;
    renderPage();

    await waitFor(() => {
      expect(document.body.textContent).toContain("partials/shared.md");
    });
    fireEvent.click(screen.getByRole("button", { name: /编辑/ }));
    await waitFor(() => {
      expect((document.getElementById("partial-content") as HTMLTextAreaElement).value).toContain(
        "Shared",
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(document.body.textContent).toContain("版本冲突");
      expect(document.body.textContent).toContain("v9");
    });
  });

  it("surfaces the in-use list when deletion is refused", async () => {
    deleteStatus = 409;
    renderPage();

    await waitFor(() => {
      expect(document.body.textContent).toContain("partials/shared.md");
    });
    fireEvent.click(screen.getByRole("button", { name: /删除/ }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));

    await waitFor(() => {
      expect(document.body.textContent).toContain("仍被以下生效配置引用");
      expect(document.body.textContent).toContain("owner/repo");
    });
    const del = calls.find((call) => call.method === "DELETE");
    expect(del?.body).toEqual({ baseVersion: 1 });
  });
});
