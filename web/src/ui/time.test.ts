import { describe, expect, it } from "vitest";
import { formatDateTime, relativeText } from "./time";

// B2: relativeText must handle future timestamps (deadlines) instead of
// reporting every future time as just-now.
describe("relativeText", () => {
  const now = 1_700_000_000_000;
  const zh = (ms: number | null | undefined, at = now) => relativeText(ms, at, "zh-CN", "刚刚");
  const en = (ms: number | null | undefined, at = now) => relativeText(ms, at, "en", "just now");

  it("past: just-now / minutes / hours / days ago", () => {
    expect(zh(now - 5_000)).toBe("刚刚");
    expect(zh(now - 5 * 60_000)).toBe("5分钟前");
    expect(zh(now - 2 * 3_600_000)).toBe("2小时前");
    expect(zh(now - 3 * 86_400_000)).toBe("3天前");
    expect(en(now - 5 * 60_000)).toBe("5 minutes ago");
  });

  it("future: approaching deadlines use minutes/hours/days in the future, never just-now", () => {
    expect(zh(now + 30 * 60_000)).toBe("30分钟后");
    expect(zh(now + 2 * 3_600_000)).toBe("2小时后");
    expect(zh(now + 86_400_000)).toBe("1天后");
    expect(en(now + 30 * 60_000)).toBe("in 30 minutes");
  });

  it("within a minute either way is just-now; far-out dates fall back to the full date", () => {
    expect(zh(now + 30_000)).toBe("刚刚");
    expect(zh(now - 30_000)).toBe("刚刚");
    const farFuture = now + 40 * 86_400_000;
    expect(zh(farFuture)).toBe(formatDateTime(farFuture, "zh-CN"));
    const farPast = now - 40 * 86_400_000;
    expect(zh(farPast)).toBe(formatDateTime(farPast, "zh-CN"));
  });

  it("missing input renders —", () => {
    expect(zh(null)).toBe("—");
    expect(zh(undefined)).toBe("—");
  });
});
