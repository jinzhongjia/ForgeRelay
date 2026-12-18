import type { HubContext } from "./context";
import { compileConfig, type CompiledConfig, type ConfigIssue } from "../config/compile";
import { getPartialContentMap } from "../config/partials-store";
import { daemonSlugWarnings, getActiveConfig, getProjectByRepo } from "../config/store";
import { isRecord, normalizeGitHubEvent } from "../github/events";
import type { NormalizedGitHubEvent } from "../github/events";
import {
  classifyGitHubEvent,
  isDraftBlockedEvent,
  type GitHubClassifiedEvent,
} from "../github/classification";
import { matchTriggers, triggerEventNamesFor } from "../github/match";
import {
  matchesInputFilters,
  parseInvocation,
  readGitHubInvocationParserMessage,
  readGitHubMention,
  type InvocationParseResult,
} from "../github/invocation";
import { routeRun, type RoutingDecision } from "./routing";
import {
  resolveWorkflowRunPullRequest,
  workflowRunStaticDropReason,
  workflowRunTriggerCouldMatch,
} from "../github/workflow-run";

// Panel simulator (design §8 "simulator", plan §7): a pure dry run of
// classify → match → parse → route against a draft YAML or the active
// config. No writes, no comments/reactions; the AI is consulted only when
// callAi is true (routing then performs read-only GitHub file listing for
// PRs, exactly as in live processing).

export interface SimulateInput {
  eventName: string;
  payload: unknown;
  yaml?: string;
  callAi: boolean;
}

export type SimulateReasonCode =
  | "event_type_mismatch"
  | "dropped_before_matching"
  | "filters_do_not_match"
  | "invocation_rejected"
  | "input_filters_do_not_match"
  | "matched";

export interface SimulatePerTrigger {
  name: string;
  matched: boolean;
  /** Stable machine code for panel localization; `reason` remains the English fallback. */
  reasonCode: SimulateReasonCode;
  reasonParams?: Record<string, string | number | boolean | null>;
  reason: string;
  invocation: InvocationParseResult | null;
  routing: RoutingDecision | null;
}

export interface SimulateResult {
  classification: GitHubClassifiedEvent;
  perTrigger: SimulatePerTrigger[];
  /** Receipt-processing drop reason when the event can never reach matching. */
  dropReason?: string;
  /** Compile warnings plus daemon-slug warnings for the simulated config. */
  warnings?: ConfigIssue[];
  /** Present only when a draft yaml was given and failed to compile. */
  errors?: ConfigIssue[];
}

function knownActiveDaemonSlugs(ctx: HubContext): string[] {
  return ctx.sql
    .all<{ slug: string }>("SELECT slug FROM daemons WHERE status = 'active'")
    .map((row) => row.slug);
}

const SEMANTIC_TO_RAW: Readonly<Record<string, string>> = {
  "github.issue_created": "issues",
  "github.issue_label_added": "issues",
  "github.pull_request_created": "pull_request",
  "github.pull_request_ready_for_review": "pull_request",
  "github.pull_request_synchronized": "pull_request",
  "github.pull_request_label_added": "pull_request",
  "github.issue_comment_created": "issue_comment",
  "github.pull_request_comment_created": "issue_comment",
  "github.pull_request_ci_failed": "workflow_run",
};

function rawEventName(eventName: string): string {
  const mapped = SEMANTIC_TO_RAW[eventName];
  if (mapped !== undefined) return mapped;
  if (
    eventName.startsWith("github.") &&
    !eventName.includes("_created") &&
    !eventName.includes("_added")
  ) {
    // Legacy source names such as "github.issue_comment".
    return eventName.slice("github.".length);
  }
  return eventName;
}

function emptyClassification(): GitHubClassifiedEvent {
  return {
    semanticEvent: undefined,
    pullRequest: null,
    workflowRun: null,
    actor: "",
    actorAssociation: undefined,
    isBot: false,
    text: "",
    labels: [],
    changedLabel: undefined,
    commentId: null,
    commentKind: null,
    item: null,
  };
}

