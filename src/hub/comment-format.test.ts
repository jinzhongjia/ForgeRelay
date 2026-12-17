import { describe, expect, it } from "vitest";
import { HUB_REPLY_MARKER, formatHubComment, hubNotificationMarker } from "./comment-format";

describe("formatHubComment", () => {
  it("adds the completed footer, run link and hidden marker in English by default", () => {
    expect(
      formatHubComment("Fixed the bug.", {
        kind: "completed",
        runId: "12345678-1234-4000-8000-000000000000",
        executionId: "exec-1",
        publicUrl: "https://hub.example.com/",
      }),
    ).toBe(
      "Fixed the bug.\n\n---\n\n" +
        "🤖 ForgeRelay · ✅ Completed · [run 12345678](https://hub.example.com/panel/activity/12345678-1234-4000-8000-000000000000)\n\n" +
        HUB_REPLY_MARKER,
    );
  });

  it("uses distinct visible labels for in-progress replies, failures and notices", () => {
    const pin = {
      runId: "run-1",
      publicUrl: "https://hub.test",
    };
    expect(formatHubComment("working", { kind: "in_progress", ...pin })).toContain(
      "🤖 ForgeRelay · 💬 In progress · [run run-1](https://hub.test/panel/activity/run-1)",
    );
    expect(formatHubComment("Execution failed: boom", { kind: "failed", ...pin })).toContain(
      "🤖 ForgeRelay · ❌ Failed · [run run-1](https://hub.test/panel/activity/run-1)",
    );
    expect(formatHubComment("queued", { kind: "notice" })).toBe(
      `queued\n\n---\n\n🤖 ForgeRelay · ⚙️ System notice\n\n${HUB_REPLY_MARKER}`,
    );
  });

  it("embeds the per-notification marker immediately before the retained loop-guard marker", () => {
    const formatted = formatHubComment("done", {
      kind: "completed",
      runId: "run-1",
      notificationId: "notification-1",
    });
    const marker = hubNotificationMarker("notification-1");
    expect(formatted.endsWith(`${marker}\n${HUB_REPLY_MARKER}`)).toBe(true);
    expect(formatted).toContain(HUB_REPLY_MARKER);
  });

  it("can render the complete footer in Simplified Chinese", () => {
    expect(
      formatHubComment(
        "done",
        {
          kind: "completed",
          runId: "abcdef12-0000-4000-8000-000000000000",
          publicUrl: "not-a-url",
        },
        "zh-CN",
      ),
    ).toContain("🤖 ForgeRelay · ✅ 已完成 · 运行 abcdef12");
    expect(formatHubComment("queued", { kind: "notice" }, "zh-CN")).toBe(
      `queued\n\n---\n\n🤖 ForgeRelay · ⚙️ 系统通知\n\n${HUB_REPLY_MARKER}`,
    );
  });

  it("removes a trailing marker before appending the canonical footer once", () => {
    const body = `old text\n\n${HUB_REPLY_MARKER}`;
    const formatted = formatHubComment(body, { kind: "notice" });
    expect(formatted).toBe(
      `old text\n\n---\n\n🤖 ForgeRelay · ⚙️ System notice\n\n${HUB_REPLY_MARKER}`,
    );
    expect(formatted.split(HUB_REPLY_MARKER)).toHaveLength(2);
  });

  it("falls back to a short id without an http(s) public URL", () => {
    expect(
      formatHubComment("done", {
        kind: "completed",
        runId: "abcdef12-0000-4000-8000-000000000000",
        publicUrl: "not-a-url",
      }),
    ).toContain("🤖 ForgeRelay · ✅ Completed · run abcdef12");
    expect(
      formatHubComment("done", {
        kind: "completed",
        runId: "abcdef12-0000-4000-8000-000000000000",
      }),
    ).not.toContain("](/panel/activity/");
  });

  it("renders execution-only references and empty bodies", () => {
    expect(
      formatHubComment("", {
        kind: "failed",
        executionId: "exec-12345678",
      }),
    ).toBe(`🤖 ForgeRelay · ❌ Failed · execution exec-123\n\n${HUB_REPLY_MARKER}`);
  });

  it("never puts an @mention in the footer", () => {
    const formatted = formatHubComment("hi", {
      kind: "notice",
      runId: "run-1",
      publicUrl: "https://hub.test",
    });
    expect(formatted).not.toContain("@forge");
    expect(formatted).not.toContain("@");
  });
});
