import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IdText, truncateMiddle } from "./IdText";

const FULL_ID = "0123456789abcdef0123456789abcdef";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("IdText", () => {
  it("truncates long ids in the middle and keeps the full value in title", () => {
    const { container } = render(() => <IdText value={FULL_ID} />);
    const shown = screen.getByText("01234567…abcdef");
    expect(shown).not.toBeNull();
    expect(container.textContent).not.toContain(FULL_ID);
    const wrapper = shown.closest(".id-text") as HTMLElement | null;
    expect(wrapper).not.toBeNull();
    expect(wrapper!.getAttribute("title")).toBe(FULL_ID);
  });

  it("copies the full id when the copy button is clicked", () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    render(() => <IdText value={FULL_ID} />);
    fireEvent.click(screen.getByRole("button", { name: "复制完整 ID" }));
    expect(writeText).toHaveBeenCalledWith(FULL_ID);
  });

  it("leaves short ids intact", () => {
    expect(truncateMiddle("short-id")).toBe("short-id");
    expect(truncateMiddle(FULL_ID)).toBe("01234567…abcdef");
  });
});
