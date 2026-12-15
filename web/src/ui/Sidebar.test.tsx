import { cleanup, render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { DevBypassBanner, isNavActive } from "./Sidebar";

afterEach(() => {
  cleanup();
});

// B1: the root item must not prefix-match every page.
describe("isNavActive", () => {
  it("matches '/' exactly only", () => {
    expect(isNavActive("/", "/")).toBe(true);
    expect(isNavActive("/", "/devices")).toBe(false);
    expect(isNavActive("/", "/activity/run-1")).toBe(false);
    expect(isNavActive("/", "/config/new")).toBe(false);
  });

  it("prefix-matches section pages, including nested routes", () => {
    expect(isNavActive("/devices", "/devices")).toBe(true);
    expect(isNavActive("/config", "/config/abc/revisions/2")).toBe(true);
    expect(isNavActive("/activity", "/activity/run-1")).toBe(true);
    expect(isNavActive("/activity", "/activityx")).toBe(false);
    expect(isNavActive("/devices", "/")).toBe(false);
  });
});

// S1 (web side): the layout banner appears only while the bypass is on.
describe("DevBypassBanner", () => {
  it("renders the red warning while devBypass is active", () => {
    render(() => <DevBypassBanner active={true} />);
    const banner = screen.getByRole("alert");
    expect(banner.textContent).toContain("开发免登录已开启（DEV_ALLOW_UNAUTHENTICATED=1）");
    expect(banner.textContent).toContain("生产环境必须关闭");
    expect(banner.className).toContain("dev-bypass-banner");
  });

  it("renders nothing when the bypass is off", () => {
    render(() => <DevBypassBanner active={false} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
