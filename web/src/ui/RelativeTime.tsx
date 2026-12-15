import { createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { formatDateTime, relativeText } from "./time";

export interface RelativeTimeProps {
  time: number | null | undefined;
  class?: string;
}

/** "3 分钟前" relative label; the full timestamp is on hover. Refreshes periodically. */
export function RelativeTime(props: RelativeTimeProps) {
  const [now, setNow] = createSignal(Date.now());
  let timer: number | undefined;

  onMount(() => {
    timer = window.setInterval(() => setNow(Date.now()), 30_000);
  });
  onCleanup(() => {
    if (timer !== undefined) window.clearInterval(timer);
  });

  const text = createMemo(() => relativeText(props.time, now()));
  const full = createMemo(() => formatDateTime(props.time ?? null));

  return (
    <time
      class={`relative-time ${props.class ?? ""}`}
      datetime={props.time != null ? new Date(props.time).toISOString() : undefined}
      title={full()}
    >
      {text()}
    </time>
  );
}
