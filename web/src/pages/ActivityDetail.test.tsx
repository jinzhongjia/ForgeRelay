import type { RunDetailResponse } from "../../../src/panel/api/types";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { MemoryRouter, Route } from "@solidjs/router";
import type { MemoryHistory } from "@solidjs/router";
import { render as renderSolid } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errorCodeLabelFor } from "../ui/status";
import {
  ActivityDetailPage,
  agentLabel,
  buildTimeline,
  parseRunContext,
  RunContext,
  triggerItemText,
  uniqueAgentLabels,
} from "./ActivityDetail";

// S2 (web side): the timeline must not mark stages done before they
// happened, and the final step shows the real terminal status only.
function detailWith(overrides: {
  status: string;
  dispatchedAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  routed?: boolean;
}): RunDetailResponse {
  const t = 1_700_000_000_000;
  return {
    run: {
      id: "run-1",
      receiptId: "receipt-1",
      projectId: "project-1",
      configVersion: 1,
      triggerName: "fix",
      status: overrides.status,
      repoFullName: "owner/repo",
      installationId: 42,
      itemNumber: 7,
      commentId: null,
      inputs: {},
      prompt: "fix it",
      context: "",
      error: null,
      queuedNoticeSent: false,
      debounceUntil: null,
      startupDeadlineAt: null,
      deadlineAt: t + 3_600_000,
      dispatchedAt: overrides.dispatchedAt,
      startedAt: overrides.startedAt,
      finishedAt: overrides.finishedAt,
      createdAt: t,
      updatedAt: t,
    },
    trigger: {
      eventName: "issue_comment",
      action: "created",
      senderLogin: "alice",
      receivedAt: t,
      itemType: "issue",
      itemNumber: 7,
      title: "Fix the widget",
      url: "https://github.com/owner/repo/issues/7",
      actor: "alice",
      labels: ["bug"],
      headSha: null,
      isPullRequest: false,
    },
    routing:
      overrides.routed === false
        ? null
        : {
            source: "explicit",
            environment: "linux",
            daemonSlug: "linux-box",
            confidence: null,
            reason: null,
            model: null,
            createdAt: t + 1_000,
          },
    stepRuns: [],
    executions: [],
  };
}

describe("activity detail enrichment", () => {
  it("formats the agent provider/model/mode and thinking selection", () => {
    expect(agentLabel(null)).toBe("—");
    expect(
      agentLabel({ provider: "claude", model: null, mode: null, thinkingOptionId: null }),
    ).toBe("claude · 默认模型");
    expect(
      agentLabel({
        provider: "claude",
        model: "sonnet",
        mode: "bypassPermissions",
        thinkingOptionId: "high",
      }),
    ).toBe("claude · sonnet · bypassPermissions · 思考:high");
  });

  it("deduplicates agent labels in input order", () => {
    const agent = { provider: "claude", model: "sonnet", mode: null, thinkingOptionId: null };
    expect(
      uniqueAgentLabels([
        { agent },
        { agent: null },
        { agent },
        { agent: { ...agent, model: "opus" } },
      ]),
    ).toEqual(["claude · sonnet", "claude · opus"]);
  });

  it("labels the triggering item as an issue or PR with repo#number", () => {
    const base = detailWith({
      status: "running",
      dispatchedAt: null,
      startedAt: null,
      finishedAt: null,
    });
    expect(triggerItemText(base.trigger, "owner/repo")).toBe("Issue · owner/repo#7");
    expect(
      triggerItemText(
        { ...base.trigger, itemType: "pull_request", isPullRequest: true },
        "owner/repo",
      ),
    ).toBe("PR · owner/repo#7");
  });
});

