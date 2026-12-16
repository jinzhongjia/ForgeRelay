import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PartialsPage } from "./Partials";
import { ToastProvider } from "../ui/Toast";

const SUMMARY = {
  path: "partials/shared.md",
  version: 2,
  contentHash: "b".repeat(64),
  updatedAt: 1_700_000_060_000,
  updatedBy: "alice",
  bytes: 20,
};

const DETAIL = {
  ...SUMMARY,
  content: "new line\nshared tail",
};

const DELETED_SUMMARY = {
  path: "partials/old.md",
  version: 3,
  contentHash: "c".repeat(64),
  updatedAt: 1_700_000_120_000,
  updatedBy: "bob",
  bytes: 12,
  deleted: true as const,
};

const REVISION_1 = {
  path: "partials/shared.md",
  version: 1,
  content: "old line\nshared tail",
  contentHash: "a".repeat(64),
  createdAt: 1_700_000_000_000,
  createdBy: "jinzhongjia",
  deleted: false,
};

const REVISION_2 = {
  path: "partials/shared.md",
  version: 2,
  content: "new line\nshared tail",
  contentHash: "b".repeat(64),
  createdAt: 1_700_000_060_000,
  createdBy: "alice",
  deleted: false,
};

interface RecordedCall {
  url: string;
  method: string;
  body: unknown;
}

let calls: RecordedCall[] = [];
let putStatus = 200;
let deleteStatus = 200;
let restoreStatus = 200;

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
  restoreStatus = 200;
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
      if (url === "/panel/api/partials?includeDeleted=1" && method === "GET") {
        return fakeResponse(200, { partials: [SUMMARY], deleted: [DELETED_SUMMARY] });
      }
      if (url === "/panel/api/partials/partials%2Fshared.md" && method === "GET") {
        return fakeResponse(200, DETAIL);
      }
      if (url === "/panel/api/partials/partials%2Fshared.md?revisions" && method === "GET") {
        return fakeResponse(200, {
          revisions: [
            {
              version: 2,
              contentHash: "b".repeat(64),
              createdAt: REVISION_2.createdAt,
              createdBy: "alice",
              deleted: false,
              bytes: 20,
            },
            {
              version: 1,
              contentHash: "a".repeat(64),
              createdAt: REVISION_1.createdAt,
              createdBy: "jinzhongjia",
              deleted: false,
              bytes: 20,
            },
          ],
        });
      }
      if (url === "/panel/api/partials/partials%2Fshared.md?version=1" && method === "GET") {
        return fakeResponse(200, REVISION_1);
      }
      if (url === "/panel/api/partials/partials%2Fshared.md?version=2" && method === "GET") {
        return fakeResponse(200, REVISION_2);
      }
      if (url === "/panel/api/partials/partials%2Fshared.md?restore" && method === "POST") {
        if (restoreStatus !== 200) {
          return fakeResponse(restoreStatus, {
            error: {
              code: "conflict",
              message: "prompt partial version conflict",
              details: { currentVersion: 9 },
            },
          });
        }
        return fakeResponse(200, { path: SUMMARY.path, version: 3 });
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
        return fakeResponse(200, { path: SUMMARY.path, version: 3, contentHash: "d".repeat(64) });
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
      expect(textarea.value).toBe("new line\nshared tail");
    });
    fireEvent.input(textarea, { target: { value: "Shared v2 ${{ event.title }}" } });

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      const put = calls.find((call) => call.method === "PUT");
      expect(put?.body).toEqual({
        content: "Shared v2 ${{ event.title }}",
        baseVersion: 2,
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
        "new line",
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
    expect(del?.body).toEqual({ baseVersion: 2 });
  });

  it("shows deleted partials in their own section", async () => {
    renderPage();
    await waitFor(() => {
      expect(document.body.textContent).toContain("已删除片段");
      expect(document.body.textContent).toContain("partials/old.md");
    });
    const list = calls.find(
      (call) => call.method === "GET" && call.url === "/panel/api/partials?includeDeleted=1",
    );
    expect(list).toBeDefined();
  });

  it("history lists revisions, diffs the selected one against current, and restores it", async () => {
    renderPage();
    await waitFor(() => {
      expect(document.body.textContent).toContain("partials/shared.md");
    });

    // First 历史 button belongs to the live row (the deleted row's is second).
    fireEvent.click(screen.getAllByRole("button", { name: /历史/ })[0] as HTMLElement);

    await waitFor(() => {
      expect(document.body.textContent).toContain("历史版本 · partials/shared.md");
      expect(document.body.textContent).toContain("alice");
      expect(document.body.textContent).toContain("jinzhongjia");
    });

    fireEvent.click(screen.getByRole("button", { name: /^v1/ }));

    await waitFor(() => {
      expect(document.body.textContent).toContain("+ old line");
      expect(document.body.textContent).toContain("- new line");
      expect(document.body.textContent).toContain("shared tail");
    });

    fireEvent.click(screen.getByRole("button", { name: "恢复此版本" }));
    await waitFor(() => {
      expect(document.body.textContent).toContain("恢复片段版本");
    });
    fireEvent.click(screen.getByRole("button", { name: "确认恢复" }));

    await waitFor(() => {
      const restore = calls.find((call) => call.method === "POST");
      expect(restore?.url).toBe("/panel/api/partials/partials%2Fshared.md?restore");
      expect(restore?.body).toEqual({ version: 1, baseVersion: 2 });
    });
    // Success refreshes the list.
    await waitFor(() => {
      const listCalls = calls.filter(
        (call) => call.method === "GET" && call.url === "/panel/api/partials?includeDeleted=1",
      );
      expect(listCalls.length).toBeGreaterThanOrEqual(2);
    });
  });

  it("restore 409 tells the user the content changed meanwhile and to reload", async () => {
    restoreStatus = 409;
    renderPage();
    await waitFor(() => {
      expect(document.body.textContent).toContain("partials/shared.md");
    });
    fireEvent.click(screen.getAllByRole("button", { name: /历史/ })[0] as HTMLElement);
    await waitFor(() => {
      expect(document.body.textContent).toContain("历史版本 · partials/shared.md");
      // jinzhongjia only appears once the revision list has loaded.
      expect(document.body.textContent).toContain("jinzhongjia");
    });
    fireEvent.click(screen.getByRole("button", { name: /^v1/ }));
    await waitFor(() => {
      expect(document.body.textContent).toContain("+ old line");
    });
    fireEvent.click(screen.getByRole("button", { name: "恢复此版本" }));
    fireEvent.click(screen.getByRole("button", { name: "确认恢复" }));

    await waitFor(() => {
      expect(document.body.textContent).toContain("内容已变化");
      expect(document.body.textContent).toContain("请重新加载");
      expect(document.body.textContent).toContain("v9");
    });
  });
});
