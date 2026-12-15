import {
  SHIKI_DEFAULT_FOREGROUND_HEX,
  SHIKI_KNOWN_COLOR_HEXES,
} from "./themeColors";
import type { HighlightToken } from "./highlighter";

/**
 * Map a Shiki token to stylesheet classes (never inline styles — the panel
 * CSP is `style-src 'self'`). Colors normalize to lowercase 6-hex; unknown
 * or malformed colors fall back to the theme's default foreground class.
 * FontStyle bits (VS Code TextMate): 1 italic, 2 bold, 4 underline,
 * 8 strikethrough.
 */
const KNOWN_COLORS: ReadonlySet<string> = new Set(SHIKI_KNOWN_COLOR_HEXES);
const DEFAULT_CLASS = `shk-c-${SHIKI_DEFAULT_FOREGROUND_HEX}`;

/** Normalize "#ABC", "#AABBCCDD", "aabbcc" … to lowercase 6-hex, else default. */
export function normalizeColorHex(raw: unknown): string {
  if (typeof raw !== "string") return SHIKI_DEFAULT_FOREGROUND_HEX;
  let value = raw.trim().toLowerCase();
  if (value.startsWith("#")) value = value.slice(1);
  if (/^[0-9a-f]{3}$/.test(value)) {
    value = value
      .split("")
      .map((ch) => ch + ch)
      .join("");
  }
  if (/^[0-9a-f]{8}$/.test(value)) value = value.slice(0, 6);
  if (!/^[0-9a-f]{6}$/.test(value)) return SHIKI_DEFAULT_FOREGROUND_HEX;
  return KNOWN_COLORS.has(value) ? value : SHIKI_DEFAULT_FOREGROUND_HEX;
}

/** Class for a token color (already-normalized or raw hex are both accepted). */
export function colorClassFor(raw: unknown): string {
  return `shk-c-${normalizeColorHex(raw)}`;
}

/** Full class list for a token: one color class + any font-style classes. */
export function tokenClassName(token: HighlightToken): string {
  const classes = [colorClassFor(token.color)];
  const fontStyle = typeof token.fontStyle === "number" ? token.fontStyle : 0;
  if ((fontStyle & 1) !== 0) classes.push("shk-it");
  if ((fontStyle & 2) !== 0) classes.push("shk-bd");
  if ((fontStyle & 4) !== 0) classes.push("shk-ul");
  if ((fontStyle & 8) !== 0) classes.push("shk-st");
  return classes.join(" ");
}

/** Class used when a token color is unknown/missing (default foreground). */
export const DEFAULT_TOKEN_CLASS = DEFAULT_CLASS;
