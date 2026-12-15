import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { YamlEditor } from "./YamlEditor";
import { resetHighlighterCacheForTest } from "../highlight/highlighter";

function Harness(props: { initial: string }) {
  const [value, setValue] = createSignal(props.initial);
  return (
    <>
      <YamlEditor value={value()} onInput={setValue} ariaLabel="yaml-edit" />
      <output data-testid="value">{value()}</output>
    </>
  );
}

function settle(ms = 250) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  cleanup();
  resetHighlighterCacheForTest();
  vi.restoreAllMocks();
});

describe("YamlEditor overlay highlighting", () => {
  it("textarea and highlight layer share the yaml-code-text typography class", async () => {
    const { container } = render(() => <Harness initial={"repo: owner/repo\ncount: 1"} />);
    const textarea = screen.getByLabelText("yaml-edit") as HTMLTextAreaElement;
    const pre = container.querySelector(".yaml-highlight") as HTMLElement;
    expect(pre).not.toBeNull();
    expect(textarea.classList.contains("yaml-code-text")).toBe(true);
    expect(pre.classList.contains("yaml-code-text")).toBe(true);

    // Highlighting activates lazily and switches the textarea transparent.
    await waitFor(() => {
      expect(textarea.classList.contains("yaml-textarea-overlay")).toBe(true);
    });
    await waitFor(() => {
      expect(pre.querySelectorAll('span[class*="shk-c-"]').length).toBeGreaterThan(0);
    });
    expect(pre.textContent).toContain("repo: owner/repo");
    for (const span of pre.querySelectorAll("span")) {
      expect(span.getAttribute("style")).toBeNull();
    }
    expect(textarea.value).toBe("repo: owner/repo\ncount: 1");
  });

  it("re-tokenizes (debounced) when the user types", async () => {
    const { container } = render(() => <Harness initial={"a: 1"} />);
    const textarea = screen.getByLabelText("yaml-edit") as HTMLTextAreaElement;
    await waitFor(() => {
      expect(textarea.classList.contains("yaml-textarea-overlay")).toBe(true);
    });

    fireEvent.input(textarea, { target: { value: "changed: true\nflag: false" } });
    expect(screen.getByTestId("value").textContent).toBe("changed: true\nflag: false");

    const pre = container.querySelector(".yaml-highlight")!;
    await waitFor(() => {
      expect(pre.textContent).toContain("changed: true");
    });
    expect(pre.textContent).toContain("flag: false");
  });

  it("Tab inserts two spaces at the caret", async () => {
    render(() => <Harness initial={"ab"} />);
    const textarea = screen.getByLabelText("yaml-edit") as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(1, 1);
    fireEvent.keyDown(textarea, { key: "Tab" });
    await waitFor(() => {
      expect(screen.getByTestId("value").textContent).toBe("a  b");
    });
  });

  it("renders markup payloads as text only (no script/textarea elements)", async () => {
    const payload = 'x: "</textarea><script>alert(1)</script>"';
    const { container } = render(() => <Harness initial={payload} />);
    const textarea = screen.getByLabelText("yaml-edit") as HTMLTextAreaElement;
    await waitFor(() => {
      expect(textarea.classList.contains("yaml-textarea-overlay")).toBe(true);
    });
    expect(container.querySelectorAll("script").length).toBe(0);
    // Exactly one real textarea (the editor); payload text created none.
    expect(container.querySelectorAll("textarea").length).toBe(1);
    const pre = container.querySelector(".yaml-highlight")!;
    expect(pre.textContent).toContain("</textarea><script>alert(1)</script>");
  });

  it("falls back to plain text for files over 2000 lines", async () => {
    const big = Array.from({ length: 2001 }, (_, i) => `k${i}: ${i}`).join("\n");
    const { container } = render(() => <Harness initial={big} />);
    const textarea = screen.getByLabelText("yaml-edit") as HTMLTextAreaElement;
    expect(textarea.value).toBe(big);
    await settle();
    expect(textarea.classList.contains("yaml-textarea-overlay")).toBe(false);
    expect(container.querySelector(".yaml-highlight")!.querySelectorAll("span").length).toBe(0);
  });
});
