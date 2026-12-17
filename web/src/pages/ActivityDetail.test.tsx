import type { ExecutionSummary, RunDetailResponse } from "../../../src/panel/api/types";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { MemoryRouter, Route } from "@solidjs/router";
import type { MemoryHistory } from "@solidjs/router";
import { render as renderSolid } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errorCodeLabelFor, stepReasonLabelFor } from "../ui/status";
import {
  ActivityDetailPage,
  agentLabel,
  buildTimeline,
  parseRunContext,
  paseoHref,
  paseoOpenHint,
  RunContext,
  selectMainPaseoExecution,
  SENT_PROMPT_LONG_CHARS,
  SentPromptDetails,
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
    expect(steps.map((s) => [s.labelKey, s.state])).toEqual([
      ["activityDetail.timelineAccepted", "done"],
      ["activityDetail.timelineRouted", "done"],
      ["activityDetail.timelineDispatched", "todo"],
      ["activityDetail.timelineRunning", "todo"],
      ["activityDetail.timelineFinished", "todo"],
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
    expect(last.labelKey).not.toBe("activityDetail.timelineAccepted");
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

function executionSummary(
  status: string,
  overrides: Partial<ExecutionSummary> = {},
): ExecutionSummary {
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
    output: null,
    error: null,
    sentPrompt: { status: "not_sent" as const },
    paseoLink: null,
    autoArchive: false,
    background: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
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

describe("open in Paseo link (issue #5)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function detailWithExecutions(executions: ExecutionSummary[]): RunDetailResponse {
    const detail = detailWith({
      status: "running",
      dispatchedAt: 1_700_000_000_000,
      startedAt: 1_700_000_001_000,
      finishedAt: null,
    });
    detail.executions = executions;
    return detail;
  }

  function mockDetail(detail: RunDetailResponse): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/panel/api/runs/run-1") return fakeResponse(200, detail);
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );
  }

  function renderDetail() {
    return render(() => (
      <MemoryRouter history={makeHistory("/activity/run-1")}>
        <Route path="/activity/:runId" component={ActivityDetailPage} />
      </MemoryRouter>
    ));
  }

  it("renders the main button-style link and a small row link only for valid paseo://h/ values", async () => {
    const link = "paseo://h/machine-1/agent/agent-1";
    mockDetail(
      detailWithExecutions([
        executionSummary("succeeded", { id: "exec-1", paseoLink: link, autoArchive: true }),
      ]),
    );
    renderDetail();
    await waitFor(() => {
      expect(screen.getAllByRole("link", { name: "在 Paseo 中打开" })).toHaveLength(2);
    });
    const links = screen.getAllByRole("link", { name: "在 Paseo 中打开" });
    for (const anchor of links) {
      expect(anchor.getAttribute("href")).toBe(link);
      expect(anchor.getAttribute("rel")).toBe("noreferrer");
      expect(anchor.hasAttribute("target")).toBe(false);
    }
    expect(links[0]?.className).toContain("btn");
    expect(document.body.textContent).toContain("需要在这台电脑上安装 Paseo 应用");
    expect(document.body.textContent).toContain("工作区可能已自动归档");
    expect(document.body.textContent).not.toContain("显示后台任务");
    cleanup();

    for (const invalid of [
      "https://evil.example/agent",
      "paseo://evil/machine-1/agent/agent-1",
      "javascript:alert(1)",
      "",
    ]) {
      mockDetail(detailWithExecutions([executionSummary("running", { paseoLink: invalid })]));
      renderDetail();
      await waitFor(() => {
        expect(screen.getByRole("heading", { name: "时间线" })).not.toBeNull();
      });
      expect(screen.queryByRole("link", { name: "在 Paseo 中打开" })).toBeNull();
      expect(document.body.textContent).not.toContain("需要在这台电脑上安装 Paseo 应用");
      expect(document.body.textContent).not.toContain("显示后台任务");
      expect(document.body.textContent).not.toContain("工作区可能已自动归档");
      cleanup();
    }
  });

  it("selects the newest live linked execution for the main link, falling back to newest linked", async () => {
    const olderLive = executionSummary("running", {
      id: "exec-old-live",
      paseoLink: "paseo://h/machine-1/agent/agent-live-1",
      createdAt: 100,
    });
    const newerLive = executionSummary("spawning", {
      id: "exec-new-live",
      paseoLink: "paseo://h/machine-1/agent/agent-live-2",
      createdAt: 300,
    });
    const newestTerminal = executionSummary("succeeded", {
      id: "exec-terminal",
      paseoLink: "paseo://h/machine-1/agent/agent-terminal",
      createdAt: 400,
    });
    const newestUnlinked = executionSummary("running", {
      id: "exec-no-link",
      paseoLink: null,
      createdAt: 500,
    });
    const all = [olderLive, newerLive, newestTerminal, newestUnlinked];
    expect(selectMainPaseoExecution(all)?.id).toBe("exec-new-live");
    expect(selectMainPaseoExecution([olderLive, newestTerminal])?.id).toBe("exec-old-live");
    expect(selectMainPaseoExecution([newestTerminal, olderLive])?.id).toBe("exec-old-live");
    expect(selectMainPaseoExecution([newestTerminal, newestUnlinked])?.id).toBe("exec-terminal");
    expect(selectMainPaseoExecution([newestUnlinked])).toBeNull();
    expect(paseoHref("paseo://h/x/agent/y")).toBe("paseo://h/x/agent/y");
    expect(paseoHref("paseo://h/")).toBe("paseo://h/");
    expect(paseoHref("PASEO://h/x/agent/y")).toBeNull();
    expect(paseoHref("https://paseo://h/x")).toBeNull();
    expect(paseoHref(null)).toBeNull();

    mockDetail(detailWithExecutions(all));
    renderDetail();
    await waitFor(() => {
      expect(document.querySelector("a.btn[href^='paseo://']")).not.toBeNull();
    });
    const mainAnchor = document.querySelector("a.btn[href^='paseo://']") as HTMLAnchorElement;
    expect(mainAnchor.getAttribute("href")).toBe("paseo://h/machine-1/agent/agent-live-2");
    const rowHrefs = screen
      .getAllByRole("link", { name: "在 Paseo 中打开" })
      .slice(1)
      .map((anchor) => anchor.getAttribute("href"));
    expect(rowHrefs).toEqual([
      "paseo://h/machine-1/agent/agent-live-1",
      "paseo://h/machine-1/agent/agent-live-2",
      "paseo://h/machine-1/agent/agent-terminal",
    ]);
  });

  it("shows background and terminal auto-archive hints only when applicable", async () => {
    expect(paseoOpenHint(executionSummary("running"))).not.toContain("显示后台任务");
    expect(paseoOpenHint(executionSummary("running"))).not.toContain("工作区可能已自动归档");
    const backgroundLive = paseoOpenHint(
      executionSummary("running", { background: true, autoArchive: true }),
    );
    expect(backgroundLive).toContain("该任务在 Paseo 中默认隐藏，需要打开“显示后台任务”");
    expect(backgroundLive).not.toContain("工作区可能已自动归档");
    const archivedTerminal = paseoOpenHint(
      executionSummary("cancelled", { background: true, autoArchive: true }),
    );
    expect(archivedTerminal).toContain("显示后台任务");
    expect(archivedTerminal).toContain("工作区可能已自动归档");

    mockDetail(
      detailWithExecutions([
        executionSummary("running", {
          id: "exec-bg",
          paseoLink: "paseo://h/machine-1/agent/agent-bg",
          background: true,
          autoArchive: true,
        }),
      ]),
    );
    renderDetail();
    await waitFor(() => {
      expect(screen.getAllByRole("link", { name: "在 Paseo 中打开" })).toHaveLength(2);
    });
    expect(document.body.textContent).toContain("显示后台任务");
    expect(document.body.textContent).not.toContain("工作区可能已自动归档");
  });

  it("does not let the SPA router default-prevent the custom-scheme anchor click", async () => {
    mockDetail(
      detailWithExecutions([
        executionSummary("running", {
          paseoLink: "paseo://h/machine-1/agent/agent-1",
        }),
      ]),
    );
    renderDetail();
    await waitFor(() => {
      expect(screen.getAllByRole("link", { name: "在 Paseo 中打开" })).toHaveLength(2);
    });
    const anchor = screen.getAllByRole("link", { name: "在 Paseo 中打开" })[0]!;
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    // jsdom logs a "navigation not implemented" error once the un-prevented
    // custom-scheme default action runs; silence only that expected noise.
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const notCancelled = anchor.dispatchEvent(event);
    consoleError.mockRestore();
    expect(event.defaultPrevented).toBe(false);
    expect(notCancelled).toBe(true);
  });
});

