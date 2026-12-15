import { describe, expect, it } from "vitest";
import { checkCsrf } from "./auth";

// checkCsrf survives the Access removal (docs/auth-plan.md §1/§5): the
// mutation gate in panel/api/http.ts still relies on this Origin check.
// The Access JWT tests that used to live here were deleted with the
// Access verification itself.

describe("checkCsrf", () => {
  const publicUrl = "https://hub.test";

  it("allows GET regardless of Origin", () => {
    const request = new Request("https://hub.test/panel/devices", {
      headers: { Origin: "https://evil.example" },
    });
    expect(checkCsrf(request, publicUrl)).toBe(true);
  });

  it("allows a POST whose Origin matches the public URL origin", () => {
    const request = new Request("https://hub.test/panel/devices", {
      method: "POST",
      headers: { Origin: "https://hub.test" },
      body: new URLSearchParams({ a: "1" }),
    });
    expect(checkCsrf(request, publicUrl)).toBe(true);
  });

  it("rejects a POST from a cross origin", () => {
    const request = new Request("https://hub.test/panel/devices", {
      method: "POST",
      headers: { Origin: "https://evil.example" },
      body: new URLSearchParams({ a: "1" }),
    });
    expect(checkCsrf(request, publicUrl)).toBe(false);
  });

  it("falls back to Sec-Fetch-Site: same-origin when Origin is absent", () => {
    const sameOrigin = new Request("https://hub.test/panel/devices", {
      method: "POST",
      headers: { "Sec-Fetch-Site": "same-origin" },
      body: new URLSearchParams({ a: "1" }),
    });
    expect(checkCsrf(sameOrigin, publicUrl)).toBe(true);

    const crossSite = new Request("https://hub.test/panel/devices", {
      method: "POST",
      headers: { "Sec-Fetch-Site": "cross-site" },
      body: new URLSearchParams({ a: "1" }),
    });
    expect(checkCsrf(crossSite, publicUrl)).toBe(false);
  });

  it("rejects a POST with neither Origin nor Sec-Fetch-Site same-origin", () => {
    const request = new Request("https://hub.test/panel/devices", {
      method: "POST",
      body: new URLSearchParams({ a: "1" }),
    });
    expect(checkCsrf(request, publicUrl)).toBe(false);
  });
});
