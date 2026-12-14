import { describe, expect, it } from "vitest";
import { classifyGitHubEvent } from "./classification";
import type { NormalizedGitHubEvent } from "./events";

function eventFor(type: string, payload: Record<string, unknown>): NormalizedGitHubEvent {
  return {
    id: "delivery-1",
    type,
    repo: "owner/repo",
    repositoryId: 7,
    installationId: 42,
    payload,
  };
}

describe("classifyGitHubEvent (ported upstream)", () => {
  it("classifies the ready transition and preserves its revision for the reviewer", () => {
    const classified = classifyGitHubEvent(
      eventFor("pull_request", {
        action: "ready_for_review",
        sender: { login: "maintainer" },
        pull_request: { number: 12, draft: false, head: { sha: "reviewed-head" } },
      }),
    );
    expect(classified.semanticEvent).toBe("github.pull_request_ready_for_review");
    expect(classified.pullRequest).toEqual({ draft: false, headSha: "reviewed-head" });
    expect(classified.actor).toBe("maintainer");
    expect(classified.item?.number).toBe(12);
  });

  it("classifies new commits on a pull request with the pushed head", () => {
    const classified = classifyGitHubEvent(
      eventFor("pull_request", {
        action: "synchronize",
        sender: { login: "maintainer" },
        pull_request: { number: 12, draft: false, head: { sha: "pushed-head" } },
      }),
    );
    expect(classified.semanticEvent).toBe("github.pull_request_synchronized");
    expect(classified.pullRequest).toEqual({ draft: false, headSha: "pushed-head" });
  });

  it.each([
    {
      name: "issue_comment reports the comment",
      type: "issue_comment",
      payload: {
        action: "created",
        sender: { login: "maintainer" },
        issue: { number: 12, user: { login: "reporter" }, author_association: "NONE" },
        comment: { id: 1, body: "hi", user: { login: "maintainer" }, author_association: "MEMBER" },
      },
      expected: "MEMBER",
    },
    {
      name: "pull_request_review reports the review",
      type: "pull_request_review",
      payload: {
        action: "submitted",
        sender: { login: "maintainer" },
        pull_request: { number: 12, user: { login: "reporter" }, author_association: "NONE" },
        review: { body: "ok", user: { login: "maintainer" }, author_association: "COLLABORATOR" },
      },
      expected: "COLLABORATOR",
    },
    {
      name: "pull_request_review_comment reports the review comment",
      type: "pull_request_review_comment",
      payload: {
        action: "created",
        sender: { login: "maintainer" },
        pull_request: { number: 12, user: { login: "reporter" }, author_association: "NONE" },
        comment: { id: 2, body: "ok", user: { login: "maintainer" }, author_association: "OWNER" },
      },
      expected: "OWNER",
    },
    {
      name: "pull_request reports the pull request its actor opened",
      type: "pull_request",
      payload: {
        action: "opened",
        sender: { login: "reporter" },
        pull_request: {
          number: 12,
          user: { login: "reporter" },
          author_association: "CONTRIBUTOR",
        },
      },
      expected: "CONTRIBUTOR",
    },
    {
      name: "pull_request reports nothing when the actor is not the author GitHub described",
      type: "pull_request",
      payload: {
        action: "synchronize",
        sender: { login: "maintainer" },
        pull_request: { number: 12, user: { login: "reporter" }, author_association: "MEMBER" },
      },
      expected: undefined,
    },
    {
      name: "push reports nothing",
      type: "push",
      payload: { sender: { login: "maintainer" }, author_association: "OWNER" },
      expected: undefined,
    },
  ])("reads the actor's association: $name", ({ type, payload, expected }) => {
    expect(classifyGitHubEvent(eventFor(type, payload)).actorAssociation).toBe(expected);
  });

  it("separates PR comments from issue comments and exposes the PR item", () => {
    const classified = classifyGitHubEvent(
      eventFor("issue_comment", {
        action: "created",
        sender: { login: "maintainer" },
        issue: { number: 12, pull_request: {}, title: "PR" },
        comment: { id: 9, body: "@forge fix", user: { login: "maintainer" } },
      }),
    );
    expect(classified.semanticEvent).toBe("github.pull_request_comment_created");
    expect(classified.item?.type).toBe("pull_request");
    expect(classified.text).toBe("@forge fix");
  });

  it("exposes the changed label for labeled issues", () => {
    const classified = classifyGitHubEvent(
      eventFor("issues", {
        action: "labeled",
        sender: { login: "maintainer" },
        issue: { number: 1, labels: [{ name: "ready" }] },
        label: { name: "ready" },
      }),
    );
    expect(classified.semanticEvent).toBe("github.issue_label_added");
    expect(classified.changedLabel).toBe("ready");
    expect(classified.labels).toEqual(["ready"]);
  });
});