describe("buildTimeline (S2)", () => {
  it("queued run with no execution: 已派发/运行中 are todo, final step carries no status pill", () => {
    const steps = buildTimeline(
      detailWith({ status: "queued", dispatchedAt: null, startedAt: null, finishedAt: null }),
    );
    expect(steps.map((s) => [s.label, s.state])).toEqual([
      ["已受理", "done"],
      ["已路由", "done"],
      ["已派发", "todo"],
      ["运行中", "todo"],
      ["已完成", "todo"],
    ]);
    const last = steps[steps.length - 1]!;
    expect(last.at).toBeNull();
    expect(last.detail).toBeUndefined();
  });

  it("accepted run: the final step does not stamp 已受理 as its status", () => {
    const steps = buildTimeline(
      detailWith({ status: "accepted", dispatchedAt: null, startedAt: null, finishedAt: null }),
    );
    const last = steps[steps.length - 1]!;
    expect(last.detail).toBeUndefined();
    expect(last.label).not.toBe("已受理");
  });

  it("running run: 运行中 is current once startedAt exists", () => {
    const steps = buildTimeline(
      detailWith({
        status: "running",
        dispatchedAt: 1_700_000_001_000,
        startedAt: 1_700_000_002_000,
        finishedAt: null,
      }),
    );
    expect(steps[2]?.state).toBe("done");
    expect(steps[3]?.state).toBe("current");
    expect(steps[4]?.state).toBe("todo");
    expect(steps[4]?.detail).toBeUndefined();
  });

  it("terminal run: final step is done and shows the real terminal status", () => {
    const steps = buildTimeline(
      detailWith({
        status: "succeeded",
        dispatchedAt: 1_700_000_001_000,
        startedAt: 1_700_000_002_000,
        finishedAt: 1_700_000_010_000,
      }),
    );
    const last = steps[steps.length - 1]!;
    expect(last.state).toBe("done");
    expect(last.at).toBe(1_700_000_010_000);
    expect(last.detail).toBe("succeeded");
    expect(steps[3]?.state).toBe("done");
  });

  it("failed run: final step shows failed, never the initial accepted status", () => {
    const steps = buildTimeline(
      detailWith({
        status: "failed",
        dispatchedAt: 1_700_000_001_000,
        startedAt: 1_700_000_002_000,
        finishedAt: 1_700_000_009_000,
      }),
    );
    const last = steps[steps.length - 1]!;
    expect(last.detail).toBe("failed");
    expect(last.detail).not.toBe("accepted");
  });
});

describe("run context", () => {
  const stored = JSON.stringify({
    number: 593,
    body: "line 1\nline 2",
    contextText: 'Title: t\n\nline 1\n<img src="x">',
  });

  it("separates the readable text from the indented record", () => {
    const view = parseRunContext(stored);
    expect(view.text).toBe('Title: t\n\nline 1\n<img src="x">');
    expect(view.isJson).toBe(true);
    expect(view.raw).toContain('\n  "number": 593,');
  });

  it("keeps contexts without readable text intact", () => {
    expect(parseRunContext("plain")).toEqual({ text: null, raw: "plain", isJson: false });
    expect(parseRunContext("")).toEqual({ text: null, raw: "", isJson: false });
    for (const value of ["{}", "null", '{"contextText":" "}', '{"contextText":1}']) {
      expect(parseRunContext(value).text).toBeNull();
    }
  });

  it("shows the text with real line breaks, as text only, and folds the record", () => {
    const root = document.createElement("div");
    const dispose = renderSolid(() => <RunContext context={stored} />, root);
    expect(root.querySelector("pre")?.textContent).toBe('Title: t\n\nline 1\n<img src="x">');
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("details")?.open).toBe(false);
    expect(root.querySelector("details pre")?.textContent).toContain('"number": 593');
    dispose();
  });
});

function executionSummary(status: string) {
  return {
    id: "exec-1",
    status,
    daemonId: "daemon-1",
    agentId: "agent-1",
    workspaceId: "ws-1",
    agent: { provider: "claude", model: "sonnet", mode: null, thinkingOptionId: null },
    startupDeadlineAt: 1_700_000_100_000,
    idleDeadlineAt: null,
    hardDeadlineAt: 1_700_003_600_000,
    lastActivityAt: null,
    summary: null,
    error: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
  };
}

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

