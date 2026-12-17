import { useI18n } from "../i18n";
import type { StatusMeta } from "./status";
import { dropReasonMeta, localizedStatusLabel, routingSourceMeta, statusMeta } from "./status";

export interface StatusPillProps {
  value: string;
  class?: string;
}

function LabelPill(props: { value: string; meta: StatusMeta; class?: string }) {
  const { t } = useI18n();
  return (
    <span class={`pill pill-${props.meta.tone} ${props.class ?? ""}`} title={props.value}>
      {localizedStatusLabel(props.meta, props.value, t)}
    </span>
  );
}

/** Localized status label with the raw value on hover (single shared mapping). */
export function StatusPill(props: StatusPillProps) {
  return <LabelPill value={props.value} meta={statusMeta(props.value)} class={props.class} />;
}

/** Routing source as a labelled pill (explicit/label/single/ai/default); raw value on hover. */
export function RoutingSourcePill(props: { value: string; class?: string }) {
  return (
    <LabelPill value={props.value} meta={routingSourceMeta(props.value)} class={props.class} />
  );
}

/** Receipt drop reason as a labelled pill; unknown reasons render raw. */
export function DropReasonPill(props: { value: string; class?: string }) {
  return <LabelPill value={props.value} meta={dropReasonMeta(props.value)} class={props.class} />;
}
