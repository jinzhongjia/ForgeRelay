import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import type { HighlightLang, HighlightToken } from "../highlight/highlighter";
import { useI18n } from "../i18n";
import { isHighlightable, tokenize } from "../highlight/highlighter";
import { TokenLines } from "./HighlightedCode";

/** Line height shared by gutter, highlight layer and textarea (CSS: 20px). */
export const YAML_LINE_HEIGHT_PX = 20;
/** Debounce for re-tokenizing while typing (only the latest result applies). */
const TOKENIZE_DEBOUNCE_MS = 70;

export interface YamlEditorProps {
  id?: string;
  value: string;
  onInput: (value: string) => void;
  ariaLabel?: string;
  /** Register the textarea element (e.g. for error-line focus jumps). */
  textareaRef?: (el: HTMLTextAreaElement) => void;
  /** Highlight language; defaults to "yaml". */
  lang?: HighlightLang;
  /** Visible rows (default 18). */
  rows?: number;
  /** Shorter minimum height for secondary editors. */
  compact?: boolean;
  placeholder?: string;
}

/**
 * YAML (or JSON, via `lang`) editor with syntax highlighting via the overlay technique: a <pre>
 * with token spans sits behind a transparent-text <textarea> (caret stays
 * visible via caret-color). Both layers carry the shared `yaml-code-text`
 * class so font/size/line-height/padding/tab-size/wrapping match exactly;
 * textarea scroll is mirrored onto the highlight layer and the gutter.
 *
 * Highlighting is progressive enhancement: until the lazy highlighter
 * resolves (or if it fails, or the text exceeds the line budget) the
 * textarea shows plain opaque text and editing/saving are unaffected.
 * Tab inserts two spaces.
 */
export function YamlEditor(props: YamlEditorProps) {
  const { t } = useI18n();
  const [tokens, setTokens] = createSignal<HighlightToken[][] | null>(null);
  let textareaEl: HTMLTextAreaElement | undefined;
  let highlightEl: HTMLPreElement | undefined;
  let gutterEl: HTMLPreElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request = 0;
  let disposed = false;

  const lineCount = createMemo(() => Math.max(1, props.value.split("\n").length));
  const gutterText = createMemo(() =>
    Array.from({ length: lineCount() }, (_, i) => String(i + 1)).join("\n"),
  );
  /** Overlay mode only when tokens exist for a still-highlightable text. */
  const overlayActive = createMemo(() => tokens() !== null && isHighlightable(props.value));

  createEffect(() => {
    const value = props.value;
    const lang = props.lang ?? "yaml";
    if (timer !== undefined) clearTimeout(timer);
    if (!isHighlightable(value)) {
      request += 1;
      setTokens(null);
      return;
    }
    timer = setTimeout(() => {
      const id = ++request;
      void tokenize(value, lang).then((result) => {
        if (!disposed && id === request) setTokens(result);
      });
    }, TOKENIZE_DEBOUNCE_MS);
  });
  onCleanup(() => {
    disposed = true;
    request += 1;
    if (timer !== undefined) clearTimeout(timer);
  });

  const syncScroll = () => {
    if (textareaEl === undefined) return;
    if (highlightEl !== undefined) {
      highlightEl.scrollTop = textareaEl.scrollTop;
      highlightEl.scrollLeft = textareaEl.scrollLeft;
    }
    if (gutterEl !== undefined) gutterEl.scrollTop = textareaEl.scrollTop;
  };

  return (
    <div class={`yaml-editor${props.compact === true ? " yaml-editor-compact" : ""}`}>
      <pre ref={gutterEl} class="yaml-gutter" aria-hidden="true">
        {gutterText()}
      </pre>
      <div class="yaml-overlay-wrap">
        <pre ref={highlightEl} class="yaml-highlight yaml-code-text" aria-hidden="true">
          <Show when={overlayActive()}>
            <TokenLines tokens={tokens() ?? []} trailingSentinel />
          </Show>
        </pre>
        <textarea
          ref={(el) => {
            textareaEl = el;
            props.textareaRef?.(el);
          }}
          id={props.id}
          class={`textarea yaml-textarea yaml-code-text${overlayActive() ? " yaml-textarea-overlay" : ""}`}
          rows={props.rows ?? 18}
          placeholder={props.placeholder}
          spellcheck={false}
          value={props.value}
          aria-label={props.ariaLabel ?? t("yaml.configAria")}
          onInput={(event) => {
            props.onInput(event.currentTarget.value);
            syncScroll();
          }}
          onScroll={syncScroll}
          onKeyDown={(event) => {
            if (event.key === "Tab") {
              event.preventDefault();
              const ta = event.currentTarget;
              const start = ta.selectionStart;
              const end = ta.selectionEnd;
              ta.setRangeText("  ", start, end, "end");
              props.onInput(ta.value);
            }
          }}
        />
      </div>
    </div>
  );
}
