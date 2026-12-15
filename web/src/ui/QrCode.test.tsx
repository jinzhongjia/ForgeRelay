import { cleanup, render } from "@solidjs/testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { QrCode, qrMatrix } from "./QrCode";

afterEach(() => {
  cleanup();
});

describe("QrCode", () => {
  it("renders only <svg>/<rect> elements — no images, no style attributes", () => {
    const { container } = render(() => (
      <QrCode value="otpauth://totp/ForgeRelay:jinzhongjia?secret=JBSWY3DPEHPK3PXP&issuer=ForgeRelay" />
    ));
    const svg = container.querySelector("svg.qr-code");
    expect(svg).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(svg!.querySelectorAll("[style]")).toHaveLength(0);
    const tags = Array.from(svg!.querySelectorAll("*")).map((el) => el.tagName.toLowerCase());
    expect(tags.length).toBeGreaterThan(10);
    expect(new Set(tags)).toEqual(new Set(["rect"]));
    // Coordinate/size attributes are plain numbers, never CSS.
    for (const rect of Array.from(svg!.querySelectorAll("rect"))) {
      expect(rect.getAttribute("style")).toBeNull();
      expect(Number(rect.getAttribute("width"))).toBeGreaterThan(0);
    }
  });

  it("qrMatrix is deterministic and square", () => {
    const a = qrMatrix("otpauth://totp/ForgeRelay:jinzhongjia?secret=ABC");
    const b = qrMatrix("otpauth://totp/ForgeRelay:jinzhongjia?secret=ABC");
    expect(a).toEqual(b);
    const size = a.length;
    expect(size).toBeGreaterThan(0);
    for (const row of a) expect(row).toHaveLength(size);
    // Finder patterns make the corners dark.
    expect(a[0]![0]).toBe(true);
    expect(a[0]![size - 1]).toBe(true);
    expect(a[size - 1]![0]).toBe(true);
  });
});
