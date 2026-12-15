// Pure time formatting helpers (epoch ms in, display strings out).

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** "YYYY-MM-DD HH:mm:ss" in local time, or "—" for missing/invalid input. */
export function formatDateTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "—";
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  );
}

/**
 * Chinese relative label for past AND future timestamps (deadlines are
 * in the future): 刚刚 / N 分钟前 / N 小时前 / N 天前 for the past,
 * N 分钟后 / N 小时后 / N 天后 for the future; far-out dates fall back
 * to the formatted date. The full timestamp is carried separately
 * (RelativeTime puts it on hover).
 */
export function relativeText(ms: number | null | undefined, nowMs: number): string {
  if (ms === null || ms === undefined) return "—";
  const diff = ms - nowMs;
  const abs = Math.abs(diff);
  if (abs < 60_000) return "刚刚";
  const suffix = diff > 0 ? "后" : "前";
  if (abs < 3_600_000) return `${Math.floor(abs / 60_000)} 分钟${suffix}`;
  if (abs < 86_400_000) return `${Math.floor(abs / 3_600_000)} 小时${suffix}`;
  if (abs < 30 * 86_400_000) return `${Math.floor(abs / 86_400_000)} 天${suffix}`;
  return formatDateTime(ms);
}

/** "MM:SS" countdown label for a remaining-milliseconds value. */
export function countdownText(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${pad2(minutes)}:${pad2(seconds)}`;
}
