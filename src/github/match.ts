import type { NormalizedGitHubEvent } from "./events";
import { classifyGitHubEvent } from "./classification";
import type { GitHubClassifiedEvent } from "./classification";
import type { GitHubAuthorAssociation } from "./author-association";

export {
  readGitHubInvocationMessage,
  readGitHubInvocationParserMessage,
  readGitHubMention,
} from "./invocation";

/**
 * Ported from upstream `.reference/hub/src/triggers/github/match.ts`.
 *
 * `TriggerFilter` is a minimal local type (T2 owns the config schema that produces these
 * filters; this module must not import from `src/config`). Everything upstream's GitHub
 * matcher supported is kept: `pattern` (prefix), `contains`, `exclude_contains`, `label`
 * (changed label), `labels` (all present), `repo`, `connectionId`/`resourceId`
 * (upstream compiled-filter fields), `from_users`, `author_associations`.
 *
 * Addition required by the ForgeRelay design: `exclude_labels` — none of these labels may
 * be present (same case-insensitive comparison as `labels`/`label`).
 */
export interface TriggerFilter {
  repo?: string | undefined;
  pattern?: string | undefined;
  contains?: string | undefined;
  exclude_contains?: string | undefined;
  label?: string | undefined;
  labels?: readonly string[] | undefined;
  exclude_labels?: readonly string[] | undefined;
  from_users?: readonly string[] | undefined;
  author_associations?: readonly GitHubAuthorAssociation[] | undefined;
  /** GitHub Actions workflow display names allowed for workflow_run CI triggers. */
  workflows?: readonly string[] | undefined;
  /** Upstream compiled-filter compat: only matches this connection id, when set. */
  connectionId?: string | undefined;
  /** Upstream compiled-filter compat: only matches this repository id (as a string). */
  resourceId?: string | undefined;
}

/** Minimal local trigger shape the matcher needs, per the T1 brief (do not import config). */
export interface MatchedTriggerDefinition {
  name: string;
  on: string;
  filters?: TriggerFilter | undefined;
}

export interface MatchedTriggerEvent {
  event: NormalizedGitHubEvent;
  trigger: MatchedTriggerDefinition;
}

/**
 * Event names a trigger `on` may match. A PR becoming ready also matches
 * triggers on `github.pull_request_created` ("review new PRs" means "review
 * when it is ready"); `review_dedup` still keys on the head SHA per trigger.
 */
export function triggerEventNamesFor(
  eventType: string,
  semanticEvent: string | undefined,
): Set<string | undefined> {
  const names = new Set<string | undefined>([`github.${eventType}`, semanticEvent]);
  if (semanticEvent === "github.pull_request_ready_for_review") {
    names.add("github.pull_request_created");
  }
  return names;
}

export function matchTriggers(
  config: { triggers: readonly MatchedTriggerDefinition[] },
  event: NormalizedGitHubEvent,
  connectionId?: string | null,
): MatchedTriggerEvent[] {
  const classified = classifyGitHubEvent(event);
  const eventNames = triggerEventNamesFor(event.type, classified.semanticEvent);
  const matches: MatchedTriggerEvent[] = [];

  for (const trigger of config.triggers) {
    if (
      !eventNames.has(trigger.on) ||
      !matchesFilter(classified, trigger.filters, event, connectionId)
    ) {
      continue;
    }

    matches.push({ event, trigger });
  }

  return matches;
}

function matchesFilter(
  classified: GitHubClassifiedEvent,
  filter: TriggerFilter | undefined,
  event: NormalizedGitHubEvent,
  connectionId?: string | null,
): boolean {
  if (filter === undefined) {
    return false;
  }

  if (!admitsActor(classified, filter)) {
    return false;
  }

  if (filter.connectionId !== undefined && filter.connectionId !== connectionId) {
    return false;
  }

  const repo = filter["repo"];
  if (typeof repo === "string" && repo !== event.repo) {
    return false;
  }

  const resourceId = filter["resourceId"];
  if (typeof resourceId === "string" && resourceId !== String(event.repositoryId)) {
    return false;
  }

  if (!matchesText(classified.text, filter)) {
    return false;
  }

  const label = readStringFilter(filter, "label");
  if (label !== undefined && !sameLabel(label, classified.changedLabel)) {
    return false;
  }

  const labels = filter.labels;
  if (
    labels !== undefined &&
    !labels.every((labelName) => classified.labels.some((current) => sameLabel(labelName, current)))
  ) {
    return false;
  }

  const excludeLabels = filter.exclude_labels;
  if (
    excludeLabels?.some((labelName) =>
      classified.labels.some((current) => sameLabel(labelName, current)),
    )
  ) {
    return false;
  }

  const workflows = filter.workflows;
  if (
    workflows !== undefined &&
    (classified.workflowRun?.name === null ||
      classified.workflowRun?.name === undefined ||
      !workflows.includes(classified.workflowRun.name))
  ) {
    return false;
  }

  return true;
}

/**
 * Who may invoke the trigger. A trigger names people, repository associations, or both; each one
 * it declares narrows the audience, and a trigger that declares neither admits nobody
 * (default-deny, upstream and design §4.3 / I9).
 */
export function admitsActor(classified: GitHubClassifiedEvent, filter: TriggerFilter): boolean {
  const users = filter.from_users;
  const associations = filter.author_associations;
  if (users === undefined && associations === undefined) return false;
  if (users !== undefined && !users.includes("*") && !users.includes(classified.actor)) {
    return false;
  }
  return (
    associations === undefined ||
    (classified.actorAssociation !== undefined &&
      associations.includes(classified.actorAssociation))
  );
}

function matchesText(text: string, filter: TriggerFilter): boolean {
  const pattern = readStringFilter(filter, "pattern");
  if (pattern !== undefined && !text.startsWith(pattern)) return false;
  const contains = readStringFilter(filter, "contains");
  if (contains !== undefined && !text.includes(contains)) return false;
  const excluded = readStringFilter(filter, "exclude_contains");
  return excluded === undefined || !text.includes(excluded);
}

function readStringFilter(
  filter: TriggerFilter,
  key: "pattern" | "contains" | "exclude_contains" | "label",
): string | undefined {
  const value = filter[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function sameLabel(expected: string, actual: string | undefined): boolean {
  return (
    actual !== undefined &&
    expected.localeCompare(actual, undefined, { sensitivity: "accent" }) === 0
  );
}
