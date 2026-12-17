import { z } from "zod";

/**
 * GitHub webhook payload schemas and the normalized event shape.
 * Ported from upstream `.reference/hub/src/auth/github-events.ts` (payload schemas) and
 * `normalizeWebhookEvent` in upstream `.reference/hub/src/triggers/github/webhook.ts`.
 *
 * Deviation from upstream: `NormalizedGitHubEvent` additionally carries the top-level
 * `action` and `sender` the classifier/matcher need (upstream read them only from inside
 * `payload`); both are optional so event literals built the upstream way still satisfy the
 * type. `sender` also surfaces `type` (e.g. "Bot"), which upstream's user schema retained
 * via passthrough but did not name.
 */

const OptionalStringSchema = z.string().optional().catch(undefined);
const OptionalNumberSchema = z.number().optional().catch(undefined);

export const GitHubSenderSchema = z
  .object({
    login: OptionalStringSchema,
    type: OptionalStringSchema,
    id: OptionalNumberSchema,
  })
  .passthrough()
  .optional()
  .catch(undefined);
export type GitHubSender = NonNullable<z.infer<typeof GitHubSenderSchema>>;

const UserSchema = GitHubSenderSchema;
const LabelSchema = z.object({ name: OptionalStringSchema }).passthrough();

export const PullRequestObjectSchema = z.object({
  number: OptionalNumberSchema,
  draft: z.boolean().optional().catch(undefined),
  title: OptionalStringSchema,
  body: OptionalStringSchema,
  html_url: OptionalStringSchema,
  user: UserSchema,
  author_association: OptionalStringSchema,
  labels: z.array(LabelSchema).optional().catch(undefined),
  head: z
    .object({
      ref: OptionalStringSchema,
      sha: OptionalStringSchema,
    })
    .optional()
    .catch(undefined),
});

export const WebhookPayloadSchema = z
  .object({
    repository: z
      .object({ id: OptionalNumberSchema, full_name: OptionalStringSchema })
      .passthrough()
      .optional()
      .catch(undefined),
    installation: z.object({ id: OptionalNumberSchema }).passthrough().optional().catch(undefined),
  })
  .passthrough();
export type WebhookPayload = z.infer<typeof WebhookPayloadSchema>;

export const NormalizedGitHubEventSchema = z.object({
  id: z.string(),
  type: z.string(),
  repo: z.string(),
  repositoryId: z.number().int().positive(),
  installationId: z.number(),
  action: z.string().optional(),
  sender: GitHubSenderSchema,
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string().optional(),
});
export type NormalizedGitHubEvent = z.infer<typeof NormalizedGitHubEventSchema>;

export function readGitHubTriggerUrl(payload: unknown): string | undefined {
  return (
    readNestedString(payload, "comment", "html_url") ??
    readNestedString(payload, "review", "html_url") ??
    readNestedString(payload, "issue", "html_url") ??
    readNestedString(payload, "pull_request", "html_url") ??
    readNestedString(payload, "workflow_run", "html_url") ??
    readString(payload, "compare") ??
    readNestedString(payload, "repository", "html_url")
  );
}

function readString(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const child = value[key];
  return typeof child === "string" && child.length > 0 ? child : undefined;
}

function readNestedString(value: unknown, parentKey: string, childKey: string): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const parent = value[parentKey];
  if (!isRecord(parent)) {
    return undefined;
  }

  const child = parent[childKey];
  return typeof child === "string" && child.length > 0 ? child : undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const IssueCommentPayloadSchema = z
  .object({
    action: OptionalStringSchema,
    issue: z
      .object({
        number: OptionalNumberSchema,
        title: OptionalStringSchema,
        body: OptionalStringSchema,
        html_url: OptionalStringSchema,
        user: UserSchema,
        author_association: OptionalStringSchema,
        labels: z.array(LabelSchema).optional().catch(undefined),
        pull_request: z.object({}).passthrough().optional().catch(undefined),
      })
      .optional()
      .catch(undefined),
    comment: z
      .object({
        id: OptionalNumberSchema,
        body: OptionalStringSchema,
        html_url: OptionalStringSchema,
        user: UserSchema,
        author_association: OptionalStringSchema,
      })
      .optional()
      .catch(undefined),
    sender: UserSchema,
  })
  .passthrough();

export const IssuesPayloadSchema = z
  .object({
    action: OptionalStringSchema,
    issue: z
      .object({
        number: OptionalNumberSchema,
        title: OptionalStringSchema,
        body: OptionalStringSchema,
        html_url: OptionalStringSchema,
        user: UserSchema,
        author_association: OptionalStringSchema,
        labels: z.array(LabelSchema).optional().catch(undefined),
      })
      .optional()
      .catch(undefined),
    sender: UserSchema,
    label: LabelSchema.optional().catch(undefined),
  })
  .passthrough();