function resultWithOptionalFields(
  classification: GitHubClassifiedEvent,
  perTrigger: SimulatePerTrigger[],
  dropReason: string | undefined,
  warnings: ConfigIssue[] | undefined,
  errors?: ConfigIssue[],
): SimulateResult {
  const result: SimulateResult = { classification, perTrigger };
  if (dropReason !== undefined) result.dropReason = dropReason;
  if (warnings !== undefined && warnings.length > 0) result.warnings = warnings;
  if (errors !== undefined) result.errors = errors;
  return result;
}

function repoFromPayload(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const repo = payload["repository"];
  if (!isRecord(repo)) return undefined;
  const fullName = repo["full_name"];
  return typeof fullName === "string" && fullName.length > 0 ? fullName : undefined;
}

function invocationDefinitions(trigger: CompiledConfig["triggers"][number]): Record<
  string,
  {
    type: "string" | "number" | "boolean";
    required?: boolean;
    default?: string | number | boolean;
    choices?: readonly (string | number | boolean)[];
  }
> {
  const definitions: Record<
    string,
    {
      type: "string" | "number" | "boolean";
      required?: boolean;
      default?: string | number | boolean;
      choices?: readonly (string | number | boolean)[];
    }
  > = {};
  for (const [name, input] of Object.entries(trigger.inputs)) {
    definitions[name] = {
      type: input.type,
      required: input.required,
      ...(input.default !== undefined ? { default: input.default } : {}),
      ...(input.choices !== undefined ? { choices: [...input.choices] } : {}),
    };
  }
  if (trigger.routing?.input !== undefined) {
    definitions[trigger.routing.input] = {
      type: "string",
      choices: [...trigger.routing.candidates],
    };
  }
  return definitions;
}

