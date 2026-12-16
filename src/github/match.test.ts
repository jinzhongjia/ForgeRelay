import { describe, expect, it } from "vitest";
import { classifyGitHubEvent } from "./classification";
import type { NormalizedGitHubEvent } from "./events";
import {
  admitsActor,
  matchTriggers,
  readGitHubInvocationMessage,
  type MatchedTriggerDefinition,
  type TriggerFilter,
} from "./match";

/**
 * Adapted from upstream `.reference/hub/src/triggers/github/match.test.ts`. Upstream built
 * configs via `compileHubConfig`; here triggers are plain `{ name, on, filters }` literals
 * (the minimal local matcher input type).
 */

function issue(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { number: 12, title: "Title", body: "body", user: { login: "author" }, ...overrides };
}

function pullRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 12,
    title: "Title",
    body: "body",
    user: { login: "author" },
    head: { ref: "topic" },
    ...overrides,
  };
}

function comment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 123, body: "comment body", user: { login: "boudra" }, ...overrides };
}

function createEvent(
  options: { repo?: string; payload?: Record<string, unknown> } = {},
): NormalizedGitHubEvent {
  return {
    id: "delivery-1",
    type: "issue_comment",
    repo: options.repo ?? "boudra/faro",
    repositoryId: 7,
    installationId: 42,
    payload: options.payload ?? {
      comment: { id: 123, body: "hi @paseo", user: { login: "boudra" } },
      sender: { login: "boudra" },
    },
  };
}

function eventFor(type: string, payload: Record<string, unknown>): NormalizedGitHubEvent {
  return { ...createEvent(), type, payload: { ...payload, sender: { login: "boudra" } } };
}

function configFor(
  filters: TriggerFilter,
  on = "github.issue_comment",
): { triggers: MatchedTriggerDefinition[] } {
  return { triggers: [{ name: "github-comment", on, filters }] };
}

