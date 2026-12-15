import { formatBase32Secret } from "../auth/helpers";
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
  return (
    <div class="stack">
      <p class="muted">
        使用验证器 App 扫描二维码，或手动输入下方密钥，然后在验证器中查看 6 位验证码完成绑定。
      </p>
      <div class="qr-wrap">
        <QrCode value={props.otpauthUrl} label="双因素认证二维码" />
      </div>
      <div class="stack-tight">
        <span class="field-label">手动输入密钥</span>
        <span class="inline-flex">
          <code class="secret-value mono">{formatBase32Secret(props.secret)}</code>
          <CopyButton text={props.secret} label="复制密钥" />
        </span>
        <span class="field-help">密钥仅在本次设置中显示，请勿截图分享或写入日志。</span>
      </div>
    </div>
  );
}
