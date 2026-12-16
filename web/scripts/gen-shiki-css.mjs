#!/usr/bin/env node
// Generate the Shiki github-light token-color stylesheet + color list from the
// installed @shikijs/themes/github-light package (single source of truth):
//   web/src/highlight/shiki-colors.css   (.shk-c-<hex> + font-style classes)
//   web/src/highlight/themeColors.ts     (default foreground + known hexes)
//
// Why generated: the panel CSP (style-src 'self', no inline styles) forbids
// Shiki's inline `color:` styles, so each token color is rendered through a
// generated class. Every color the theme can produce (editor foreground +
// every token-color rule foreground) gets a class; unknown colors fall back
// to the default foreground class at runtime (web/src/highlight/tokenClasses.ts).
//
// Run: node web/scripts/gen-shiki-css.mjs   (re-run after bumping shiki)
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import githubLight from "@shikijs/themes/github-light";

const theme = githubLight;
if (theme === null || typeof theme !== "object" || theme.name !== "github-light") {
  throw new Error("unexpected @shikijs/themes/github-light shape");
}

/** Normalize a CSS hex color to lowercase 6-digit hex (alpha dropped). */
function normalizeColor(raw) {
  if (typeof raw !== "string") return null;
  let value = raw.trim().toLowerCase();
  if (value.startsWith("#")) value = value.slice(1);
  if (/^[0-9a-f]{3}$/.test(value)) {
    value = value
      .split("")
      .map((ch) => ch + ch)
      .join("");
  }
  if (/^[0-9a-f]{8}$/.test(value)) value = value.slice(0, 6);
  if (!/^[0-9a-f]{6}$/.test(value)) return null;
  return value;
}

const producerColors = new Set();
const editorForeground = normalizeColor(theme.colors?.["editor.foreground"]);
if (editorForeground !== null) producerColors.add(editorForeground);
for (const rule of theme.tokenColors ?? []) {
  const fg = normalizeColor(rule?.settings?.foreground);
  if (fg !== null) producerColors.add(fg);
}
const semantic = theme.semanticTokenColors ?? {};
for (const value of Object.values(semantic)) {
  const fg = normalizeColor(typeof value === "string" ? value : value?.foreground);
  if (fg !== null) producerColors.add(fg);
}
if (editorForeground === null || producerColors.size === 0) {
  throw new Error("could not derive any colors from github-light theme");
}
const known = [...producerColors].sort();

const cssHeader = `/* Generated from @shikijs/themes/github-light by web/scripts/gen-shiki-css.mjs — do not edit by hand.
   One class per color the theme can produce (editor foreground + token rules),
   plus font-style classes. Colors are lowercase 6-hex; see tokenClasses.ts. */`;
const cssRules = known.map((hex) => `.shk-c-${hex} {\n  color: #${hex};\n}`);
const styleRules = [
  ".shk-it {\n  font-style: italic;\n}",
  ".shk-bd {\n  font-weight: 700;\n}",
  ".shk-ul {\n  text-decoration: underline;\n}",
  ".shk-st {\n  text-decoration: line-through;\n}",
];
const cssPath = fileURLToPath(new URL("../src/highlight/shiki-colors.css", import.meta.url));
writeFileSync(cssPath, `${cssHeader}\n${[...cssRules, ...styleRules].join("\n")}\n`, "utf8");

const tsHeader = `/* Generated from @shikijs/themes/github-light by web/scripts/gen-shiki-css.mjs — do not edit by hand.
   Re-run the generator after bumping shiki; themeCoverage.test.ts fails if this drifts from the theme. */`;
const tsBody = [
  `export const SHIKI_THEME_NAME = "github-light" as const;`,
  `/** Editor foreground of github-light; unknown token colors fall back to this. */`,
  `export const SHIKI_DEFAULT_FOREGROUND_HEX = "${editorForeground}";`,
  `/** Every 6-hex color the github-light theme can produce for a token. */`,
  `export const SHIKI_KNOWN_COLOR_HEXES: readonly string[] = [`,
  ...known.map((hex) => `  "${hex}",`),
  `];`,
  ``,
].join("\n");
const tsPath = fileURLToPath(new URL("../src/highlight/themeColors.ts", import.meta.url));
writeFileSync(tsPath, `${tsHeader}\n${tsBody}`, "utf8");

console.log(
  `gen-shiki-css: ${known.length} color(s), default #${editorForeground} -> ${cssPath} + ${tsPath}`,
);
