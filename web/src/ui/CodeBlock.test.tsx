import { cleanup, render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodeBlock } from "./CodeBlock";
import { StatusPill } from "./StatusPill";

const ATTACK = "<img src=x onerror=alert(1)>";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("XSS safety", () => {
  it("renders an attacker string in CodeBlock as text (no element created)", () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => undefined);
    const { container } = render(() => <CodeBlock code={ATTACK} title="payload" />);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText(ATTACK)).not.toBeNull();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it("renders an attacker string as a status value as text", () => {
    const { container } = render(() => <StatusPill value={ATTACK} />);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText(ATTACK)).not.toBeNull();
  });
});
