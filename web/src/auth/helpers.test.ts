import { describe, expect, it, vi } from "vitest";
import {
  authErrorMessage,
  downloadTextFile,
  formatBase32Secret,
  normalizeTotpCode,
  passwordHint,
  passwordPolicyProblem,
} from "./helpers";
import { ApiError } from "../api/client";
import { translateForLocale } from "../i18n";
import type { TranslationKey } from "../i18n";
import type { MessageParams } from "../../../src/i18n/core/messages";

const zhT = (key: TranslationKey, params?: MessageParams) =>
  translateForLocale("zh-CN", key, params);
const fallback = translateForLocale("zh-CN", "error.operationFailed");

describe("formatBase32Secret", () => {
  it("groups into blocks of 4 and uppercases", () => {
    expect(formatBase32Secret("JBSWY3DPEHPK3PXP")).toBe("JBSW Y3DP EHPK 3PXP");
    expect(formatBase32Secret("jbsw y3dp")).toBe("JBSW Y3DP");
    expect(formatBase32Secret("")).toBe("");
  });
});

describe("password hints (local only)", () => {
  it("flags short, over-long and username-equal passwords", () => {
    expect(passwordHint("short", "jinzhongjia", zhT)).toContain("12");
    expect(passwordHint("x".repeat(257), "jinzhongjia", zhT)).toContain("256");
    expect(passwordHint("someusername12", "someusername12", zhT)).toContain("用户名");
    expect(passwordPolicyProblem("short", "jinzhongjia", zhT)).not.toBeNull();
    expect(passwordPolicyProblem("correct-horse-12", "jinzhongjia", zhT)).toBeNull();
    expect(passwordPolicyProblem("JINZHONGJIAAA", "jinzhongjia", zhT)).toBeNull(); // not equal, length ok
    expect(passwordHint("correct-horse-12", "jinzhongjia", zhT)).toContain("达标");
  });
});

describe("normalizeTotpCode", () => {
  it("keeps digits only, capped at 6", () => {
    expect(normalizeTotpCode("12a3 4567")).toBe("123456");
    expect(normalizeTotpCode("123")).toBe("123");
    expect(normalizeTotpCode("")).toBe("");
  });
});

describe("authErrorMessage", () => {
  it("appends the retry delay for 429s", () => {
    const error = new ApiError(
      429,
      "rate_limited",
      "请求过于频繁，请稍后再试",
      undefined,
      undefined,
      45,
    );
    expect(authErrorMessage(error, fallback, zhT, "zh-CN")).toContain("45秒钟");
    const minutes = new ApiError(
      429,
      "rate_limited",
      "请求过于频繁，请稍后再试",
      undefined,
      undefined,
      120,
    );
    expect(authErrorMessage(minutes, fallback, zhT, "zh-CN")).toContain("2分钟");
  });

  it("localizes the server's generic credential code", () => {
    const error = new ApiError(401, "invalid_credentials", "用户名、密码或验证码错误");
    expect(authErrorMessage(error, fallback, zhT, "zh-CN")).toBe(
      translateForLocale("zh-CN", "error.invalidCredentials"),
    );
  });

  it("localizes stable password-policy issue codes instead of server prose", () => {
    const error = new ApiError(
      400,
      "validation_failed",
      "Password does not meet the password policy",
      {
        issues: [
          { path: ["password"], code: "common_password", message: "This password is too common" },
        ],
      },
    );
    expect(authErrorMessage(error, fallback, zhT, "zh-CN")).toBe(
      translateForLocale("zh-CN", "password.common"),
    );
    const unknown = new ApiError(
      400,
      "validation_failed",
      "Password does not meet the password policy",
      {
        issues: [{ path: ["password"], code: "future_policy", message: "future" }],
      },
    );
    expect(authErrorMessage(unknown, fallback, zhT, "zh-CN")).toBe(
      translateForLocale("zh-CN", "error.validationFailed"),
    );
  });
});

describe("downloadTextFile", () => {
  it("creates a blob URL, clicks, and revokes the URL right after", () => {
    const createObjectURL = vi.fn(() => "blob:fake-url");
    const revokeObjectURL = vi.fn();
    const clickAnchor = vi.fn();
    downloadTextFile("codes.txt", "AAAA\n", { createObjectURL, revokeObjectURL, clickAnchor });
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickAnchor).toHaveBeenCalledWith("blob:fake-url", "codes.txt");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:fake-url");
    const order = [
      createObjectURL.mock.invocationCallOrder[0],
      clickAnchor.mock.invocationCallOrder[0],
      revokeObjectURL.mock.invocationCallOrder[0],
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("revokes even when the click throws", () => {
    const revokeObjectURL = vi.fn();
    expect(() =>
      downloadTextFile("codes.txt", "AAAA", {
        createObjectURL: () => "blob:x",
        revokeObjectURL,
        clickAnchor: () => {
          throw new Error("click failed");
        },
      }),
    ).toThrow("click failed");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:x");
  });
});
