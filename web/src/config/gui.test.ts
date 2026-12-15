import { describe, expect, it } from "vitest";
import {
  ensureRecord,
  formatGuiConfig,
  parseCsvList,
  parseGuiConfig,
  parsePrimitive,
  pruneEmptyRecord,
  readArray,
  readBoolean,
  readNumberString,
  readRecord,
  readString,
  readStringList,
  setOptionalBoolean,
  setOptionalNumber,
  setOptionalString,
  setRequiredString,
  setStringList,
} from "./gui";

const SAMPLE = `repo: jinzhongjia/decky-music
environments:
  - name: linux
    kind: daemon
    daemon: jin-macbook-pro
    cwd: /Users/jin/code/decky-music
    worktree: { mode: branch-off, newBranch: "forge/issue-\${{ event.number }}" }
triggers:
  - name: fix
    on: github.issue_comment_created
    max_runtime: 2h
    filters: { pattern: "@forge", from_users: [jinzhongjia] }
    inputs:
      branch:
        type: string
        required: false
    steps:
      - id: fix
        environment: linux
        max_runtime: 1h
        idle_timeout: 10m
        agent: { provider: claude, mode: bypassPermissions, options: { fast: true } }
        env:
          EXTRA: value
        prompt:
          - text: "\${{ paseo.prompt }}"
          - text: "\${{ paseo.context }}"
        github: { permissions: { contents: write, issues: write, pull_requests: write } }
`;

describe("config GUI yaml helpers", () => {
  it("parses a YAML object and rejects invalid or non-object YAML", () => {
    const parsed = parseGuiConfig(SAMPLE);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.doc["repo"]).toBe("jinzhongjia/decky-music");
      expect(readArray(parsed.doc, "triggers")).toHaveLength(1);
    }
    expect(parseGuiConfig("repo: [unterminated").ok).toBe(false);
    expect(parseGuiConfig("- just\n- a list\n").ok).toBe(false);
    expect(parseGuiConfig("").ok).toBe(false);
  });

  it("round-trips all authored fields, including advanced fields the form does not show", () => {
    const parsed = parseGuiConfig(SAMPLE);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const text = formatGuiConfig(parsed.doc);
    const reparsed = parseGuiConfig(text);
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;
    expect(reparsed.doc).toEqual(parsed.doc);
    expect(text).toContain("inputs:");
    expect(text).toContain("fast: true");
    expect(text).toContain("EXTRA: value");
  });

  it("provides small typed read/write helpers for form mutations", () => {
    const doc = parseGuiConfig(SAMPLE);
    expect(doc.ok).toBe(true);
    if (!doc.ok) return;
    const trigger = readRecord(
      readArray(doc.doc, "triggers")[0] as Record<string, unknown>,
      "filters",
    );
    expect(readString(trigger, "pattern")).toBe("@forge");
    expect(readStringList(trigger, "from_users")).toEqual(["jinzhongjia"]);
    expect(readBoolean(trigger, "missing")).toBe(false);
    expect(readNumberString({ n: 2 }, "n")).toBe("2");
    expect(readString({ n: 2 }, "n")).toBe("2");

    setRequiredString(trigger, "pattern", "!ask");
    setOptionalString(trigger, "contains", "");
    setOptionalString(trigger, "label", "bug");
    setOptionalBoolean(trigger, "flag", true);
    setOptionalBoolean(trigger, "flag", false);
    setStringList(trigger, "from_users", ["alice", "bob"]);
    setOptionalNumber(trigger, "confidence", "0.6");
    setOptionalNumber(trigger, "count", "not-a-number");
    expect(trigger["pattern"]).toBe("!ask");
    expect("contains" in trigger).toBe(false);
    expect(trigger["label"]).toBe("bug");
    expect("flag" in trigger).toBe(false);
    expect(trigger["from_users"]).toEqual(["alice", "bob"]);
    expect(trigger["confidence"]).toBe(0.6);
    expect(trigger["count"]).toBe("not-a-number");

    const holder: Record<string, unknown> = {};
    const nested = ensureRecord(holder, "nested");
    nested["x"] = "1";
    pruneEmptyRecord(holder, "nested");
    expect(holder["nested"]).toBe(nested);
    delete nested["x"];
    pruneEmptyRecord(holder, "nested");
    expect("nested" in holder).toBe(false);
  });

  it("parses lists and primitive values the way the form fields expect", () => {
    expect(parseCsvList(" a, b，c\n d ,,")).toEqual(["a", "b", "c", "d"]);
    expect(parseCsvList("  ")).toEqual([]);
    expect(parsePrimitive("true")).toBe(true);
    expect(parsePrimitive("false")).toBe(false);
    expect(parsePrimitive("null")).toBe(null);
    expect(parsePrimitive("42")).toBe(42);
    expect(parsePrimitive("hello")).toBe("hello");
  });
});
