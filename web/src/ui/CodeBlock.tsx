import { createSignal, Show } from "solid-js";
import { TextWrap } from "lucide-solid";
import { Button } from "./Button";
import { CopyButton } from "./CopyButton";
import type { HighlightLang } from "../highlight/highlighter";
import { HighlightedCode } from "./HighlightedCode";

export interface CodeBlockProps {
  code: string;
  title?: string;
  wrap?: boolean;
  /** Renders syntax-highlighted tokens (progressive enhancement). */
  lang?: HighlightLang;
}

/**
 * Monospace block rendered strictly from text nodes (user-controlled strings
 * such as YAML, payloads and diffs can never become markup), with a copy
 * button and a line-wrap toggle. `lang` (yaml/json) highlights via token spans
 * (still text nodes only) with a plain-text fallback.
 */
export function CodeBlock(props: CodeBlockProps) {
  const [wrapped, setWrapped] = createSignal(props.wrap ?? false);
  return (
    <div class="code-block-wrap">
      <div class="code-block-head">
        <Show when={props.title !== undefined}>
          <span class="code-block-title">{props.title}</span>
        </Show>
        <span class="inline-flex">
          <Button
            variant="ghost"
            size="sm"
            ariaLabel="切换自动换行"
            onClick={() => setWrapped((value) => !value)}
          >
            <TextWrap size={14} />
            <span>换行：{wrapped() ? "开" : "关"}</span>
          </Button>
          <CopyButton text={props.code} />
        </span>
      </div>
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: names the focusable scroll region */}
      <pre
        class={`code-block ${wrapped() ? "code-wrap" : ""}`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable code must be keyboard-focusable
        tabindex={0}
        aria-label={props.title ?? "代码"}
      >
        <code>
          <Show when={props.lang} keyed fallback={props.code}>
            {(lang) => <HighlightedCode code={props.code} lang={lang} />}
          </Show>
        </code>
      </pre>
    </div>
  );
}
