// Alarm write dedupe for HubDO. The memory is deliberately tri-state:
// "unknown" is not the same as "no alarm" — after DO eviction or any
// failed/uncertain write we must read storage (or conservatively write)
// instead of assuming either presence or absence.

export type AlarmMemory = { state: "unknown" } | { state: "none" } | { state: "set"; at: number };

export type AlarmAction = { type: "skip" } | { type: "set"; at: number } | { type: "delete" };

export const UNKNOWN_ALARM_MEMORY: AlarmMemory = { state: "unknown" };
export const NO_ALARM_MEMORY: AlarmMemory = { state: "none" };

export function alarmMemoryFor(at: number): AlarmMemory {
  return { state: "set", at };
}

export function invalidateAlarmMemory(): AlarmMemory {
  return UNKNOWN_ALARM_MEMORY;
}

export function memoryAfterAlarmWrite(action: Exclude<AlarmAction, { type: "skip" }>): AlarmMemory {
  return action.type === "set" ? alarmMemoryFor(action.at) : NO_ALARM_MEMORY;
}

/**
 * Choose the storage write needed for `next` (the raw nextAlarmAt result).
 *
 * Correctness rule: never skip a write unless the already-known alarm is
 * guaranteed to fire no later than the desired target. The exact-target
 * case is always redundant. When `next` is already due (or inside the
 * runtime-imposed 50 ms clamp), an earlier pending alarm is also sufficient:
 * it will fire no later than the moving `now + 50` target, so skipping it
 * neither repeats writes nor pushes due work further into the future.
 */
export function decideAlarmAction(input: {
  next: number | null;
  now: number;
  memory: AlarmMemory;
}): AlarmAction {
  const { next, now, memory } = input;
  if (next === null) {
    return memory.state === "none" ? { type: "skip" } : { type: "delete" };
  }

  const target = Math.max(next, now + 50);
  if (memory.state === "set") {
    if (memory.at === target) return { type: "skip" };
    if (next <= now + 50 && memory.at <= target) return { type: "skip" };
  }
  return { type: "set", at: target };
}
