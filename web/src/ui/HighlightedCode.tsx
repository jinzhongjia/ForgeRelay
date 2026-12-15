import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import type { HighlightLang, HighlightToken } from "../highlight/highlighter";
import { isHighlightable, tokenize } from "../highlight/highlighter";
import { tokenClassName } from "../highlight/tokenClasses";

/**
 * Render Shiki token lines as text-only spans (token text is a Solid text
 * node, so YAML containing markup can never create elements). Lines are
 * joined with explicit "\n" text nodes; `white-space: pre` on the container
 * preserves them. `trailingSentinel` appends one space so a trailing
 * newline still occupies a line box in the editor overlay.
 */
export function TokenLines(props: {
  tokens: readonly (readonly HighlightToken[])[];
  trailingSentinel?: boolean;
}) {
  return (
    <>
      <For each={props.tokens}>
        {(line, index) => (
          <>
            <For each={line}>
              {(token) => <span class={tokenClassName(token)}>{token.content}</span>}
            </For>
            {index() < props.tokens.length - 1 ? "\n" : ""}
          </>
        )}
      </For>
      {props.trailingSentinel === true ? " " : ""}
    </>
  );
}

export interface HighlightedCodeProps {
  code: string;
  /** Defaults to "yaml". */
  lang?: HighlightLang;
}

/**
 * Read-only YAML/JSON with syntax highlighting as progressive enhancement:
 * plain text until the lazy highlighter resolves (or forever if it fails /
 * the input exceeds the line budget). Render inside a <code>/<pre>.
 */
export function HighlightedCode(props: HighlightedCodeProps) {
  const [tokens, setTokens] = createSignal<HighlightToken[][] | null>(null);
  let request = 0;
  let disposed = false;

  createEffect(() => {
    const code = props.code;
    const lang = props.lang ?? "yaml";
    if (!isHighlightable(code)) {
      request += 1;
      setTokens(null);
      return;
    }
    const id = ++request;
    void tokenize(code, lang).then((result) => {
      if (!disposed && id === request) setTokens(result);
    });
  });
  onCleanup(() => {
    disposed = true;
    request += 1;
  });

  return (
    <Show when={tokens()} fallback={<>{props.code}</>}>
      {(ready) => <TokenLines tokens={ready()} />}
    </Show>
  );
}
