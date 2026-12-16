import { describe, it } from "vitest";
import fc from "fast-check";
import {
  alarmMemoryFor,
  decideAlarmAction,
  NO_ALARM_MEMORY,
  UNKNOWN_ALARM_MEMORY,
  type AlarmMemory,
} from "../../../src/hub/alarm-dedupe";

// L5-style model-based checks for formal/tla/AlarmDedupe.tla, driving the
// REAL pure decision function used by HubDO. The integration interleavings
// (websocket frames, alarm firing, eviction, write failure) are covered in
// src/hub/durable-object.test.ts; these properties check the mathematical
// core over 1,000 deterministic counterexample-searching runs:
//   - every skip is coverage-sound (no needed alarm is omitted);
//   - in a stable regime repeated no-change frames converge after at most
//     one write, including the moving now+50 due-work clamp.

const ALARM_SEED = 202_612_16;
const NUM_RUNS = 1000;
const MAX_TIME = 1_000_000;

const timeArb = fc.integer({ min: 0, max: MAX_TIME });
const nullableTimeArb = fc.option(timeArb, { nil: null });

interface Scenario {
  now: number;
  next: number;
  actual: number | null;
  memoryUnknown: boolean;
  increments: number[];
}

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  now: timeArb,
  next: timeArb,
  actual: nullableTimeArb,
  memoryUnknown: fc.boolean(),
  increments: fc.array(fc.integer({ min: 0, max: 20 }), { minLength: 20, maxLength: 20 }),
});

function accurateMemory(actual: number | null, unknown: boolean): AlarmMemory {
  if (unknown) return UNKNOWN_ALARM_MEMORY;
  return actual === null ? NO_ALARM_MEMORY : alarmMemoryFor(actual);
}

function readBack(memory: AlarmMemory, actual: number | null): AlarmMemory {
  if (memory.state !== "unknown") return memory;
  return actual === null ? NO_ALARM_MEMORY : alarmMemoryFor(actual);
}

function covers(next: number | null, now: number, actual: number | null): boolean {
  if (next === null) return actual === null;
  return actual !== null && actual <= Math.max(next, now + 50);
}

describe("L5 alarm dedupe model (fast-check)", () => {
  it("every skip is coverage-sound and every set uses the exact computed target", () => {
    fc.assert(
      fc.property(
        timeArb,
        nullableTimeArb,
        nullableTimeArb,
        fc.boolean(),
        (now, next, actualBeforeRead, memoryUnknown) => {
          const memory = readBack(
            accurateMemory(actualBeforeRead, memoryUnknown),
            actualBeforeRead,
          );
          const action = decideAlarmAction({ next, now, memory });
          const target = next === null ? null : Math.max(next, now + 50);

          if (action.type === "skip") {
            return covers(next, now, actualBeforeRead);
          }
          if (action.type === "set") {
            return target !== null && action.at === target;
          }
          return next === null;
        },
      ),
      { seed: ALARM_SEED, numRuns: NUM_RUNS },
    );
  });

  it("stable no-change frames produce at most one write after read-back convergence", () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        let now = scenario.now;
        let actual = scenario.actual;
        let memory = accurateMemory(actual, scenario.memoryUnknown);
        let writes = 0;

        for (const increment of scenario.increments) {
          now += increment;
          memory = readBack(memory, actual);
          const action = decideAlarmAction({ next: scenario.next, now, memory });
          if (action.type === "skip") continue;
          writes += 1;
          if (action.type === "set") {
            actual = action.at;
            memory = alarmMemoryFor(action.at);
          } else {
            actual = null;
            memory = NO_ALARM_MEMORY;
          }
        }

        return writes <= 1 && covers(scenario.next, now, actual);
      }),
      { seed: ALARM_SEED, numRuns: NUM_RUNS },
    );
  });
});