describe("review events (R5/R10)", () => {
  it("a created pull_request_review_comment classifies as a PR comment with a review_comment kind", () => {
    const classified = classifyGitHubEvent(
      eventFor("pull_request_review_comment", {
        action: "created",
        sender: { login: "me" },
        pull_request: { number: 12, title: "PR", user: { login: "me" } },
        comment: { id: 987, body: "@forge device=win look here", user: { login: "me" } },
      }),
    );
    expect(classified.semanticEvent).toBe("github.pull_request_comment_created");
    expect(classified.text).toBe("@forge device=win look here");
    expect(classified.commentId).toBe(987);
    expect(classified.commentKind).toBe("review_comment");
    expect(classified.item?.type).toBe("pull_request");
    expect(classified.item?.number).toBe(12);
  });

  it("an edited pull_request_review_comment does not classify (only created counts)", () => {
    const classified = classifyGitHubEvent(
      eventFor("pull_request_review_comment", {
        action: "edited",
        sender: { login: "me" },
        pull_request: { number: 12 },
        comment: { id: 987, body: "hi", user: { login: "me" } },
      }),
    );
    expect(classified.semanticEvent).toBeUndefined();
  });

  it("a submitted pull_request_review with a body classifies as a PR comment with the review body", () => {
    const classified = classifyGitHubEvent(
      eventFor("pull_request_review", {
        action: "submitted",
        sender: { login: "me" },
        pull_request: { number: 12, user: { login: "me" } },
        review: { id: 55, body: "@forge please re-check", user: { login: "me" } },
      }),
    );
    expect(classified.semanticEvent).toBe("github.pull_request_comment_created");
    expect(classified.text).toBe("@forge please re-check");
    // A review is not a comment: no comment id/kind, so 👀 targets the PR.
    expect(classified.commentId).toBeNull();
    expect(classified.commentKind).toBeNull();
    expect(classified.item?.type).toBe("pull_request");
    expect(classified.item?.number).toBe(12);
  });

  it("a submitted review without a body does not classify as a PR comment", () => {
    for (const body of [undefined, ""]) {
      const classified = classifyGitHubEvent(
        eventFor("pull_request_review", {
          action: "submitted",
          sender: { login: "me" },
          pull_request: { number: 12 },
          review: { body, user: { login: "me" } },
        }),
      );
      expect(classified.semanticEvent).toBeUndefined();
      expect(classified.text).toBe(body ?? "");
    }
  });

  it("a dismissed review does not classify even with a body", () => {
    const classified = classifyGitHubEvent(
      eventFor("pull_request_review", {
        action: "dismissed",
        sender: { login: "me" },
        pull_request: { number: 12 },
        review: { body: "@forge hi", user: { login: "me" } },
      }),
    );
    expect(classified.semanticEvent).toBeUndefined();
  });

  it("issue comments carry commentKind 'comment'; non-comment events carry null", () => {
    const issueComment = classifyGitHubEvent(
      eventFor("issue_comment", {
        action: "created",
        sender: { login: "me" },
        issue: { number: 1 },
        comment: { id: 5, body: "hi", user: { login: "me" } },
      }),
    );
    expect(issueComment.commentKind).toBe("comment");

    const opened = classifyGitHubEvent(
      eventFor("pull_request", {
        action: "opened",
        sender: { login: "me" },
        pull_request: { number: 2 },
      }),
    );
    expect(opened.commentKind).toBeNull();
  });
});

