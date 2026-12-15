import { createSignal, For, onCleanup, Show } from "solid-js";
import { Download } from "lucide-solid";
import { downloadTextFile } from "../auth/helpers";
import { Button } from "./Button";
import { Checkbox } from "./Form";
import { CopyButton } from "./CopyButton";

export interface RecoveryCodesProps {
  /** One-time recovery codes (signal-owned by the parent page). */
  codes: string[];
  /** Label of the continue/done button. */
  doneLabel?: string;
  /** Require the “我已保存恢复码” checkbox before continuing (default true). */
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
      `ForgeRelay 恢复码（仅显示一次，请妥善保存）\n\n${allCodesText()}\n`,
    );
  };

  return (
    <div class="stack">
      <div class="banner banner-warning" role="alert">
        <strong>恢复码仅显示一次。</strong>
        <span>
          {" "}
          每个恢复码只能使用一次，用于无法使用验证器时登录或重置双因素认证。请立即复制或下载保存到安全的地方，关闭此页后将无法再次查看。
        </span>
      </div>
      <ol class="recovery-list">
        <For each={props.codes}>
          {(code) => (
            <li class="recovery-item">
              <code class="recovery-code mono">{code}</code>
              <CopyButton text={code} iconOnly ariaLabel="复制恢复码" />
            </li>
          )}
        </For>
      </ol>
      <div class="inline-flex">
        <CopyButton text={allCodesText()} label="复制全部恢复码" />
        <Button variant="secondary" onClick={download}>
          <Download size={14} />
          下载恢复码 .txt
        </Button>
      </div>
      <Show when={props.requireSaved !== false}>
        <Checkbox
          checked={saved()}
          onChange={setSaved}
          label="我已保存恢复码"
          id="recovery-saved-confirm"
        />
      </Show>
      <div>
        <Button disabled={!canContinue()} onClick={() => props.onDone()}>
          {props.doneLabel ?? "继续"}
        </Button>
      </div>
    </div>
  );
}
