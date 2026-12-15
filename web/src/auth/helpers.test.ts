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

describe("formatBase32Secret", () => {
  it("groups into blocks of 4 and uppercases", () => {
    expect(formatBase32Secret("JBSWY3DPEHPK3PXP")).toBe("JBSW Y3DP EHPK 3PXP");
    expect(formatBase32Secret("jbsw y3dp")).toBe("JBSW Y3DP");
    expect(formatBase32Secret("")).toBe("");
  });
});

describe("password hints (local only)", () => {
  it("flags short, over-long and username-equal passwords", () => {
    expect(passwordHint("short")).toContain("12");
    expect(passwordHint("x".repeat(257))).toContain("256");
    expect(passwordHint("someusername12", "someusername12")).toContain("用户名");
    expect(passwordPolicyProblem("short")).not.toBeNull();
    expect(passwordPolicyProblem("correct-horse-12")).toBeNull();
    expect(passwordPolicyProblem("JINZHONGJIAAA")).toBeNull(); // not equal, length ok
    expect(passwordHint("correct-horse-12")).toContain("达标");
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
    expect(authErrorMessage(error)).toContain("约 45 秒");
    const minutes = new ApiError(
      429,
      "rate_limited",
      "请求过于频繁，请稍后再试",
      undefined,
      undefined,
      120,
    );
    expect(authErrorMessage(minutes)).toContain("约 2 分钟");
  });

  it("passes through the server's generic message", () => {
    const error = new ApiError(401, "invalid_credentials", "用户名、密码或验证码错误");
    expect(authErrorMessage(error)).toBe("用户名、密码或验证码错误");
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
