import {
  IssueCommentPayloadSchema,
  IssuesPayloadSchema,
  PullRequestPayloadSchema,
  PullRequestReviewCommentPayloadSchema,
  PullRequestReviewPayloadSchema,
} from "./events";
import type { GitHubSender, NormalizedGitHubEvent } from "./events";
import { actorAssociation, type GitHubAuthorAssociation } from "./author-association";

/**
 * Ported from upstream `.reference/hub/src/triggers/github/classification.ts`.
 *
 * Additions required by the ForgeRelay design (§4.3):
 * - `commentId` — id of the comment a comment/review-comment event carries (`null` otherwise).
 * - `commentKind` — which reaction endpoint that comment id belongs to
 *   (`"comment"` for issue/PR conversation comments, `"review_comment"` for
 *   PR review comments; `null` when the event carries no comment). A
 *   submitted review with a body and a created review comment both classify
 *   as `github.pull_request_comment_created` (R5), but only the latter has a
 *   comment id to react to.
 * - `isBot` — the sender is a bot: `sender.type === "Bot"` or the login ends with `[bot]`.
 *   Agent-authored events arrive from the GitHub App bot, so review triggers must opt in
 *   explicitly and fix triggers must not admit bots by accident.
 */

export const GITHUB_SEMANTIC_TRIGGER_EVENT_NAMES = [
  "github.issue_created",
  "github.pull_request_created",
  "github.pull_request_ready_for_review",
  "github.pull_request_synchronized",
  "github.issue_comment_created",
  "github.pull_request_comment_created",
  "github.issue_label_added",
  "github.pull_request_label_added",
] as const;

export type GitHubSemanticEvent = (typeof GITHUB_SEMANTIC_TRIGGER_EVENT_NAMES)[number];

/** Reaction-endpoint kind of the comment an event carries (see header). */
export type GitHubCommentKind = "comment" | "review_comment";

export const GITHUB_TRIGGER_SOURCE_NAMES = [
  "github.issue_comment",
  "github.issues",
  "github.pull_request",
  "github.pull_request_review",
  "github.pull_request_review_comment",
  "github.push",
] as const;

export interface GitHubClassifiedEvent {
  readonly semanticEvent: GitHubSemanticEvent | undefined;
  readonly pullRequest: { readonly draft: boolean | null; readonly headSha: string | null } | null;
  readonly actor: string;
  /** The actor's standing in the repository, when GitHub reports it for this event. */
  readonly actorAssociation: GitHubAuthorAssociation | undefined;
  /** True when the sender is a bot (`sender.type === "Bot"` or login ends with `[bot]`). */
  readonly isBot: boolean;
  readonly text: string;
  readonly labels: readonly string[];
  readonly changedLabel: string | undefined;
  /** Comment id for issue_comment / pull_request_review_comment events, else null. */
  readonly commentId: number | null;
  /** Reaction kind for `commentId`; null when the event carries no comment. */
  readonly commentKind: GitHubCommentKind | null;
  readonly item: GitHubClassifiedItem | null;
}

export interface GitHubClassifiedItem {
  readonly type: "issue" | "pull_request";
  readonly number: number | null;
  readonly title: string | null;
  readonly body: string | null;
  readonly url: string | null;
  readonly author: { readonly login: string } | null;
}

/** The sole owner of GitHub webhook action and item interpretation. */
export function classifyGitHubEvent(event: NormalizedGitHubEvent): GitHubClassifiedEvent {
  if (event.type === "issues") return classifyIssue(event);
  if (event.type === "pull_request") return classifyPullRequest(event);
  if (event.type === "issue_comment") return classifyIssueComment(event);
  if (event.type === "pull_request_review") return classifyReview(event);
  if (event.type === "pull_request_review_comment") return classifyReviewComment(event);
  return emptyClassification();
}

function classifyIssue(event: NormalizedGitHubEvent): GitHubClassifiedEvent {
  const payload = IssuesPayloadSchema.parse(event.payload);
  const item = payload.issue === undefined ? null : itemFor("issue", payload.issue);
  const actor = payload.sender?.login ?? event.sender?.login ?? "";
  return {
    semanticEvent: issueSemanticEvent(payload.action),
    pullRequest: null,
    actor,
    actorAssociation: actorAssociation(actor, payload.issue),
    isBot: senderIsBot([payload.sender, event.sender], actor),
    text: textFor(item),
    labels: labelsFor(payload.issue?.labels),
    changedLabel: payload.action === "labeled" ? payload.label?.name : undefined,
    commentId: null,
    commentKind: null,
    item,
  };
}

function classifyPullRequest(event: NormalizedGitHubEvent): GitHubClassifiedEvent {
  const payload = PullRequestPayloadSchema.parse(event.payload);
  const item =
    payload.pull_request === undefined ? null : itemFor("pull_request", payload.pull_request);
  const actor = payload.sender?.login ?? event.sender?.login ?? "";
  return {
    semanticEvent: pullRequestSemanticEvent(payload.action),
    pullRequest:
      payload.pull_request === undefined
        ? null
        : {
            draft: payload.pull_request.draft ?? null,
            headSha: payload.pull_request.head?.sha ?? null,
          },
    actor,
    actorAssociation: actorAssociation(actor, payload.pull_request),
    isBot: senderIsBot([payload.sender, event.sender], actor),
    text: textFor(item),
    labels: labelsFor(payload.pull_request?.labels),
    changedLabel: payload.action === "labeled" ? payload.label?.name : undefined,
    commentId: null,
    commentKind: null,
    item,
  };
}

