import { describe, expect, it } from "vitest";
import {
  internalPathForPanelPath,
  loginPathWithNext,
  nextToInternalPath,
  panelPathForInternal,
  panelPathForLocation,
  validateReturnPath,
} from "./returnPath";

describe("validateReturnPath", () => {
  it("accepts same-origin panel paths, with query strings", () => {
    expect(validateReturnPath("/panel")).toBe("/panel");
    expect(validateReturnPath("/panel/")).toBe("/panel/");
    expect(validateReturnPath("/panel/devices")).toBe("/panel/devices");
    expect(validateReturnPath("/panel/config/abc?tab=history")).toBe(
      "/panel/config/abc?tab=history",
    );
  });

  it("rejects external and protocol-relative URLs", () => {
    expect(validateReturnPath("//evil.com")).toBeNull();
    expect(validateReturnPath("//evil.com/panel/devices")).toBeNull();
    expect(validateReturnPath("https://evil.com")).toBeNull();
    expect(validateReturnPath("https://evil.com/panel/devices")).toBeNull();
    expect(validateReturnPath("http://evil.com/x")).toBeNull();
    expect(validateReturnPath("/panel//evil.com")).toBeNull();
  });

  it("rejects dot-segment escapes out of the panel", () => {
    expect(validateReturnPath("/panel/../x")).toBeNull();
    expect(validateReturnPath("/panel/./devices")).toBeNull();
    expect(validateReturnPath("/panel/%2e%2e/x")).toBeNull();
    expect(validateReturnPath("/panel/%2e%2e%2fx")).toBeNull();
    expect(validateReturnPath("/panel/devices/../config")).toBeNull();
  });

  it("rejects non-panel paths, backslashes, whitespace and non-strings", () => {
    expect(validateReturnPath("/devices")).toBeNull();
    expect(validateReturnPath("/panelx/devices")).toBeNull();
    expect(validateReturnPath("/panel\\evil.com")).toBeNull();
    expect(validateReturnPath("/panel/devices\n")).toBeNull();
    expect(validateReturnPath("")).toBeNull();
    expect(validateReturnPath(null)).toBeNull();
    expect(validateReturnPath(undefined)).toBeNull();
    expect(validateReturnPath(42)).toBeNull();
    expect(validateReturnPath(["/panel/devices"])).toBeNull();
  });

  it("rejects bouncing back into the auth pages", () => {
    expect(validateReturnPath("/panel/login")).toBeNull();
    expect(validateReturnPath("/panel/setup")).toBeNull();
    expect(validateReturnPath("/panel/login?next=/panel/devices")).toBeNull();
  });
});

describe("path conversion helpers", () => {
  it("maps panel paths to internal router paths", () => {
    expect(internalPathForPanelPath("/panel")).toBe("/");
    expect(internalPathForPanelPath("/panel/devices")).toBe("/devices");
    expect(nextToInternalPath("/panel/devices")).toBe("/devices");
    expect(nextToInternalPath("https://evil.com")).toBe("/");
    expect(nextToInternalPath(undefined)).toBe("/");
  });

  it("maps internal paths back to panel paths", () => {
    expect(panelPathForInternal("/")).toBe("/panel");
    expect(panelPathForInternal("/devices")).toBe("/panel/devices");
    expect(panelPathForLocation("/panel/devices", "?pair=1")).toBe("/panel/devices?pair=1");
    expect(panelPathForLocation("/devices", "")).toBe("/panel/devices");
  });

  it("builds the login path with a validated next parameter", () => {
    expect(loginPathWithNext("/panel/config/abc")).toBe(
      "/login?next=%2Fpanel%2Fconfig%2Fabc",
    );
    expect(loginPathWithNext("//evil.com")).toBe("/login");
    expect(loginPathWithNext(null)).toBe("/login");
  });
});
