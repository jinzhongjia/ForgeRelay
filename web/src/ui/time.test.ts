import { describe, expect, it } from "vitest";
import { formatDateTime, relativeText } from "./time";

// B2: relativeText must handle future timestamps (deadlines) instead of
// reporting every future time as 刚刚.
describe("relativeText", () => {
  const now = 1_700_000_000_000;

  it("past: 刚刚 / N 分钟前 / N 小时前 / N 天前", () => {
    expect(relativeText(now - 5_000, now)).toBe("刚刚");
    expect(relativeText(now - 5 * 60_000, now)).toBe("5 分钟前");
    expect(relativeText(now - 2 * 3_600_000, now)).toBe("2 小时前");
    expect(relativeText(now - 3 * 86_400_000, now)).toBe("3 天前");
  });

  it("future: 正在临近的截止期显示为 N 分钟后 / N 小时后 / N 天后，绝不是刚刚", () => {
    expect(relativeText(now + 30 * 60_000, now)).toBe("30 分钟后");
    expect(relativeText(now + 2 * 3_600_000, now)).toBe("2 小时后");
    expect(relativeText(now + 86_400_000, now)).toBe("1 天后");
  });

  it("within a minute either way is 刚刚; far-out dates fall back to the full date", () => {
    expect(relativeText(now + 30_000, now)).toBe("刚刚");
    expect(relativeText(now - 30_000, now)).toBe("刚刚");
    const farFuture = now + 40 * 86_400_000;
    expect(relativeText(farFuture, now)).toBe(formatDateTime(farFuture));
    const farPast = now - 40 * 86_400_000;
    expect(relativeText(farPast, now)).toBe(formatDateTime(farPast));
  });

  it("missing input renders —", () => {
    expect(relativeText(null, now)).toBe("—");
    expect(relativeText(undefined, now)).toBe("—");
  });
});
