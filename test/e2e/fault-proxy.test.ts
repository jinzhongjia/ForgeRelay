import { describe, expect, it } from "vitest";

type FrameInput = {
  time: number;
  direction: string;
  generation: number;
  raw: string;
};
type HttpInput = {
  time: number;
  generation: number;
  method: string;
  rawUrl: string;
  status: number;
};
type Entry = {
  time: number;
  direction: string;
  generation: number;
  type: string;
  requestId: string | null;
  ids: Record<string, string>;
};
const proxyModule = (await import(new URL("./fault-proxy.mjs", import.meta.url).href)) as {
  redactWsFrame: (input: FrameInput) => Entry;
  redactHttpEntry: (input: HttpInput) => Entry;
  formatTimeline: (entries: Entry[]) => string;
};

const SECRET_CANARY = "Bearer secret-token-CANARY-12345";
const PROMPT_CANARY = "PROMPT_TEXT_CANARY_please_do_not_log";
const ENV_CANARY = "ENV_VALUE_CANARY_456";

describe("fault-proxy redaction", () => {
  it("keeps only ids/type/requestId for a hub->daemon create frame", () => {
    const raw = JSON.stringify({
      type: "session",
      message: {
        type: "create_agent_request",
        requestId: "req-create-1",
        idempotencyKey: "exec-1",
        config: {
          cwd: "/tmp/repo",
          mcpServers: {
            hub: {
              type: "http",
              url: "http://127.0.0.1:9999/agent-executions/exec-1/mcp",
              headers: { Authorization: SECRET_CANARY },
            },
          },
          prompt: PROMPT_CANARY,
        },
        env: { SECRET: ENV_CANARY, GH_TOKEN: SECRET_CANARY },
      },
    });
    const entry = proxyModule.redactWsFrame({
      time: 1000,
      direction: "hub->daemon",
      generation: 3,
      raw,
    });
    expect(entry).toEqual({
      time: 1000,
      direction: "hub->daemon",
      generation: 3,
      type: "create_agent_request",
      requestId: "req-create-1",
      ids: { executionId: "exec-1", idempotencyKey: "exec-1" },
    });
    const text = proxyModule.formatTimeline([entry, { ...entry, time: 2000 }]);
    expect(text).not.toContain(SECRET_CANARY);
    expect(text).not.toContain(PROMPT_CANARY);
    expect(text).not.toContain(ENV_CANARY);
    expect(text).not.toContain("headers");
  });

  it("extracts agent/workspace ids from an agent_created response", () => {
    const raw = JSON.stringify({
      type: "session",
      message: {
        type: "status",
        payload: {
          requestId: "req-create-1",
          status: "agent_created",
          accepted: true,
          agent: { id: "agent-9", workspaceId: "wks-7", status: "idle" },
        },
      },
    });
    const entry = proxyModule.redactWsFrame({
      time: 5,
      direction: "daemon->hub",
      generation: 1,
      raw,
    });
    expect(entry.type).toBe("status");
    expect(entry.requestId).toBe("req-create-1");
    expect(entry.ids).toEqual({ agentId: "agent-9", workspaceId: "wks-7" });
  });

  it("extracts messageId/agentId but never the prompt text from send_agent_message_request", () => {
    const raw = JSON.stringify({
      type: "session",
      message: {
        type: "send_agent_message_request",
        requestId: "req-send-1",
        agentId: "agent-9",
        messageId: "exec-1",
        text: PROMPT_CANARY,
        activeTurnBehavior: "steer",
      },
    });
    const entry = proxyModule.redactWsFrame({
      time: 6,
      direction: "hub->daemon",
      generation: 2,
      raw,
    });
    expect(entry.requestId).toBe("req-send-1");
    expect(entry.ids).toEqual({ messageId: "exec-1", agentId: "agent-9" });
    expect(JSON.stringify(entry)).not.toContain(PROMPT_CANARY);
  });

  it("never leaks malformed frame contents", () => {
    const entry = proxyModule.redactWsFrame({
      time: 7,
      direction: "daemon->hub",
      generation: 1,
      raw: `not json ${SECRET_CANARY}`,
    });
    expect(entry.type).toBe("unparsed");
    expect(JSON.stringify(entry)).not.toContain(SECRET_CANARY);
  });

  it("redacts HTTP query strings and keeps only method/path/status", () => {
    const entry = proxyModule.redactHttpEntry({
      time: 8,
      generation: 1,
      method: "POST",
      rawUrl: `/api/daemons/enroll?token=${SECRET_CANARY}`,
      status: 201,
    });
    expect(entry.type).toBe("POST /api/daemons/enroll 201");
    expect(JSON.stringify(entry)).not.toContain(SECRET_CANARY);
  });
});