describe("ActivityDetail manual stop action", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("running run: stop button confirms the consequence text, posts /stop, refetches and shows Chinese stopped_by_user", async () => {
    let stopped = false;
    let getCalls = 0;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        if (url === "/panel/api/runs/run-1/stop" && init?.method === "POST") {
          stopped = true;
          return fakeResponse(200, { ok: true, runId: "run-1" });
        }
        if (url === "/panel/api/runs/run-1") {
          getCalls += 1;
          const detail = detailWith({
            status: stopped ? "cancelled" : "running",
            dispatchedAt: 1_700_000_000_000,
            startedAt: 1_700_000_001_000,
            finishedAt: stopped ? 1_700_000_005_000 : null,
          });
          detail.executions = [
            {
              ...executionSummary(stopped ? "cancelled" : "running"),
              error: stopped ? "stopped_by_user" : null,
            },
          ];
          if (stopped) detail.run.error = "stopped_by_user";
          return fakeResponse(200, detail);
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );

    render(() => (
      <MemoryRouter history={makeHistory("/activity/run-1")}>
        <Route path="/activity/:runId" component={ActivityDetailPage} />
      </MemoryRouter>
    ));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "停止" })).not.toBeNull();
    });
    expect(screen.queryByRole("button", { name: "取消排队" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "确认停止" })).not.toBeNull();
    });
    const dialogText = document.body.textContent ?? "";
    expect(dialogText).toContain("Agent 会被中断");
    expect(dialogText).toContain("未完成的工作会保留在工作区");
    expect(dialogText).toContain("后续步骤不会再启动");

    fireEvent.click(screen.getByRole("button", { name: "确认停止" }));
    await waitFor(() => {
      expect(document.body.textContent).toContain("已被手动停止");
    });
    const stopCall = calls.find((call) => call.url === "/panel/api/runs/run-1/stop");
    expect(stopCall?.init?.method).toBe("POST");
    expect(JSON.parse(String(stopCall?.init?.body))).toEqual({});
    expect(getCalls).toBeGreaterThanOrEqual(2);
    expect(document.body.textContent).not.toContain("stopped_by_user");
  });

  it("queued/accepted keeps 取消排队 without live execution, and shows 停止 instead when a live execution exists", async () => {
    const details: Record<string, RunDetailResponse> = {
      "run-queued": detailWith({
        status: "queued",
        dispatchedAt: null,
        startedAt: null,
        finishedAt: null,
      }),
      "run-live": {
        ...detailWith({
          status: "accepted",
          dispatchedAt: 1_700_000_000_000,
          startedAt: null,
          finishedAt: null,
        }),
        executions: [executionSummary("spawning")],
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const match = /^\/panel\/api\/runs\/(.+)$/u.exec(String(input));
        const run = match?.[1] ?? "";
        return fakeResponse(200, details[run] ?? details["run-queued"]);
      }),
    );

    const { unmount } = render(() => (
      <MemoryRouter history={makeHistory("/activity/run-queued")}>
        <Route path="/activity/:runId" component={ActivityDetailPage} />
      </MemoryRouter>
    ));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "取消排队" })).not.toBeNull();
    });
    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();
    unmount();

    render(() => (
      <MemoryRouter history={makeHistory("/activity/run-live")}>
        <Route path="/activity/:runId" component={ActivityDetailPage} />
      </MemoryRouter>
    ));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "停止" })).not.toBeNull();
    });
    expect(screen.queryByRole("button", { name: "取消排队" })).toBeNull();
  });
});

describe("error code labels", () => {
  it("translates stopped_by_user to readable Chinese and leaves unknown codes raw", () => {
    expect(errorCodeLabelFor("stopped_by_user")).toBe("已被手动停止");
    expect(errorCodeLabelFor("stopped_by_user")).not.toContain("stopped_by_user");
    expect(errorCodeLabelFor("some_new_code")).toBe("some_new_code");
  });
});
