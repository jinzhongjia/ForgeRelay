import { describe, expect, it } from "vitest";
import {
  alarmMemoryFor,
  decideAlarmAction,
  NO_ALARM_MEMORY,
  UNKNOWN_ALARM_MEMORY,
} from "./alarm-dedupe";

describe("decideAlarmAction", () => {
  it("skips an exact unchanged target", () => {
    expect(
      decideAlarmAction({
        next: 10_000,
        now: 1_000,
        memory: alarmMemoryFor(10_000),
      }),
    ).toEqual({ type: "skip" });
  });

  it("sets an earlier future target even when another alarm is pending", () => {
    expect(
      decideAlarmAction({
        next: 5_000,
        now: 1_000,
        memory: alarmMemoryFor(10_000),
      }),
    ).toEqual({ type: "set", at: 5_000 });
  });

  it("keeps the current behavior for a later future target", () => {
    expect(
      decideAlarmAction({
        next: 20_000,
        now: 1_000,
        memory: alarmMemoryFor(10_000),
      }),
    ).toEqual({ type: "set", at: 20_000 });
  });

  it("does not move a pending alarm later for overdue work", () => {
    expect(
      decideAlarmAction({
        next: 900,
        now: 2_000,
        memory: alarmMemoryFor(2_010),
      }),
    ).toEqual({ type: "skip" });
  });

  it("applies the same moving-clamp rule inside the 50 ms arming floor", () => {
    expect(
      decideAlarmAction({
        next: 2_020,
        now: 2_000,
        memory: alarmMemoryFor(2_010),
      }),
    ).toEqual({ type: "skip" });
  });

  it("sets when an overdue target is earlier than the pending alarm", () => {
    expect(
      decideAlarmAction({
        next: 900,
        now: 2_000,
        memory: alarmMemoryFor(3_000),
      }),
    ).toEqual({ type: "set", at: 2_050 });
  });

  it("treats unknown memory conservatively", () => {
    expect(decideAlarmAction({ next: 10_000, now: 1_000, memory: UNKNOWN_ALARM_MEMORY })).toEqual({
      type: "set",
      at: 10_000,
    });
    expect(decideAlarmAction({ next: null, now: 1_000, memory: UNKNOWN_ALARM_MEMORY })).toEqual({
      type: "delete",
    });
  });

  it("dedupes delete when storage is known to have no alarm", () => {
    expect(decideAlarmAction({ next: null, now: 1_000, memory: NO_ALARM_MEMORY })).toEqual({
      type: "skip",
    });
    expect(decideAlarmAction({ next: null, now: 1_000, memory: alarmMemoryFor(2_000) })).toEqual({
      type: "delete",
    });
  });
});
