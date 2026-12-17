import { cleanup, render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { DropReasonPill, RoutingSourcePill, StatusPill } from "./StatusPill";
import { en, zhCN } from "../i18n/catalogs";
import type { TranslationKey } from "../i18n/catalogs/en";
import {
  dropReasonLabelFor,
  errorCodeLabelFor,
  dropReasonMeta,
  routingSourceLabelFor,
  routingSourceMeta,
  statusLabelFor,
  statusToneFor,
} from "./status";

const zhT = (key: TranslationKey): string => zhCN[key] as string;
const enT = (key: TranslationKey): string => en[key] as string;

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

  it("maps the same statuses to English labels", () => {
    expect(statusLabelFor("failed", enT)).toBe("Failed");
    expect(statusLabelFor("timed_out", enT)).toBe("Timed out");
    expect(statusLabelFor("queued", enT)).toBe("Queued");
    expect(routingSourceLabelFor("explicit", enT)).toBe("Explicit");
    expect(dropReasonLabelFor("no_match", enT)).toBe("No matching trigger");
  });

  it("uses danger for failed/timed_out/rejected and warning for queued", () => {
    expect(statusLabelFor("failed", zhT)).toBe("失败");
    expect(statusToneFor("failed")).toBe("danger");
    expect(statusLabelFor("timed_out", zhT)).toBe("已超时");
    expect(statusToneFor("timed_out")).toBe("danger");
    expect(statusLabelFor("rejected", zhT)).toBe("已拒绝");
    expect(statusLabelFor("cancelled", zhT)).toBe("已取消");
    expect(statusToneFor("cancelled")).toBe("neutral");
    expect(statusLabelFor("queued", zhT)).toBe("排队中");
    expect(statusToneFor("queued")).toBe("warning");
    expect(statusLabelFor("running", zhT)).toBe("运行中");
    expect(statusLabelFor("accepted", zhT)).toBe("已受理");
  });

  it("maps device and receipt states consistently", () => {
    expect(statusLabelFor("active", zhT)).toBe("生效中");
    expect(statusLabelFor("suspended", zhT)).toBe("已挂起");
    expect(statusToneFor("suspended")).toBe("warning");
    expect(statusLabelFor("revoked", zhT)).toBe("已吊销");
    expect(statusToneFor("revoked")).toBe("danger");
    expect(statusLabelFor("dropped", zhT)).toBe("已丢弃");
    expect(statusLabelFor("enabled", zhT)).toBe("已启用");
    expect(statusLabelFor("disabled", zhT)).toBe("已禁用");
  });

  it("falls back to the raw value with a neutral tone for unknown statuses", () => {
    render(() => <StatusPill value="some_new_status" />);
    const pill = screen.getByText("some_new_status");
    expect(pill.getAttribute("title")).toBe("some_new_status");
    expect(pill.className).toContain("pill-neutral");
    expect(statusToneFor("some_new_status")).toBe("neutral");
  });

  it("receipt statuses share the run-status colors (received info, processed success, dropped warning)", () => {
    expect(statusToneFor("received")).toBe("info");
    expect(statusToneFor("processed")).toBe("success");
    expect(statusLabelFor("processed", zhT)).toBe("已处理");
    expect(statusToneFor("dropped")).toBe("warning");
  });
});

describe("RoutingSourcePill / drop-reason mapping (P1)", () => {
  it("maps every routing source to its Chinese label, raw value in title", () => {
    expect(routingSourceLabelFor("explicit", zhT)).toBe("显式指定");
    expect(routingSourceLabelFor("label", zhT)).toBe("标签");
    expect(routingSourceLabelFor("single", zhT)).toBe("唯一候选");
    expect(routingSourceLabelFor("ai", zhT)).toBe("AI 判断");
    expect(routingSourceLabelFor("default", zhT)).toBe("默认设备");
    expect(routingSourceMeta("mystery_source")).toEqual({ labelKey: null, tone: "neutral" });

    render(() => <RoutingSourcePill value="explicit" />);
    const pill = screen.getByText("显式指定");
    expect(pill.getAttribute("title")).toBe("explicit");
    expect(pill.className).toContain("pill-info");
  });

  it("maps every known drop reason; unknown reasons render raw", () => {
    expect(dropReasonLabelFor("no_match", zhT)).toBe("未匹配触发器");
    expect(dropReasonLabelFor("no_project", zhT)).toBe("无对应配置");
    expect(dropReasonLabelFor("hub_reply", zhT)).toBe("Hub 自身回帖");
    expect(dropReasonLabelFor("repo_disabled", zhT)).toBe("仓库已禁用");
    expect(dropReasonLabelFor("installation_event", zhT)).toBe("安装事件");
    expect(dropReasonLabelFor("invocation_rejected", zhT)).toBe("参数被拒");
    expect(dropReasonLabelFor("invalid_event", zhT)).toBe("无法解析");
    expect(dropReasonLabelFor("ci_action_ignored", zhT)).toBe("CI 未完成");
    expect(dropReasonLabelFor("stale_push", zhT)).toBe("过期推送");
    expect(dropReasonLabelFor("error", zhT)).toBe("处理出错");
    expect(dropReasonMeta("error").tone).toBe("danger");
    expect(dropReasonMeta("some_future_reason")).toEqual({ labelKey: null, tone: "neutral" });

    expect(errorCodeLabelFor("superseded_by_newer_push", zhT)).toBe("已被更新的推送取代");

    render(() => <DropReasonPill value="no_match" />);
    const pill = screen.getByText("未匹配触发器");
    expect(pill.getAttribute("title")).toBe("no_match");
    expect(pill.className).toContain("pill-warning");
  });
});
