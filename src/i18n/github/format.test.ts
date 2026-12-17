import { describe, expect, it } from "vitest";
import { placeholderNames } from "../core/messages";
import { githubEn, type GitHubMessageKey } from "./en";
import { githubZhCN } from "./zh-CN";
import {
  formatGitHubInvocationRejection,
  formatStartupTimeoutNotice,
  translateGitHubMessage,
} from "./format";

describe("GitHub i18n catalogs", () => {
  it("has identical keys and placeholder parity in every enabled catalog", () => {
    const englishKeys = Object.keys(githubEn).sort();
    expect(Object.keys(githubZhCN).sort()).toEqual(englishKeys);
    for (const key of englishKeys as GitHubMessageKey[]) {
      expect(githubEn[key].trim()).not.toBe("");
      expect(githubZhCN[key].trim()).not.toBe("");
      expect(placeholderNames(githubZhCN[key])).toEqual(placeholderNames(githubEn[key]));
    }
  });

  it("formats footers and notices in English without bilingual duplication", () => {
    expect(translateGitHubMessage("en", "github.footer.completed")).toBe("✅ Completed");
    expect(translateGitHubMessage("en", "github.device.queued", { device: "mac" })).toBe(
      "Device offline, queued (mac); it will run when the device comes online.",
    );
  });

  it("formats footers and notices in Simplified Chinese", () => {
    expect(translateGitHubMessage("zh-CN", "github.footer.completed")).toBe("✅ 已完成");
    expect(translateGitHubMessage("zh-CN", "github.device.queued", { device: "mac" })).toBe(
      "设备离线，已排队（mac），上线后执行。",
    );
  });

  it("localizes structured invocation rejections", () => {
    expect(
      formatGitHubInvocationRejection(
        { code: "invalid_type", inputName: "count", expectedType: "number" },
        "zh-CN",
      ),
    ).toBe("输入 count 必须是 number 类型");
  });

  it("composes localized startup timeout parts", () => {
    expect(formatStartupTimeoutNotice("en", "mac", "spawn failed")).toBe(
      "Startup timed out (mac): the device did not start in time; cancelled. spawn failed",
    );
    expect(formatStartupTimeoutNotice("zh-CN", "mac", undefined)).toBe(
      "启动超时（mac）：设备未在时限内开始执行，已取消。",
    );
  });
});