export const PullRequestPayloadSchema = z
  .object({
    action: OptionalStringSchema,
    pull_request: PullRequestObjectSchema.optional().catch(undefined),
    sender: UserSchema,
    label: LabelSchema.optional().catch(undefined),
  })
  .passthrough();

export const PullRequestReviewPayloadSchema = PullRequestPayloadSchema.extend({
  review: z
    .object({
      id: OptionalNumberSchema,
      body: OptionalStringSchema,
      html_url: OptionalStringSchema,
      user: UserSchema,
      author_association: OptionalStringSchema,
    })
    .optional()
    .catch(undefined),
});

export const PullRequestReviewCommentPayloadSchema = PullRequestPayloadSchema.extend({
  comment: z
    .object({
      id: OptionalNumberSchema,
      body: OptionalStringSchema,
      html_url: OptionalStringSchema,
      user: UserSchema,
      author_association: OptionalStringSchema,
    })
    .optional()
    .catch(undefined),
});

const WorkflowRunPullRequestRefSchema = z
  .object({
    number: OptionalNumberSchema,
    head: z
      .object({
        ref: OptionalStringSchema,
        sha: OptionalStringSchema,
        repo: z
          .object({ full_name: OptionalStringSchema })
          .passthrough()
          .optional()
          .catch(undefined),
      })
      .passthrough()
      .optional()
      .catch(undefined),
  })
  .passthrough();

/**
 * `workflow_run` webhook payload. The optional top-level `pull_request` is
 * not sent by GitHub: process.ts adds it after resolving the run back to its
 * current PR (fork PRs normally have an empty workflow_run.pull_requests
 * array), so classification can treat the PR author as the actor.
 */
export const WorkflowRunPayloadSchema = z
  .object({
    action: OptionalStringSchema,
    workflow_run: z
      .object({
        id: OptionalNumberSchema,
        event: OptionalStringSchema,
        name: OptionalStringSchema,
        status: OptionalStringSchema,
        conclusion: OptionalStringSchema,
        head_branch: OptionalStringSchema,
        head_sha: OptionalStringSchema,
        html_url: OptionalStringSchema,
        run_attempt: OptionalNumberSchema,
        run_number: OptionalNumberSchema,
        workflow_id: OptionalNumberSchema,
        path: OptionalStringSchema,
        head_repository: z
          .object({ full_name: OptionalStringSchema, owner: UserSchema })
          .passthrough()
          .optional()
          .catch(undefined),
        pull_requests: z.array(WorkflowRunPullRequestRefSchema).optional().catch(undefined),
      })
      .passthrough()
      .optional()
      .catch(undefined),
    pull_request: PullRequestObjectSchema.optional().catch(undefined),
    sender: UserSchema,
  })
  .passthrough();

export type IssueCommentPayload = z.infer<typeof IssueCommentPayloadSchema>;
export type IssuesPayload = z.infer<typeof IssuesPayloadSchema>;
export type PullRequestPayload = z.infer<typeof PullRequestPayloadSchema>;
export type PullRequestReviewPayload = z.infer<typeof PullRequestReviewPayloadSchema>;
export type PullRequestReviewCommentPayload = z.infer<typeof PullRequestReviewCommentPayloadSchema>;
export type WorkflowRunPayload = z.infer<typeof WorkflowRunPayloadSchema>;

/**
 * Build a `NormalizedGitHubEvent` from a verified webhook payload, mirroring upstream
 * `normalizeWebhookEvent`: events without a repository full name, repository id, or
 * installation id cannot be routed and yield `undefined`.
 *
 * `now` is injected (AGENTS.md rule 5); it defaults to the wall clock at this intake
 * boundary, as upstream did with `new Date()`.
 */
export function normalizeGitHubEvent(
  eventName: string,
  deliveryId: string,
  payload: unknown,
  now: () => number = () => Date.now(),
): NormalizedGitHubEvent | undefined {
  const parsed = WebhookPayloadSchema.safeParse(payload);
  if (!parsed.success || !isRecord(payload)) {
    return undefined;
  }

  const repo = parsed.data.repository?.full_name;
  const repositoryId = parsed.data.repository?.id;
  const installationId = parsed.data.installation?.id;

  if (typeof repo !== "string" || repo.length === 0) {
    return undefined;
  }
  if (typeof installationId !== "number") {
    return undefined;
  }
  if (typeof repositoryId !== "number") {
    return undefined;
  }

  const action = typeof payload["action"] === "string" ? payload["action"] : undefined;
  const sender = readSender(payload["sender"]);

  return {
    id: deliveryId,
    type: eventName,
    repo,
    repositoryId,
    installationId,
    ...(action === undefined ? {} : { action }),
    ...(sender === undefined ? {} : { sender }),
    payload,
    createdAt: new Date(now()).toISOString(),
  };
}

function readSender(value: unknown): GitHubSender | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const parsed = GitHubSenderSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
