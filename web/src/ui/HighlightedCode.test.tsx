import { cleanup, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { CodeBlock } from "./CodeBlock";
import { HighlightedCode } from "./HighlightedCode";
import { resetHighlighterCacheForTest } from "../highlight/highlighter";

const ATTACK_YAML =
  'safe: "<script>alert(1)</script>"\n' +
  'breakout: "</textarea><img src=x onerror=alert(1)>"\n';

afterEach(() => {
  cleanup();
  resetHighlighterCacheForTest();
});

describe("highlighted YAML safety", () => {
  it("renders markup payloads as text-only token spans (no elements created)", async () => {
    const { container } = render(() => (
      <CodeBlock code={ATTACK_YAML} title="payload.yaml" lang="yaml" wrap />
    ));

    // Wait for the lazy highlighter to tokenize.
    await waitFor(() => {
      expect(container.querySelectorAll('code span[class*="shk-c-"]').length).toBeGreaterThan(0);
    });

    // No attacker elements anywhere; the only textarea-like danger is text.
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.querySelector("img")).toBeNull();

    // Payloads survive verbatim as text content.
    const codeEl = container.querySelector("code")!;
    expect(codeEl.textContent).toContain("<script>alert(1)</script>");
    expect(codeEl.textContent).toContain("</textarea>");

    // Every highlighted token is a span with a color class and NO style attr.
    const spans = container.querySelectorAll('code span[class*="shk-c-"]');
    expect(spans.length).toBeGreaterThan(0);
    for (const span of spans) {
      expect(span.tagName).toBe("SPAN");
      expect(span.getAttribute("style")).toBeNull();
    }

    // Copy + wrap chrome still present.
    expect(screen.getByText(/换行/)).not.toBeNull();
    expect(container.querySelectorAll("button").length).toBeGreaterThanOrEqual(2);
  });

  it("highlights JSON with distinct key/string/literal colors, text-only", async () => {
    const json = '{\n  "key": "</code><script>x</script>",\n  "n": 1,\n  "ok": false\n}';
    const { container } = render(() => <CodeBlock code={json} title="j" lang="json" />);
    await waitFor(() => {
      expect(container.querySelectorAll('code span[class*="shk-c-"]').length).toBeGreaterThan(0);
    });
    expect(container.querySelector("script")).toBeNull();
    const codeEl = container.querySelector("code")!;
    expect(codeEl.textContent).toBe(json);
    const classes = new Set(
      [...container.querySelectorAll('code span[class*="shk-c-"]')].map((span) => span.className),
    );
    expect(classes.size).toBeGreaterThan(2);
  });

  it("shows plain text immediately (progressive enhancement fallback)", () => {
    const { container } = render(() => <HighlightedCode code={"a: 1\nb: 2"} />);
    // Before the async highlighter resolves the exact source is shown as text.
    expect(container.textContent).toContain("a: 1");
    expect(container.textContent).toContain("b: 2");
  });

  it("falls back to plain text for very large inputs (no token spans)", async () => {
    const big = Array.from({ length: 2001 }, (_, i) => `k${i}: ${i}`).join("\n");
    const { container } = render(() => <HighlightedCode code={big} />);
    await waitFor(() => {
      expect(container.textContent).toContain("k2000: 2000");
    });
    // Give any (incorrect) async tokenization a chance to run, then re-check.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(container.querySelectorAll('span[class*="shk-c-"]').length).toBe(0);
    expect(container.textContent).toContain("k0: 0");
  });
});
