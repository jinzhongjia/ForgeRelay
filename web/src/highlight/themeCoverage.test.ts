import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import githubLight from "@shikijs/themes/github-light";
import {
  SHIKI_DEFAULT_FOREGROUND_HEX,
  SHIKI_KNOWN_COLOR_HEXES,
} from "./themeColors";

/** Raw normalization (no known-color filtering) mirroring the generator. */
function normalize(raw: unknown): string | null {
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
  return /^[0-9a-f]{6}$/.test(value) ? value : null;
}

/** Every color the github-light theme can produce for a token. */
function producerColors(): Set<string> {
  const out = new Set<string>();
  const theme = githubLight as unknown as {
    colors?: Record<string, string>;
    tokenColors?: { settings?: { foreground?: string } }[];
    semanticTokenColors?: Record<string, string | { foreground?: string }>;
  };
  const editorFg = normalize(theme.colors?.["editor.foreground"]);
  if (editorFg !== null) out.add(editorFg);
  for (const rule of theme.tokenColors ?? []) {
    const fg = normalize(rule.settings?.foreground);
    if (fg !== null) out.add(fg);
  }
  for (const value of Object.values(theme.semanticTokenColors ?? {})) {
    const fg = normalize(typeof value === "string" ? value : value?.foreground);
    if (fg !== null) out.add(fg);
  }
  return out;
}

function readStylesheet(): string {
  try {
    return readFileSync(fileURLToPath(new URL("./shiki-colors.css", import.meta.url)), "utf8");
  } catch {
    // jsdom rewrites import.meta.url to http — fall back to cwd-relative paths.
  }
  const candidates = [
    join(process.cwd(), "web/src/highlight/shiki-colors.css"),
    join(process.cwd(), "src/highlight/shiki-colors.css"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate, "utf8");
  }
  throw new Error(`shiki-colors.css not found from cwd ${process.cwd()}`);
}

const css = readStylesheet();

describe("github-light color coverage", () => {
  it("has a generated class for every color the theme can produce", () => {
    const producers = producerColors();
    expect(producers.size).toBeGreaterThan(0);
    for (const hex of producers) {
      expect(SHIKI_KNOWN_COLOR_HEXES, `known list missing #${hex}`).toContain(hex);
      expect(css, `stylesheet missing .shk-c-${hex}`).toContain(`.shk-c-${hex} {`);
      expect(css, `stylesheet missing color for #${hex}`).toContain(`color: #${hex};`);
    }
  });

  it("known list and stylesheet agree exactly", () => {
    for (const hex of SHIKI_KNOWN_COLOR_HEXES) {
      expect(css).toContain(`.shk-c-${hex} {`);
    }
    const inCss = new Set(
      [...css.matchAll(/\.shk-c-([0-9a-f]{6}) \{/g)].map((m) => m[1]!),
    );
    expect(inCss).toEqual(new Set(SHIKI_KNOWN_COLOR_HEXES));
  });

  it("defaults to the theme editor foreground", () => {
    const theme = githubLight as unknown as { colors?: Record<string, string> };
    expect(SHIKI_DEFAULT_FOREGROUND_HEX).toBe(
      normalize(theme.colors?.["editor.foreground"]),
    );
    expect(SHIKI_KNOWN_COLOR_HEXES).toContain(SHIKI_DEFAULT_FOREGROUND_HEX);
  });

  it("ships italic/bold/underline classes", () => {
    expect(css).toContain(".shk-it {");
    expect(css).toContain(".shk-bd {");
    expect(css).toContain(".shk-ul {");
  });
});