describe("GitHub trigger matching (ported upstream)", () => {
  it.each([
    {
      name: "issue_created accepts only opened issues",
      on: "github.issue_created",
      event: eventFor("issues", { action: "opened", issue: issue() }),
      expected: 1,
    },
    {
      name: "issue_created rejects non-opened issues",
      on: "github.issue_created",
      event: eventFor("issues", { action: "closed", issue: issue() }),
      expected: 0,
    },
    {
      name: "pull_request_created accepts only opened pull requests",
      on: "github.pull_request_created",
      event: eventFor("pull_request", { action: "opened", pull_request: pullRequest() }),
      expected: 1,
    },
    {
      name: "pull_request_created rejects non-opened pull requests",
      on: "github.pull_request_created",
      event: eventFor("pull_request", { action: "closed", pull_request: pullRequest() }),
      expected: 0,
    },
    {
      name: "created issue comments are separate from pull-request comments",
      on: "github.issue_comment_created",
      event: eventFor("issue_comment", { action: "created", issue: issue(), comment: comment() }),
      expected: 1,
    },
    {
      name: "created pull-request comments are separate from issue comments",
      on: "github.pull_request_comment_created",
      event: eventFor("issue_comment", {
        action: "created",
        issue: { ...issue(), pull_request: {} },
        comment: comment(),
      }),
      expected: 1,
    },
    {
      name: "semantic comments reject actions other than created",
      on: "github.issue_comment_created",
      event: eventFor("issue_comment", { action: "edited", issue: issue(), comment: comment() }),
      expected: 0,
    },
    {
      name: "issue label_added matches its changed label case-insensitively",
      on: "github.issue_label_added",
      filters: { label: "READY-FOR-AGENT" } as TriggerFilter,
      event: eventFor("issues", {
        action: "labeled",
        issue: issue(),
        label: { name: "ready-for-agent" },
      }),
      expected: 1,
    },
    {
      name: "pull-request label_added matches its changed label",
      on: "github.pull_request_label_added",
      filters: { label: "ready-for-agent" } as TriggerFilter,
      event: eventFor("pull_request", {
        action: "labeled",
        pull_request: pullRequest(),
        label: { name: "ready-for-agent" },
      }),
      expected: 1,
    },
    {
      name: "labels requires every current issue label",
      on: "github.issue_created",
      filters: { labels: ["bug", "BACKEND"] } as TriggerFilter,
      event: eventFor("issues", {
        action: "opened",
        issue: issue({ labels: [{ name: "Bug" }, { name: "backend" }] }),
      }),
      expected: 1,
    },
    {
      name: "labels rejects a missing current pull-request label",
      on: "github.pull_request_created",
      filters: { labels: ["bug", "backend"] } as TriggerFilter,
      event: eventFor("pull_request", {
        action: "opened",
        pull_request: pullRequest({ labels: [{ name: "bug" }] }),
      }),
      expected: 0,
    },
    {
      name: "labels applies to issue comments",
      on: "github.issue_comment_created",
      filters: { labels: ["bug", "backend"] } as TriggerFilter,
      event: eventFor("issue_comment", {
        action: "created",
        issue: issue({ labels: [{ name: "bug" }, { name: "backend" }] }),
        comment: comment(),
      }),
      expected: 1,
    },
    {
      name: "legacy issues retains its action-agnostic behavior",
      on: "github.issues",
      event: eventFor("issues", { action: "closed", issue: issue() }),
      expected: 1,
    },
    {
      name: "legacy issue_comment retains its action-agnostic behavior",
      on: "github.issue_comment",
      event: eventFor("issue_comment", { action: "edited", issue: issue(), comment: comment() }),
      expected: 1,
    },
  ])("$name", ({ on, filters, event, expected }) => {
    const config = configFor({ from_users: ["boudra"], ...filters }, on);
    expect(matchTriggers(config, event)).toHaveLength(expected);
  });

  it.each([
    ["ready_for_review", false, "boudra", 1],
    ["opened", true, "boudra", 0],
    ["opened", false, "boudra", 0],
    ["synchronize", true, "boudra", 0],
    ["synchronize", false, "boudra", 0],
    ["converted_to_draft", true, "boudra", 0],
    ["ready_for_review", false, "stranger", 0],
  ])("ready-for-review matches %s draft=%s actor=%s", (action, draft, actor, expected) => {
    const config = configFor(
      { from_users: ["boudra"], repo: "boudra/faro" },
      "github.pull_request_ready_for_review",
    );
    const event = eventFor("pull_request", {
      action,
      pull_request: pullRequest({ draft, head: { sha: "head-sha", ref: "topic" } }),
    });
    event.payload["sender"] = { login: actor };
    expect(matchTriggers(config, event)).toHaveLength(expected);
  });

  it.each([
    ["synchronize", 1],
    ["opened", 0],
    ["ready_for_review", 0],
    ["labeled", 0],
    ["edited", 0],
  ])("pull_request_synchronized matches %s", (action, expected) => {
    const config = configFor(
      { from_users: ["boudra"], repo: "boudra/faro" },
      "github.pull_request_synchronized",
    );
    const event = eventFor("pull_request", {
      action,
      pull_request: pullRequest({ draft: false, head: { sha: "new-head", ref: "topic" } }),
    });
    expect(matchTriggers(config, event)).toHaveLength(expected);
  });

  it("repository, sender, content, and label filters compose with AND", () => {
    const config = configFor(
      {
        repo: "boudra/faro",
        contains: "body",
        from_users: ["boudra"],
        label: "ready-for-agent",
        labels: ["bug"],
      },
      "github.issue_label_added",
    );
    const event = eventFor("issues", {
      action: "labeled",
      issue: issue({ body: "body", labels: [{ name: "bug" }] }),
      label: { name: "ready-for-agent" },
    });
    expect(matchTriggers(config, event)).toHaveLength(1);

    const failing = configFor(
      { contains: "different", from_users: ["boudra"], label: "ready-for-agent" },
      "github.issue_label_added",
    );
    expect(matchTriggers(failing, event)).toHaveLength(0);
  });

  it("routes review commands to the reviewer trigger only (exclude_contains)", () => {
    const config: { triggers: MatchedTriggerDefinition[] } = {
      triggers: [
        {
          name: "general",
          on: "github.issue_comment",
          filters: {
            from_users: ["boudra"],
            contains: "@paseo-bot",
            exclude_contains: "@paseo-bot review",
          },
        },
        {
          name: "reviewer",
          on: "github.pull_request_comment_created",
          filters: { from_users: ["boudra"], contains: "@paseo-bot review" },
        },
      ],
    };
    for (const [body, expected] of [
      ["@paseo-bot review", "reviewer"],
      ["@paseo-bot rebase this", "general"],
    ] as const) {
      const event = eventFor("issue_comment", {
        action: "created",
        issue: { ...issue(), pull_request: {} },
        comment: comment({ body }),
      });
      expect(matchTriggers(config, event).map((m) => m.trigger.name)).toEqual([expected]);
    }
  });

  it("allows every actor only when the wildcard is explicit", () => {
    const config = configFor({ from_users: ["*"] });
    const event = createEvent({
      payload: {
        action: "created",
        sender: { login: "stranger" },
        issue: issue(),
        comment: comment({ user: { login: "stranger" } }),
      },
    });
    expect(matchTriggers(config, event)).toHaveLength(1);
  });

  it("matches pattern-less comments while preserving the provider allowlist", () => {
    const config = configFor({ repo: "boudra/faro", from_users: ["boudra"] });
    expect(
      matchTriggers(
        config,
        createEvent({
          payload: {
            comment: { id: 123, body: "please explain", user: { login: "boudra" } },
            sender: { login: "boudra" },
          },
        }),
      ),
    ).toHaveLength(1);
    expect(
      matchTriggers(
        config,
        createEvent({
          payload: {
            comment: { id: 123, body: "please explain", user: { login: "stranger" } },
            sender: { login: "stranger" },
          },
        }),
      ),
    ).toEqual([]);
  });

  it("keeps repository and pattern filters literal (pattern is a prefix)", () => {
    const config = configFor({ repo: "boudra/faro", pattern: "@paseo", from_users: ["boudra"] });
    expect(
      matchTriggers(
        config,
        createEvent({
          payload: {
            comment: { id: 123, body: "@paseo please explain", user: { login: "boudra" } },
            sender: { login: "boudra" },
          },
        }),
      ),
    ).toHaveLength(1);
    expect(matchTriggers(config, createEvent({ repo: "elsewhere/repo" }))).toEqual([]);
    // pattern present but not at the start does not match
    expect(
      matchTriggers(
        config,
        createEvent({
          payload: {
            comment: { id: 123, body: "hey @paseo please explain", user: { login: "boudra" } },
            sender: { login: "boudra" },
          },
        }),
      ),
    ).toEqual([]);
  });

  it.each([
    {
      name: "issues",
      event: eventFor("issues", {
        action: "closed",
        issue: issue({ title: "Issue title", body: "Issue body" }),
      }),
      text: "Issue title\nIssue body",
      anotherAction: "reopened",
    },
    {
      name: "issue comments",
      event: eventFor("issue_comment", {
        action: "edited",
        issue: issue(),
        comment: comment({ body: "Issue comment" }),
      }),
      text: "Issue comment",
      anotherAction: "deleted",
    },
    {
      name: "pull-request reviews",
      event: eventFor("pull_request_review", {
        action: "submitted",
        pull_request: pullRequest(),
        review: { body: "Review body", user: { login: "reviewer" } },
      }),
      text: "Review body",
      anotherAction: "edited",
    },
    {
      name: "pull-request review comments",
      event: eventFor("pull_request_review_comment", {
        action: "created",
        pull_request: pullRequest(),
        comment: comment({ body: "Review comment" }),
      }),
      text: "Review comment",
      anotherAction: "deleted",
    },
  ])(
    "keeps legacy $name actor, text, and action-agnostic matching",
    ({ event, text, anotherAction }) => {
      const config = configFor({ contains: text, from_users: ["boudra"] }, `github.${event.type}`);

      expect(readGitHubInvocationMessage(event)).toBe(text);
      expect(matchTriggers(config, event)).toHaveLength(1);
      expect(
        matchTriggers(config, {
          ...event,
          payload: { ...event.payload, sender: { login: "someone-else" } },
        }),
      ).toHaveLength(0);
      expect(
        matchTriggers(config, {
          ...event,
          payload: { ...event.payload, action: anotherAction },
        }),
      ).toHaveLength(1);
    },
  );

  it("applies the same security filters to pull-request review comments", () => {
    const config = configFor(
      { repo: "boudra/faro", contains: "@paseo", from_users: ["boudra"] },
      "github.pull_request_review_comment",
    );
    config.triggers[0]!.name = "review-comment";
    const event: NormalizedGitHubEvent = {
      ...createEvent(),
      type: "pull_request_review_comment",
      payload: {
        comment: { id: 999, body: "@paseo review this", user: { login: "boudra" } },
        sender: { login: "boudra" },
        pull_request: { head: { ref: "topic" } },
      },
    };
    expect(matchTriggers(config, event)).toHaveLength(1);
  });

  it("keeps upstream connectionId/resourceId compiled-filter support", () => {
    const connectionId = "11111111-1111-4111-8111-111111111111";
    const config = configFor(
      { from_users: ["boudra"], connectionId, resourceId: "7" },
      "github.issue_label_added",
    );
    const event = eventFor("issues", { action: "labeled", issue: issue() });
    expect(matchTriggers(config, event, connectionId)).toHaveLength(1);
    expect(matchTriggers(config, event, "other")).toHaveLength(0);
    expect(matchTriggers(config, event)).toHaveLength(0);
  });
});

