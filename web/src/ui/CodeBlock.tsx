import { createSignal, Show } from "solid-js";
import { TextWrap } from "lucide-solid";
import { Button } from "./Button";
import { CopyButton } from "./CopyButton";

export interface CodeBlockProps {
  code: string;
  title?: string;
  wrap?: boolean;
}

/**
 * Monospace block rendered strictly as a text node (user-controlled strings
 * such as YAML, payloads and diffs can never become markup), with a copy
 * button and a line-wrap toggle.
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
      <pre class={`code-block ${wrapped() ? "code-wrap" : ""}`} tabindex={0} aria-label={props.title ?? "代码"}>
        <code>{props.code}</code>
      </pre>
    </div>
  );
}