export async function simulate(ctx: HubContext, input: SimulateInput): Promise<SimulateResult> {
  let payload: unknown = input.payload;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload) as unknown;
    } catch {
      // Not JSON: keep the raw string payload.
    }
  }

  let event: NormalizedGitHubEvent | undefined = normalizeGitHubEvent(
    rawEventName(input.eventName),
    "simulate",
    payload,
    ctx.now,
  );
  let classification = event !== undefined ? classifyGitHubEvent(event) : emptyClassification();
  const staticWorkflowDropReason =
    event?.type === "workflow_run" ? workflowRunStaticDropReason(event.payload) : null;

  let config: CompiledConfig | undefined;
  let errors: ConfigIssue[] | undefined;
  let warnings: ConfigIssue[] | undefined;
  if (input.yaml !== undefined) {
    const compiled = compileConfig(input.yaml, {
      partials: getPartialContentMap(ctx.sql),
      now: ctx.now(),
    });
    if (!compiled.ok) {
      errors = compiled.errors;
      warnings = compiled.warnings;
    } else {
      config = compiled.config;
      warnings = compiled.warnings;
    }
  } else if (event !== undefined) {
    const project = getProjectByRepo(ctx.sql, event.repo);
    const active = project === undefined ? undefined : getActiveConfig(ctx.sql, project.id);
    config = active?.config;
  } else {
    const repo = repoFromPayload(payload);
    if (repo !== undefined) {
      const project = getProjectByRepo(ctx.sql, repo);
      const active = project === undefined ? undefined : getActiveConfig(ctx.sql, project.id);
      config = active?.config;
    }
  }

  if (errors !== undefined) {
    return resultWithOptionalFields(
      classification,
      [],
      staticWorkflowDropReason ?? undefined,
      warnings,
      errors,
    );
  }
  if (config === undefined || event === undefined) {
    return resultWithOptionalFields(
      classification,
      [],
      staticWorkflowDropReason ?? undefined,
      warnings,
    );
  }

  let workflowDropReason: string | undefined = staticWorkflowDropReason ?? undefined;
  if (event.type === "workflow_run" && workflowDropReason === undefined) {
    // Simulation is side-effect-free, but read-only GitHub lookups are
    // necessary here: CI authorization/matching is defined on the resolved
    // PR author, never on the workflow_run sender.
    const workflowPayload = event.payload;
    const couldMatch = config.triggers.some((trigger) =>
      workflowRunTriggerCouldMatch(trigger, workflowPayload),
    );
    if (couldMatch) {
      const resolution = await resolveWorkflowRunPullRequest(ctx.github, event);
      if (resolution.status === "drop") {
        workflowDropReason = resolution.reason;
      } else {
        event = resolution.event;
        classification = classifyGitHubEvent(event);
      }
    }
  }

  // Fix 6: warn when an environment's daemon slug is not an enrolled
  // active daemon (the simulator must not silently route nowhere).
  const slugWarnings = daemonSlugWarnings(config, knownActiveDaemonSlugs(ctx));
  const allWarnings = [...(warnings ?? []), ...slugWarnings];

  const beforeMatchDropReason: string | undefined =
    workflowDropReason ?? (isDraftBlockedEvent(classification) ? "draft_pull_request" : undefined);
  const matchedNames =
    beforeMatchDropReason === undefined
      ? new Set(matchTriggers(config, event).map((match) => match.trigger.name))
      : new Set<string>();
  const eventNames = triggerEventNamesFor(event.type, classification.semanticEvent);

  const perTrigger: SimulatePerTrigger[] = [];
  for (const trigger of config.triggers) {
    if (!matchedNames.has(trigger.name)) {
      const reason = !eventNames.has(trigger.on)
        ? `event type mismatch: trigger is on ${trigger.on}`
        : beforeMatchDropReason !== undefined
          ? `dropped before matching: ${beforeMatchDropReason}`
          : "filters do not match";
      const reasonCode: SimulateReasonCode = !eventNames.has(trigger.on)
        ? "event_type_mismatch"
        : beforeMatchDropReason !== undefined
          ? "dropped_before_matching"
          : "filters_do_not_match";
      perTrigger.push({
        name: trigger.name,
        matched: false,
        reason,
        reasonCode,
        ...(!eventNames.has(trigger.on)
          ? { reasonParams: { triggerOn: trigger.on } }
          : beforeMatchDropReason !== undefined
            ? { reasonParams: { reason: beforeMatchDropReason } }
            : {}),
        invocation: null,
        routing: null,
      });
      continue;
    }

    const parserMessage = readGitHubInvocationParserMessage(event, trigger.filters);
    const mention = readGitHubMention(event, trigger.filters);
    const invocation = parseInvocation(
      classification.text,
      invocationDefinitions(trigger),
      mention,
      parserMessage,
    );

    if (invocation.status === "rejected") {
      perTrigger.push({
        name: trigger.name,
        matched: true,
        reason: `invocation rejected: ${invocation.reason}`,
        reasonCode: "invocation_rejected",
        invocation,
        routing: null,
      });
      continue;
    }

    if (
      trigger.filters?.inputs !== undefined &&
      !matchesInputFilters(invocation.inputs, trigger.filters.inputs)
    ) {
      perTrigger.push({
        name: trigger.name,
        matched: false,
        reason: "input filters do not match",
        reasonCode: "input_filters_do_not_match",
        invocation,
        routing: null,
      });
      continue;
    }

    const routing = await routeRun(ctx, {
      config,
      trigger,
      inputs: invocation.inputs,
      event,
      classified: classification,
      allowAi: input.callAi,
    });
    perTrigger.push({
      name: trigger.name,
      matched: true,
      reason: "matched",
      reasonCode: "matched",
      invocation,
      routing,
    });
  }

  return resultWithOptionalFields(classification, perTrigger, beforeMatchDropReason, allWarnings);
}
