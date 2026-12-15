import { SHIKI_THEME_NAME } from "./themeColors";

/**
 * Lazy Shiki highlighter (fine-grained bundle, docs/panel-spa-plan.md §2):
 * `shiki/core` + the pure-JS RegExp engine (`shiki/engine/javascript`, no
 * WASM — the Oniguruma engine would need 'wasm-unsafe-eval' in the CSP) +
 * only the YAML/JSON languages and the github-light theme. Everything is behind
 * dynamic import so non-config pages never download it, and the full
 * `shiki` bundle is never imported.
 *
 * Highlighting is progressive enhancement: any load/tokenize failure
 * resolves to `null` and callers render plain text. The failure is cached
 * (no retry per keystroke); tests use `resetHighlighterCacheForTest`.
 */
export interface HighlightToken {
  content: string;
  /** 6- or 8-digit hex color, e.g. "#22863A". */
  color?: string;
  /** FontStyle bitmask: 1 italic, 2 bold, 4 underline, 8 strikethrough. */
  fontStyle?: number;
}

interface HighlighterLike {
  codeToTokensBase(
    code: string,
    options: { lang: string; theme: string },
  ): HighlightToken[][];
}

/** Files larger than this are shown plain (span-per-token DOM stays cheap). */
export const MAX_HIGHLIGHT_LINES = 2000;

export function countLines(code: string): number {
  return code === "" ? 1 : code.split("\n").length;
}

export function isHighlightable(code: string): boolean {
  return countLines(code) <= MAX_HIGHLIGHT_LINES;
}

/** Languages bundled into the lazy highlighter. */
export type HighlightLang = "yaml" | "json";

let cached: Promise<HighlighterLike | null> | null = null;

async function loadHighlighter(): Promise<HighlighterLike> {
  const [coreMod, engineMod, yamlMod, jsonMod, themeMod] = await Promise.all([
    import("shiki/core"),
    import("shiki/engine/javascript"),
    import("@shikijs/langs/yaml"),
    import("@shikijs/langs/json"),
    import("@shikijs/themes/github-light"),
  ]);
  const langs = [yamlMod.default, jsonMod.default].flatMap((mod: unknown) =>
    Array.isArray(mod) ? mod : [mod],
  ) as never[];
  const created: unknown = await coreMod.createHighlighterCore({
    themes: [themeMod.default] as never[],
    langs,
    engine: engineMod.createJavaScriptRegexEngine({ forgiving: true }),
  });
  return created as HighlighterLike;
}

/** Singleton highlighter; resolves to `null` when loading failed. */
export function getHighlighter(): Promise<HighlighterLike | null> {
  cached ??= loadHighlighter().catch(() => null);
  return cached;
}

/** Tokenize `code` as `lang`, or `null` (plain-text fallback) on any failure. */
export async function tokenize(
  code: string,
  lang: HighlightLang,
): Promise<HighlightToken[][] | null> {
  const highlighter = await getHighlighter();
  if (highlighter === null) return null;
  try {
    return highlighter.codeToTokensBase(code, { lang, theme: SHIKI_THEME_NAME });
  } catch {
    return null;
  }
}

/** Tokenize YAML, or `null` (plain-text fallback) on any failure. */
export function tokenizeYaml(code: string): Promise<HighlightToken[][] | null> {
  return tokenize(code, "yaml");
}

/** Test seam: forget the cached highlighter/failure between tests. */
export function resetHighlighterCacheForTest(): void {
  cached = null;
}
