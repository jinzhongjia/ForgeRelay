import { createSignal, For, onCleanup, Show } from "solid-js";
import { Download } from "lucide-solid";
import { downloadTextFile } from "../auth/helpers";
import { useI18n } from "../i18n";
import { Button } from "./Button";
import { Checkbox } from "./Form";
import { CopyButton } from "./CopyButton";

export interface RecoveryCodesProps {
  /** One-time recovery codes (signal-owned by the parent page). */
  codes: string[];
  /** Label of the continue/done button. */
  doneLabel?: string;
  /** Require the "I have saved the recovery codes" checkbox before continuing (default true). */
  requireSaved?: boolean;
  onDone: () => void;
  /**
   * Called when this display unmounts, so the parent can clear the codes
   * from its signals (they must not linger in memory after leaving).
   */
  onClear?: () => void;
}

/**
 * One-time-only display of recovery codes (setup finish and recovery-code
 * regeneration). Codes render as plain text nodes; copy/download go through
 * the clipboard / a Blob URL that is revoked immediately after the click.
 */
export function RecoveryCodes(props: RecoveryCodesProps) {
  const { t } = useI18n();
  const [saved, setSaved] = createSignal(false);

  onCleanup(() => {
    setSaved(false);
    props.onClear?.();
  });

  const allCodesText = () => props.codes.join("\n");
  const canContinue = () => props.requireSaved === false || saved();

  const download = () => {
    downloadTextFile(
      "forgerelay-recovery-codes.txt",
      `${t("recovery.fileHeader")}\n\n${allCodesText()}\n`,
    );
  };

  return (
    <div class="stack">
      <div class="banner banner-warning" role="alert">
        <strong>{t("recovery.oneTimeTitle")}</strong>
        <span> {t("recovery.oneTimeBody")}</span>
      </div>
      <ol class="recovery-list">
        <For each={props.codes}>
          {(code) => (
            <li class="recovery-item">
              <code class="recovery-code mono">{code}</code>
              <CopyButton text={code} iconOnly ariaLabel={t("recovery.copyCode")} />
            </li>
          )}
        </For>
      </ol>
      <div class="inline-flex">
        <CopyButton text={allCodesText()} label={t("recovery.copyAll")} />
        <Button variant="secondary" onClick={download}>
          <Download size={14} />
          {t("recovery.download")}
        </Button>
      </div>
      <Show when={props.requireSaved !== false}>
        <Checkbox
          checked={saved()}
          onChange={setSaved}
          label={t("recovery.saved")}
          id="recovery-saved-confirm"
        />
      </Show>
      <div>
        <Button disabled={!canContinue()} onClick={() => props.onDone()}>
          {props.doneLabel ?? t("login.continue")}
        </Button>
      </div>
    </div>
  );
}
