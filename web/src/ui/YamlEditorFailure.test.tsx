import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";

// Simulate the lazy Shiki chunk failing to load (network error / blocked):
// the dynamic import of "shiki/core" rejects, and the editor must keep
// working in plain-text mode (highlighting is progressive enhancement).
vi.mock("shiki/core", () => {
  throw new Error("simulated chunk load failure");
});

import { YamlEditor } from "./YamlEditor";

function Harness() {
  const [value, setValue] = createSignal("a: 1");
  return (
    <>
      <YamlEditor value={value()} onInput={setValue} ariaLabel="yaml-edit" />
      <output data-testid="value">{value()}</output>
    </>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("YamlEditor when the highlighter fails to load", () => {
  it("still edits (input propagates) and never enters overlay mode", async () => {
    const { container } = render(() => <Harness />);
    const textarea = screen.getByLabelText("yaml-edit") as HTMLTextAreaElement;

    // Let the debounce + rejected import settle.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(textarea.classList.contains("yaml-textarea-overlay")).toBe(false);
    expect(container.querySelector(".yaml-highlight")!.querySelectorAll("span").length).toBe(0);

    // Editing still works — this is exactly the value ConfigEditor saves.
    fireEvent.input(textarea, { target: { value: "repo: owner/repo\ncount: 42" } });
    await waitFor(() => {
      expect(screen.getByTestId("value").textContent).toBe("repo: owner/repo\ncount: 42");
    });
    expect(textarea.value).toBe("repo: owner/repo\ncount: 42");
    expect(textarea.classList.contains("yaml-textarea-overlay")).toBe(false);
  });

  it("Tab still inserts two spaces without a highlighter", async () => {
    render(() => <Harness />);
    const textarea = screen.getByLabelText("yaml-edit") as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(1, 1);
    fireEvent.keyDown(textarea, { key: "Tab" });
    await waitFor(() => {
      expect(screen.getByTestId("value").textContent).toBe("a  : 1");
    });
  });
});
