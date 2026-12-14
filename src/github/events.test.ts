import { describe, expect, it } from "vitest";
import {
  IssueCommentPayloadSchema,
  IssuesPayloadSchema,
  NormalizedGitHubEventSchema,
  PullRequestPayloadSchema,
  PullRequestReviewCommentPayloadSchema,
  PullRequestReviewPayloadSchema,
  normalizeGitHubEvent,
  readGitHubTriggerUrl,
} from "./events";

const fixedNow = () => Date.parse("2026-12-15T00:00:00.000Z");

function webhookPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: "created",
    repository: { id: 9001, full_name: "acme/widgets" },
    installation: { id: 42 },
    sender: { login: "maintainer", type: "User", id: 7 },
    ...overrides,
  };
}

describe("normalizeGitHubEvent", () => {
  it("produces a normalized event with type, action, repo, ids, sender and payload", () => {
    const body = webhookPayload({
      issue: { number: 12 },
      comment: { id: 123, body: "@forge fix it" },
    });
    const event = normalizeGitHubEvent("issue_comment", "delivery-123", body, fixedNow);

    expect(event).toMatchObject({
      id: "delivery-123",
      type: "issue_comment",
      repo: "acme/widgets",
      repositoryId: 9001,
      installationId: 42,
      action: "created",
      sender: { login: "maintainer", type: "User", id: 7 },
      createdAt: "2026-12-15T00:00:00.000Z",
    });
    expect(event?.payload).toBe(body);
    expect(NormalizedGitHubEventSchema.parse(event)).toEqual(event);
  });

  it("returns undefined for events without a repository (upstream normalizeWebhookEvent)", () => {
    expect(
      normalizeGitHubEvent("ping", "ping-123", { action: "completed" }, fixedNow),
    ).toBeUndefined();
  });

  it("returns undefined when repository id or installation id is missing", () => {
    expect(
      normalizeGitHubEvent(
        "issue_comment",
        "d1",
        { repository: { full_name: "acme/widgets" }, installation: { id: 42 } },
        fixedNow,
      ),
    ).toBeUndefined();
    expect(
      normalizeGitHubEvent(
        "issue_comment",
        "d2",
        { repository: { id: 9001, full_name: "acme/widgets" } },
        fixedNow,
      ),
    ).toBeUndefined();
  });

  it("returns undefined for a non-object payload", () => {
    expect(normalizeGitHubEvent("issue_comment", "d3", [1, 2, 3], fixedNow)).toBeUndefined();
    expect(normalizeGitHubEvent("issue_comment", "d4", "nope", fixedNow)).toBeUndefined();
    expect(normalizeGitHubEvent("issue_comment", "d5", null, fixedNow)).toBeUndefined();
  });
});

describe("payload schemas", () => {
  it("parses an issues payload", () => {
    const parsed = IssuesPayloadSchema.parse({
      action: "opened",
      sender: { login: "reporter" },
      issue: {
        number: 3,
        title: "Bug",
        body: "body",
        labels: [{ name: "bug" }],
        user: { login: "reporter" },
        author_association: "NONE",
      },
    });
    expect(parsed.issue?.number).toBe(3);
    expect(parsed.issue?.labels?.[0]?.name).toBe("bug");
  });

  it("parses an issue_comment payload and keeps the PR marker on the issue", () => {
    const parsed = IssueCommentPayloadSchema.parse({
      action: "created",
      sender: { login: "maintainer" },
      issue: { number: 4, pull_request: { url: "https://api.github.com/x" } },
      comment: { id: 55, body: "hi", user: { login: "maintainer" } },
    });
    expect(parsed.comment?.id).toBe(55);
    expect(parsed.issue?.pull_request).toBeDefined();
  });

  it("parses pull_request, review and review-comment payloads", () => {
    const pullRequest = PullRequestPayloadSchema.parse({
      action: "opened",
      sender: { login: "dev" },
      pull_request: { number: 9, draft: true, head: { sha: "abc", ref: "topic" } },
    });
    expect(pullRequest.pull_request?.head?.sha).toBe("abc");
    expect(pullRequest.pull_request?.draft).toBe(true);

    const review = PullRequestReviewPayloadSchema.parse({
      action: "submitted",
      review: { body: "looks good", user: { login: "rev" }, author_association: "MEMBER" },
      pull_request: { number: 9 },
    });
    expect(review.review?.body).toBe("looks good");

    const reviewComment = PullRequestReviewCommentPayloadSchema.parse({
      action: "created",
      comment: { id: 77, body: "nit", user: { login: "rev" } },
      pull_request: { number: 9 },
    });
    expect(reviewComment.comment?.id).toBe(77);
  });

  it("tolerates malformed optional fields instead of throwing (upstream .catch(undefined))", () => {
    expect(() => IssuesPayloadSchema.parse({ action: 42, issue: "x" })).not.toThrow();
    expect(IssuesPayloadSchema.parse({ action: 42 }).action).toBeUndefined();
  });
});

describe("readGitHubTriggerUrl", () => {
  it("uses push compare URLs for trigger links", () => {
    expect(
      readGitHubTriggerUrl({
        compare: "https://github.com/boudra/faro/compare/old...new",
        repository: { html_url: "https://github.com/boudra/faro" },
      }),
    ).toBe("https://github.com/boudra/faro/compare/old...new");
  });

  it("falls back to the repository URL for push payloads without compare URLs", () => {
    expect(
      readGitHubTriggerUrl({
        repository: { html_url: "https://github.com/boudra/faro" },
      }),
    ).toBe("https://github.com/boudra/faro");
  });
});
