import { describe, expect, it } from "vitest";
import { diffLines } from "./lineDiff";

describe("diffLines", () => {
  it("identical texts are all context lines", () => {
    expect(diffLines("a\nb", "a\nb")).toEqual([
      { op: " ", line: "a" },
      { op: " ", line: "b" },
    ]);
  });

  it("changed middle line is a -/+ pair between context lines", () => {
    expect(diffLines("a\nold\nc", "a\nnew\nc")).toEqual([
      { op: " ", line: "a" },
      { op: "-", line: "old" },
      { op: "+", line: "new" },
      { op: " ", line: "c" },
    ]);
  });

  it("pure additions and removals", () => {
    expect(diffLines("a", "a\nb")).toEqual([
      { op: " ", line: "a" },
      { op: "+", line: "b" },
    ]);
    expect(diffLines("a\nb", "a")).toEqual([
      { op: " ", line: "a" },
      { op: "-", line: "b" },
    ]);
    expect(diffLines("", "x")).toEqual([
      { op: "-", line: "" },
      { op: "+", line: "x" },
    ]);
  });

  it("reordering keeps a common subsequence as context and reconstructs both sides", () => {
    const lines = diffLines("a\nb\nc", "c\na");
    const kept = lines.filter((l) => l.op === " ").map((l) => l.line);
    expect(kept).toHaveLength(1);
    expect(lines.filter((l) => l.op === "-" || l.op === " ").map((l) => l.line)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(lines.filter((l) => l.op === "+" || l.op === " ").map((l) => l.line)).toEqual([
      "c",
      "a",
    ]);
  });

  it("falls back to remove-all/add-all for very large middles", () => {
    const oldText = Array.from({ length: 2000 }, (_, i) => `old-${i}`).join("\n");
    const newText = Array.from({ length: 2000 }, (_, i) => `new-${i}`).join("\n");
    const lines = diffLines(oldText, newText);
    expect(lines).toHaveLength(4000);
    expect(lines[0]).toEqual({ op: "-", line: "old-0" });
    expect(lines[2000]).toEqual({ op: "+", line: "new-0" });
  });
});
