import { cleanup, render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { StatusPill } from "./StatusPill";
import { statusLabelFor, statusToneFor } from "./status";

afterEach(() => {
  cleanup();
});

describe("StatusPill mapping", () => {
  it("maps run statuses to Chinese labels with the raw value in title", () => {
    render(() => <StatusPill value="succeeded" />);
    const pill = screen.getByText("成功");
    expect(pill.getAttribute("title")).toBe("succeeded");
    expect(pill.className).toContain("pill-success");
  });

  it("uses danger for failed/timed_out/rejected and warning for queued", () => {
    expect(statusLabelFor("failed")).toBe("失败");
    expect(statusToneFor("failed")).toBe("danger");
    expect(statusLabelFor("timed_out")).toBe("已超时");
    expect(statusToneFor("timed_out")).toBe("danger");
    expect(statusLabelFor("rejected")).toBe("已拒绝");
    expect(statusLabelFor("queued")).toBe("排队中");
    expect(statusToneFor("queued")).toBe("warning");
    expect(statusLabelFor("running")).toBe("运行中");
    expect(statusLabelFor("accepted")).toBe("已受理");
  });

  it("maps device and receipt states consistently", () => {
    expect(statusLabelFor("active")).toBe("生效中");
    expect(statusLabelFor("suspended")).toBe("已挂起");
    expect(statusToneFor("suspended")).toBe("warning");
    expect(statusLabelFor("revoked")).toBe("已吊销");
    expect(statusToneFor("revoked")).toBe("danger");
    expect(statusLabelFor("dropped")).toBe("已丢弃");
    expect(statusLabelFor("enabled")).toBe("已启用");
    expect(statusLabelFor("disabled")).toBe("已禁用");
  });

  it("falls back to the raw value with a neutral tone for unknown statuses", () => {
    render(() => <StatusPill value="some_new_status" />);
    const pill = screen.getByText("some_new_status");
    expect(pill.getAttribute("title")).toBe("some_new_status");
    expect(pill.className).toContain("pill-neutral");
    expect(statusToneFor("some_new_status")).toBe("neutral");
  });
});