describe("commentId", () => {
  it("is the comment id for issue_comment events", () => {
    const classified = classifyGitHubEvent(
      eventFor("issue_comment", {
        action: "created",
        sender: { login: "me" },
        issue: { number: 1 },
        comment: { id: 1234, body: "hi", user: { login: "me" } },
      }),
    );
    expect(classified.commentId).toBe(1234);
  });

  it("is the comment id for pull_request_review_comment events", () => {
    const classified = classifyGitHubEvent(
      eventFor("pull_request_review_comment", {
        action: "created",
        sender: { login: "me" },
        pull_request: { number: 1 },
        comment: { id: 987, body: "hi", user: { login: "me" } },
      }),
    );
    expect(classified.commentId).toBe(987);
  });

  it("is null for issues, pull requests, reviews and pushes", () => {
    expect(
      classifyGitHubEvent(
        eventFor("issues", { action: "opened", sender: { login: "me" }, issue: { number: 1 } }),
      ).commentId,
    ).toBeNull();
    expect(
      classifyGitHubEvent(
        eventFor("pull_request", {
          action: "opened",
          sender: { login: "me" },
          pull_request: { number: 2 },
        }),
      ).commentId,
    ).toBeNull();
    expect(
      classifyGitHubEvent(
        eventFor("pull_request_review", {
          action: "submitted",
          sender: { login: "me" },
          pull_request: { number: 2 },
          review: { body: "ok", user: { login: "me" } },
        }),
      ).commentId,
    ).toBeNull();
    expect(
      classifyGitHubEvent(eventFor("push", { sender: { login: "me" } })).commentId,
    ).toBeNull();
  });

  it("is null when a comment event carries no comment id", () => {
    const classified = classifyGitHubEvent(
      eventFor("issue_comment", {
        action: "created",
        sender: { login: "me" },
        issue: { number: 1 },
        comment: { body: "hi", user: { login: "me" } },
      }),
    );
    expect(classified.commentId).toBeNull();
  });
});

describe("isBot", () => {
  it("is true when sender.type is Bot even without the [bot] suffix", () => {
    const classified = classifyGitHubEvent(
      eventFor("issue_comment", {
        action: "created",
        sender: { login: "github-actions", type: "Bot" },
        issue: { number: 1 },
        comment: { id: 1, body: "hi", user: { login: "github-actions", type: "Bot" } },
      }),
    );
    expect(classified.isBot).toBe(true);
    expect(classified.actor).toBe("github-actions");
  });

  it("is true for an app bot login ending in [bot] (design §4.3)", () => {
    const classified = classifyGitHubEvent(
      eventFor("pull_request", {
        action: "opened",
        sender: { login: "forge-relay[bot]", type: "Bot" },
        pull_request: { number: 5, user: { login: "forge-relay[bot]" } },
      }),
    );
    expect(classified.isBot).toBe(true);
  });

  it("is true from the login suffix alone when no type is reported", () => {
    const classified = classifyGitHubEvent(
      eventFor("issues", {
        action: "opened",
        sender: { login: "dependabot[bot]" },
        issue: { number: 1, user: { login: "dependabot[bot]" } },
      }),
    );
    expect(classified.isBot).toBe(true);
  });

  it("is true when only the fallback comment user is a bot", () => {
    const classified = classifyGitHubEvent(
      eventFor("issue_comment", {
        action: "created",
        issue: { number: 1 },
        comment: { id: 1, body: "hi", user: { login: "some-bot[bot]", type: "Bot" } },
      }),
    );
    expect(classified.actor).toBe("some-bot[bot]");
    expect(classified.isBot).toBe(true);
  });

  it("is false for a human sender", () => {
    const classified = classifyGitHubEvent(
      eventFor("issue_comment", {
        action: "created",
        sender: { login: "me", type: "User" },
        issue: { number: 1 },
        comment: { id: 1, body: "hi", user: { login: "me", type: "User" } },
      }),
    );
    expect(classified.isBot).toBe(false);
  });
});
