import { statusMeta } from "./status";

export interface StatusPillProps {
  value: string;
  class?: string;
}

/** Chinese status label with the raw value on hover (single shared mapping). */
export function StatusPill(props: StatusPillProps) {
  const meta = () => statusMeta(props.value);
  return (
    <span class={`pill pill-${meta().tone} ${props.class ?? ""}`} title={props.value}>
      {meta().label}
    </span>
  );
}