describe("author association gating (ported upstream)", () => {
  it.each([
    {
      name: "a member's comment reaches a members-only trigger",
      event: eventFor("issue_comment", {
        action: "created",
        issue: issue(),
        comment: comment({ author_association: "MEMBER" }),
      }),
      expected: 1,
    },
    {
      name: "an outside commenter does not",
      event: eventFor("issue_comment", {
        action: "created",
        issue: issue({ author_association: "OWNER" }),
        comment: comment({ author_association: "NONE" }),
      }),
      expected: 0,
    },
    {
      name: "an event that reports no association does not",
      event: eventFor("issue_comment", { action: "created", issue: issue(), comment: comment() }),
      expected: 0,
    },
    {
      name: "an association GitHub does not define does not",
      event: eventFor("issue_comment", {
        action: "created",
        issue: issue(),
        comment: comment({ author_association: "ADMIN" }),
      }),
      expected: 0,
    },
    {
      name: "the item author's association is not the actor's when someone else acts on it",
      event: eventFor("issues", {
        action: "closed",
        issue: issue({ author_association: "OWNER" }),
      }),
      on: "github.issues",
      expected: 0,
    },
    {
      name: "an owner opening their own issue does",
      event: eventFor("issues", {
        action: "opened",
        issue: issue({ user: { login: "boudra" }, author_association: "OWNER" }),
      }),
      on: "github.issue_created",
      expected: 1,
    },
    {
      name: "a collaborator's review does",
      event: eventFor("pull_request_review", {
        action: "submitted",
        pull_request: pullRequest({ author_association: "NONE" }),
        review: {
          body: "Looks right",
          user: { login: "boudra" },
          author_association: "COLLABORATOR",
        },
      }),
      on: "github.pull_request_review",
      expected: 1,
    },
  ])("gates on the actor's repository association: $name", ({ event, expected, on }) => {
    const config = configFor(
      { author_associations: ["OWNER", "MEMBER", "COLLABORATOR"] },
      on ?? "github.issue_comment",
    );
    expect(matchTriggers(config, event)).toHaveLength(expected);
  });

  it("narrows by association and by name when a trigger declares both", () => {
    const event = eventFor("issue_comment", {
      action: "created",
      issue: issue(),
      comment: comment({ author_association: "MEMBER" }),
    });
    expect(
      matchTriggers(
        configFor({ author_associations: ["MEMBER"], from_users: ["someone-else"] }),
        event,
      ),
    ).toHaveLength(0);
    expect(
      matchTriggers(configFor({ author_associations: ["MEMBER"], from_users: ["boudra"] }), event),
    ).toHaveLength(1);
  });
});

