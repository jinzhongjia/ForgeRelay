import { formatBase32Secret } from "../auth/helpers";
import { useI18n } from "../i18n";
import { CopyButton } from "./CopyButton";
import { QrCode } from "./QrCode";

export interface TotpSecretDisplayProps {
  /** Raw base32 TOTP secret (one-time enrollment material). */
  secret: string;
  /** otpauth:// URI encoded into the QR code. */
  otpauthUrl: string;
}

/**
 * TOTP enrollment material: QR code (SVG rects only) plus the grouped
 * base32 secret with copy, for authenticators that cannot scan. The
 * secret lives only in the parent page's signal and is cleared when the
 * page is left (parent onCleanup).
 */
export function TotpSecretDisplay(props: TotpSecretDisplayProps) {
  const { t } = useI18n();
  return (
    <div class="stack">
      <p class="muted">{t("totp.instructions")}</p>
      <div class="qr-wrap">
        <QrCode value={props.otpauthUrl} label={t("totp.qrLabel")} />
      </div>
      <div class="stack-tight">
        <span class="field-label">{t("totp.manualSecret")}</span>
        <span class="inline-flex">
          <code class="secret-value mono">{formatBase32Secret(props.secret)}</code>
          <CopyButton text={props.secret} label={t("totp.copySecret")} />
        </span>
        <span class="field-help">{t("totp.secretWarning")}</span>
      </div>
    </div>
  );
}