describe("sent prompt details (issue #35)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows parts in order as plain text, collapsed, with one copy action for the exact concatenation", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const prefix = "Hub execution: exec-1\n";
    const step = 'Step with <img src="x" onerror="alert(1)"> and <script>bad()</script>';
    const suffix = "\n\n---\nHub instructions";
    render(() => (
      <SentPromptDetails
        executionId="exec-1"
        sentPrompt={{ status: "sent", prefix, step, suffix }}
      />
    ));
    const details = document.querySelector("details") as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")?.textContent).toContain("实际发送的提示词");
    expect(details.textContent).toContain("Hub 附加内容（开头）");
    expect(details.textContent).toContain("步骤提示词");
    expect(details.textContent).toContain("Hub 附加内容（结尾）");
    // Plain text only: no HTML/markdown rendering.
    expect(details.querySelector("img")).toBeNull();
    expect(details.querySelector("script")).toBeNull();
    const pres = Array.from(details.querySelectorAll("pre")).map((pre) => pre.textContent ?? "");
    expect(pres).toEqual([prefix, step, suffix]);

    const copyButton = Array.from(details.querySelectorAll("button")).find((button) =>
      (button.textContent ?? "").includes("复制完整提示词"),
    );
    expect(copyButton).toBeDefined();
    fireEvent.click(copyButton!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(prefix + step + suffix));
  });

  it("collapses long parts behind an expand action", () => {
    const longStep = "x".repeat(SENT_PROMPT_LONG_CHARS + 1);
    render(() => (
      <SentPromptDetails
        executionId="exec-long"
        sentPrompt={{ status: "sent", prefix: "", step: longStep, suffix: "\n\nsuffix" }}
      />
    ));
    expect(document.body.textContent).toContain("内容较长");
    expect(document.body.textContent).not.toContain(longStep);
    fireEvent.click(screen.getByRole("button", { name: "展开" }));
    expect(document.body.textContent).toContain(longStep);
    expect(screen.getByRole("button", { name: "收起" })).not.toBeNull();
  });

  it("shows 未发送 / 无记录（升级前的执行） states without any prompt content", () => {
    render(() => (
      <>
        <SentPromptDetails executionId="exec-not-sent" sentPrompt={{ status: "not_sent" }} />
        <SentPromptDetails executionId="exec-no-record" sentPrompt={{ status: "no_record" }} />
      </>
    ));
    const details = Array.from(document.querySelectorAll("details"));
    expect(details).toHaveLength(2);
    expect(details[0]?.textContent).toContain("未发送");
    expect(details[0]?.querySelector("pre")).toBeNull();
    expect(details[1]?.textContent).toContain("无记录（升级前的执行）");
    expect(details[1]?.querySelector("pre")).toBeNull();
  });
});

describe("error code labels", () => {
  it("translates stopped_by_user to readable Chinese and leaves unknown codes raw", () => {
    expect(errorCodeLabelFor("stopped_by_user")).toBe("已被手动停止");
    expect(errorCodeLabelFor("stopped_by_user")).not.toContain("stopped_by_user");
    expect(errorCodeLabelFor("some_new_code")).toBe("some_new_code");
    expect(errorCodeLabelFor("condition_evaluation_failed")).toBe("步骤条件求值失败");
  });

  it("translates skip reasons and leaves unknown reasons raw", () => {
    expect(stepReasonLabelFor("condition_false")).toBe("条件不成立");
    expect(stepReasonLabelFor("other_reason")).toBe("other_reason");
  });
});