describe("admitsActor default-deny", () => {
  const event = eventFor("issue_comment", {
    action: "created",
    issue: issue(),
    comment: comment(),
  });
  const classified = classifyGitHubEvent(event);

  it("admits nobody when neither from_users nor author_associations is declared", () => {
    expect(admitsActor(classified, {})).toBe(false);
    expect(admitsActor(classified, { contains: "@paseo" })).toBe(false);
    expect(matchTriggers(configFor({ contains: "comment" }), event)).toEqual([]);
  });

  it("admits nobody when the trigger has no filters at all", () => {
    const config: { triggers: MatchedTriggerDefinition[] } = {
      triggers: [{ name: "bare", on: "github.issue_comment" }],
    };
    expect(matchTriggers(config, event)).toEqual([]);
  });

  it("admits a listed user and rejects an unlisted one", () => {
    expect(admitsActor(classified, { from_users: ["boudra"] })).toBe(true);
    expect(admitsActor(classified, { from_users: ["someone-else"] })).toBe(false);
    expect(admitsActor(classified, { from_users: [] })).toBe(false);
  });
});

describe("exclude_labels", () => {
  const eventWithLabels = (labels: string[]) =>
    eventFor("issue_comment", {
      action: "created",
      issue: issue({ labels: labels.map((name) => ({ name })) }),
      comment: comment(),
    });

  it("matches when none of the excluded labels is present", () => {
    const config = configFor({ from_users: ["boudra"], exclude_labels: ["wontfix", "duplicate"] });
    expect(matchTriggers(config, eventWithLabels(["bug", "backend"]))).toHaveLength(1);
    expect(matchTriggers(config, eventWithLabels([]))).toHaveLength(1);
  });

  it("rejects when any excluded label is present", () => {
    const config = configFor({ from_users: ["boudra"], exclude_labels: ["wontfix"] });
    expect(matchTriggers(config, eventWithLabels(["bug", "wontfix"]))).toHaveLength(0);
  });

  it("compares excluded labels case-insensitively, like labels", () => {
    const config = configFor({ from_users: ["boudra"], exclude_labels: ["WontFix"] });
    expect(matchTriggers(config, eventWithLabels(["wontfix"]))).toHaveLength(0);
  });

  it("composes with labels (required) and exclude_labels (forbidden)", () => {
    const config = configFor({
      from_users: ["boudra"],
      labels: ["bug"],
      exclude_labels: ["wontfix"],
    });
    expect(matchTriggers(config, eventWithLabels(["bug"]))).toHaveLength(1);
    expect(matchTriggers(config, eventWithLabels(["bug", "wontfix"]))).toHaveLength(0);
    expect(matchTriggers(config, eventWithLabels(["backend"]))).toHaveLength(0);
  });
});