function classifyIssueComment(event: NormalizedGitHubEvent): GitHubClassifiedEvent {
  const payload = IssueCommentPayloadSchema.parse(event.payload);
  const isPullRequest = payload.issue?.pull_request !== undefined;
  const actor = payload.sender?.login ?? event.sender?.login ?? payload.comment?.user?.login ?? "";
  return {
    semanticEvent: commentSemanticEvent(payload.action, isPullRequest),
    pullRequest: null,
    actor,
    actorAssociation: actorAssociation(actor, payload.comment),
    isBot: senderIsBot([payload.sender, event.sender, payload.comment?.user], actor),
    text: payload.comment?.body ?? "",
    labels: labelsFor(payload.issue?.labels),
    changedLabel: undefined,
    commentId: payload.comment?.id ?? null,
    commentKind: "comment",
    item:
      payload.issue === undefined
        ? null
        : itemFor(isPullRequest ? "pull_request" : "issue", payload.issue),
  };
}

function classifyReview(event: NormalizedGitHubEvent): GitHubClassifiedEvent {
  const payload = PullRequestReviewPayloadSchema.parse(event.payload);
  const actor = payload.sender?.login ?? event.sender?.login ?? payload.review?.user?.login ?? "";
  const body = payload.review?.body ?? "";
  return {
    ...emptyClassification(),
    // R5: a submitted review carrying a body is a PR comment for matching
    // purposes (its text is the review body). A body-less submit (plain
    // approve/request-changes) has no invocation text and stays unmatched.
    // commentKind stays null: a review is not a comment, so 👀 falls back
    // to the PR itself instead of a comment reaction endpoint.
    semanticEvent:
      payload.action === "submitted" && body.length > 0
        ? "github.pull_request_comment_created"
        : undefined,
    actor,
    actorAssociation: actorAssociation(actor, payload.review),
    isBot: senderIsBot([payload.sender, event.sender, payload.review?.user], actor),
    text: body,
    labels: labelsFor(payload.pull_request?.labels),
    item: payload.pull_request === undefined ? null : itemFor("pull_request", payload.pull_request),
  };
}

function classifyReviewComment(event: NormalizedGitHubEvent): GitHubClassifiedEvent {
  const payload = PullRequestReviewCommentPayloadSchema.parse(event.payload);
  const actor = payload.sender?.login ?? event.sender?.login ?? payload.comment?.user?.login ?? "";
  return {
    ...emptyClassification(),
    // R5: a created review comment is a PR comment (only `created` counts,
    // design §4.3). commentKind marks it a review comment so 👀 uses the
    // /pulls/comments/{id}/reactions endpoint, not /issues/comments (R10).
    semanticEvent:
      payload.action === "created" ? "github.pull_request_comment_created" : undefined,
    actor,
    actorAssociation: actorAssociation(actor, payload.comment),
    isBot: senderIsBot([payload.sender, event.sender, payload.comment?.user], actor),
    text: payload.comment?.body ?? "",
    labels: labelsFor(payload.pull_request?.labels),
    commentId: payload.comment?.id ?? null,
    commentKind: "review_comment",
    item: payload.pull_request === undefined ? null : itemFor("pull_request", payload.pull_request),
  };
}

function emptyClassification(): GitHubClassifiedEvent {
  return {
    semanticEvent: undefined,
    pullRequest: null,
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

/**
 * A sender is a bot when GitHub types it as one, or when the login carries the `[bot]`
 * suffix GitHub Apps get (e.g. `forge-relay[bot]`). The login check also covers events
 * where only the fallback user object is available.
 */
export function isBotSender(
  sender: Pick<GitHubSender, "login" | "type"> | undefined,
  actor: string,
): boolean {
  return sender?.type === "Bot" || actor.endsWith("[bot]");
}

function senderIsBot(
  candidates: readonly (Pick<GitHubSender, "login" | "type"> | undefined)[],
  actor: string,
): boolean {
  return candidates.some((candidate) => isBotSender(candidate, actor));
}

function issueSemanticEvent(action: string | undefined): GitHubSemanticEvent | undefined {
  if (action === "opened") return "github.issue_created";
  if (action === "labeled") return "github.issue_label_added";
  return undefined;
}

function pullRequestSemanticEvent(action: string | undefined): GitHubSemanticEvent | undefined {
  if (action === "opened") return "github.pull_request_created";
  if (action === "ready_for_review") return "github.pull_request_ready_for_review";
  if (action === "synchronize") return "github.pull_request_synchronized";
  if (action === "labeled") return "github.pull_request_label_added";
  return undefined;
}

function commentSemanticEvent(
  action: string | undefined,
  isPullRequest: boolean,
): GitHubSemanticEvent | undefined {
  if (action !== "created") return undefined;
  return isPullRequest ? "github.pull_request_comment_created" : "github.issue_comment_created";
}

function itemFor(
  type: GitHubClassifiedItem["type"],
  item: {
    number?: number | undefined;
    title?: string | undefined;
    body?: string | undefined;
    html_url?: string | undefined;
    user?: { login?: string | undefined } | undefined;
  },
): GitHubClassifiedItem {
  return {
    type,
    number: item.number ?? null,
    title: item.title ?? null,
    body: item.body ?? null,
    url: item.html_url ?? null,
    author: item.user?.login === undefined ? null : { login: item.user.login },
  };
}

function textFor(item: GitHubClassifiedItem | null): string {
  return [item?.title ?? "", item?.body ?? ""].filter((value) => value.length > 0).join("\n");
}

function labelsFor(
  labels: readonly { name?: string | undefined }[] | undefined,
): readonly string[] {
  return labels?.flatMap((label) => (label.name === undefined ? [] : [label.name])) ?? [];
}
