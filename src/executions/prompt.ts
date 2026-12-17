// Prompt composition (issue #35): the one pure module that builds the exact
// text delivered to a Paseo agent. Both the sender (`sendAgentPrompt`) and
// the panel preview use it, so Hub-added text can never drift between them.
// No HubContext, no side effects, no imports — safe to bundle into `web/`.

export interface ComposedAgentPrompt {
  /** Hub-added session header (empty when the execution has no agent session). */
  prefix: string;
  /** The rendered step prompt (`launch_intent.prompt`), unmodified. */
  step: string;
  /** Hub-added fixed instructions (including the separator before them). */
  suffix: string;
}

export interface ComposeAgentPromptInput {
  executionId: string;
  hasSession: boolean;
  stepPrompt: string;
  repo: string;
  itemNumber: number | null | undefined;
  github: boolean;
  /** Frozen `launch_intent.rerunFailedCi === true` (default false). */
  rerunFailedCi?: boolean;
  /** Frozen step output schema; only steps declaring one get the extra sentence. */
  outputSchema?: unknown;
}

/** Fixed one-sentence instruction appended only when `rerunFailedCi` is frozen true. */
export const RERUN_FAILED_CI_INSTRUCTION =
  "The `rerun_failed_ci` Hub tool can request one re-run of this failed PR CI run's failed jobs — use it only when the failure was not caused by the PR (for example no runner was available), at most once, do not wait for the new run to finish, and say in your summary whether the re-run was started.";

/**
 * Fixed instruction block appended to every delivered agent prompt (Fix 5):
 * without it agents do not know about the Hub MCP tools and completions end
 * with the generic "agent finished without calling finish_execution".
 * Kept in this one exported function so the wording is easy to edit.
 */
export function hubToolInstructions(
  repo: string,
  itemNumber: number | null | undefined,
  options?: { github?: boolean; rerunFailedCi?: boolean; outputSchema?: unknown },
): string {
  const task =
    repo !== ""
      ? itemNumber !== null && itemNumber !== undefined
        ? `${repo}#${itemNumber}`
        : repo
      : "this task";
  const lines = [
    "---",
    `You are running as a ForgeRelay Hub task for ${task}. When you are done, call the \`finish_execution\` tool on the \`hub\` MCP server with status "succeeded" or "failed" and a summary of the final answer for the issue/PR (include the PR URL if you opened one). The summary is posted verbatim as a comment and ForgeRelay appends the status footer automatically, so do not add your own signature, status footer, or the \`<!-- forge:reply -->\` marker. Use the \`reply\` tool for intermediate progress or when you want to post additional comments. Always respond in the same language as the user's request unless they explicitly ask for another language. If you create commits or pull requests, their text must contain no AI or tool attribution: no "Generated with ..." line, no Co-Authored-By or similar trailer naming an AI, model, agent or coding tool, and no session links. This overrides any default commit or pull request instructions you have.`,
  ];
  if (options?.github === true) {
    lines.push(
      "GitHub credentials: `git push`/`git fetch` on github.com are already authenticated as the ForgeRelay GitHub App. Use `git forge-gh ...` instead of `gh ...`: the initial GH_TOKEN expires after an hour, while `forge-gh` fetches a fresh token from the Hub. Do not change git credentials or fall back to personal credentials; if GitHub authentication fails, report it.",
    );
  }
  if (options?.rerunFailedCi === true) {
    lines.push(RERUN_FAILED_CI_INSTRUCTION);
  }
  if (options?.outputSchema !== undefined) {
    lines.push(
      `Structured output: this step declares an output schema, so calling \`finish_execution\` with status "succeeded" requires an \`output\` argument matching this JSON Schema: ${JSON.stringify(
        options.outputSchema,
      )}`,
    );
  }
  return lines.join("\n");
}

/**
 * Compose the exact agent prompt. The sent text is always
 * `prefix + step + suffix`; the suffix (and therefore the prefix) is added
 * unconditionally from Hub-controlled state — never from marker sentences
 * found in user/PR text (the old skip check was an injection bug).
 */
export function composeAgentPrompt(input: ComposeAgentPromptInput): ComposedAgentPrompt {
  const prefix = input.hasSession
    ? `Hub execution: ${input.executionId}\nUse this executionId for Hub tool calls for this request.\n\n`
    : "";
  const suffix = `\n\n${hubToolInstructions(input.repo, input.itemNumber, {
    github: input.github,
    rerunFailedCi: input.rerunFailedCi === true,
    ...(input.outputSchema !== undefined ? { outputSchema: input.outputSchema } : {}),
  })}`;
  return { prefix, step: input.stepPrompt, suffix };
}

/** The exact text sent to the daemon: `prefix + step + suffix`. */
export function composedAgentPromptText(parts: ComposedAgentPrompt): string {
  return parts.prefix + parts.step + parts.suffix;
}

/** Serialize a composed prompt for `executions.sent_prompt` (JSON TEXT). */
export function serializeSentPrompt(parts: ComposedAgentPrompt): string {
  return JSON.stringify({ prefix: parts.prefix, step: parts.step, suffix: parts.suffix });
}

/**
 * Parse a stored `executions.sent_prompt` value. Returns null when the text
 * is missing, not JSON, or not exactly `{prefix, step, suffix}` strings so
 * callers can decide to recompose only at send time (never for history).
 */
export function parseSentPrompt(text: string | null | undefined): ComposedAgentPrompt | null {
  if (typeof text !== "string" || text === "") return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const prefix = record["prefix"];
    const step = record["step"];
    const suffix = record["suffix"];
    if (typeof prefix !== "string" || typeof step !== "string" || typeof suffix !== "string") {
      return null;
    }
    return { prefix, step, suffix };
  } catch {
    return null;
  }
}
