import { describe, expect, it } from "vitest";
import { agentDeepLink } from "./deep-link";

describe("agentDeepLink", () => {
  it("builds the fixed paseo://h/<server>/agent/<agent> shape", () => {
    expect(agentDeepLink("machine-1", "agent-123")).toBe("paseo://h/machine-1/agent/agent-123");
    expect(agentDeepLink("host.example:443", "agent._-1")).toBe(
      "paseo://h/host.example%3A443/agent/agent._-1",
    );
    const max = "a".repeat(200);
    expect(agentDeepLink(max, max)).toBe(`paseo://h/${max}/agent/${max}`);
  });

  it.each([
    ["null server", null, "agent-1"],
    ["null agent", "machine-1", null],
    ["undefined", undefined, "agent-1"],
    ["empty server", "", "agent-1"],
    ["empty agent", "machine-1", ""],
    ["whitespace", "   ", "agent-1"],
    ["dot server", ".", "agent-1"],
    ["dotdot server", "..", "agent-1"],
    ["dotdot agent", "machine-1", ".."],
    ["too long server", "a".repeat(201), "agent-1"],
    ["too long agent", "machine-1", "b".repeat(201)],
    ["slash traversal", "../other", "agent-1"],
    ["query", "machine?x=1", "agent-1"],
    ["fragment", "machine#frag", "agent-1"],
    ["space", "machine 1", "agent-1"],
    ["tab", "machine\t1", "agent-1"],
    ["newline", "machine\n1", "agent-1"],
    ["carriage return", "machine\r1", "agent-1"],
    ["unicode", "机器-1", "agent-1"],
    ["percent", "machine%2f1", "agent-1"],
    ["backslash", "machine\\1", "agent-1"],
    ["script payload", "javascript:alert(1)", "agent-1"],
    ["empty agent with script server", "javascript:", ""],
  ])("rejects %s", (_label, serverId, agentId) => {
    expect(agentDeepLink(serverId, agentId)).toBeNull();
  });

  it("keeps hostile-but-allowed ids inside the fixed path (scheme cannot change)", () => {
    const link = agentDeepLink("javascript:", "javascript:");
    expect(link).toBe("paseo://h/javascript%3A/agent/javascript%3A");
    expect(link?.startsWith("paseo://h/")).toBe(true);
    expect(link?.includes("://")).toBe(true);
    expect(link?.indexOf("://")).toBe(5);
    expect(link?.startsWith("javascript:")).toBe(false);
  });
});
