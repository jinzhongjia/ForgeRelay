import { createMemo, For } from "solid-js";
import qrcode from "qrcode-generator";
import { useI18n } from "../i18n";

// QR rendering for TOTP enrollment (otpauth:// URI). The matrix comes from
// the tiny MIT-licensed qrcode-generator library (exact pinned version);
// the SVG is built exclusively from <svg>/<rect> element nodes — never
// from injected markup, data-URL images, or style attributes (§2).

/** Boolean module matrix (true = dark) for a piece of text (byte mode). */
export function qrMatrix(text: string): boolean[][] {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const rows: boolean[][] = [];
  for (let row = 0; row < count; row += 1) {
    const cells: boolean[] = [];
    for (let col = 0; col < count; col += 1) cells.push(qr.isDark(row, col));
    rows.push(cells);
  }
  return rows;
}

export interface QrCodeProps {
  /** Text to encode (the otpauth:// URI). Never rendered as markup. */
  value: string;
  label?: string;
  class?: string;
}

const QUIET_ZONE = 2;

export function QrCode(props: QrCodeProps) {
  const { t } = useI18n();
  const matrix = createMemo<boolean[][]>(() => {
    if (props.value === "") return [];
    try {
      return qrMatrix(props.value);
    } catch {
      return [];
    }
  });
  const size = () => matrix().length + QUIET_ZONE * 2;

  return (
    <svg
      class={`qr-code ${props.class ?? ""}`}
      viewBox={`0 0 ${size()} ${size()}`}
      role="img"
      aria-label={props.label ?? t("qr.codeLabel")}
    >
      <rect class="qr-bg" x={0} y={0} width={size()} height={size()} />
      <For each={matrix()}>
        {(row, rowIndex) => (
          <For each={row}>
            {(dark, colIndex) => (
              <>
                {dark ? (
                  <rect
                    class="qr-dark"
                    x={colIndex() + QUIET_ZONE}
                    y={rowIndex() + QUIET_ZONE}
                    width={1}
                    height={1}
                  />
                ) : null}
              </>
            )}
          </For>
        )}
      </For>
    </svg>
  );
}
