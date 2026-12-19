import { z } from "zod";

// Zod schema for the authored hub YAML document (implementation plan §4).
//
// Ported from upstream `.reference/hub/src/config/compiler.ts` (daemon
// environment variant, WorktreeTargetSchema, AgentSchema, StepSchema,
// AuthoredTriggerFilterSchema, AuthoredInputSchema) and
// `.reference/hub/src/config/github-authority.ts` (permission vocabulary),
// restricted per plan §4 to what ForgeRelay supports:
//
//  - only `daemon` environments (upstream fly/docker kinds are rejected in
//    compile.ts with a clear message before this schema runs),
//  - no trigger `values` or step `tools` (rejected in compile.ts with a
//    clear message); step `if` and `output.schema` (issue #23) ARE
//    supported and validated in compile.ts; prompt `{ include }` blocks ARE
//    supported, resolved against the hub-stored global partial library
//    (src/config/partials-store.ts) instead of upstream's repo files,
//  - step `github` carries permissions only (plan §4 example): ForgeRelay
//    projects are single-repository and use one GitHub App installation, so
//    upstream's connection/repositories/duration authority fields do not
//    apply and are rejected as unknown keys.
//
// ForgeRelay additions over upstream: top-level `repo`, environment
// `profile`, trigger `routing`, trigger `review_dedup`, trigger `success_comment`. Every object is
// `.strict()`, so unknown keys are errors rather than being silently dropped.

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { readonly [key: string]: JsonValue };

export function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  return (
    typeof value === "object" && Object.values(value as Record<string, unknown>).every(isJsonValue)
  );
}

// --- durations (ported parseDurationMs from upstream compiler.ts) ----------

const DURATION = /^([1-9][0-9]*)(ms|s|m|h)$/u;
export const MAX_DURATION_MS = 24 * 60 * 60_000;

export function parseDurationMs(value: string, field: string): number {
  const match = DURATION.exec(value);
  if (match === null) {
    throw new Error(`${field} must be a positive duration such as 30s or 2h`);
  }
  const amount = Number(match[1]);
  const unit = match[2];
  let multiplier: number;
  if (unit === "ms") multiplier = 1;
  else if (unit === "s") multiplier = 1_000;
  else if (unit === "m") multiplier = 60_000;
  else multiplier = 3_600_000;
  const duration = amount * multiplier;
  if (!Number.isSafeInteger(duration) || duration > MAX_DURATION_MS) {
    throw new Error(`${field} must not exceed 24h`);
  }
  return duration;
}

// --- GitHub vocabulary (ported from upstream author-association.ts) --------

export const GITHUB_AUTHOR_ASSOCIATIONS = [
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
  "CONTRIBUTOR",
  "FIRST_TIME_CONTRIBUTOR",
  "FIRST_TIMER",
  "MANNEQUIN",
  "NONE",
] as const;

export const GitHubAuthorAssociationSchema = z.enum(GITHUB_AUTHOR_ASSOCIATIONS);
export type GitHubAuthorAssociation = z.infer<typeof GitHubAuthorAssociationSchema>;

// --- GitHub permissions (ported from upstream github-authority.ts) ---------

export type GitHubPermissionLevel = "read" | "write" | "admin";

/**
 * GitHub REST API permission vocabulary for installation access tokens
 * (API version 2026-03-10, copied from upstream github-authority.ts). When
 * GitHub adds or changes an App permission, update this table.
 */
export const GITHUB_PERMISSION_LEVELS = {
  actions: ["read", "write"],
  administration: ["read", "write"],
  artifact_metadata: ["read", "write"],
  attestations: ["read", "write"],
  checks: ["read", "write"],
  code_quality: ["read", "write"],
  codespaces: ["read", "write"],
  contents: ["read", "write"],
  dependabot_secrets: ["read", "write"],
  deployments: ["read", "write"],
  discussions: ["read", "write"],
  environments: ["read", "write"],
  issues: ["read", "write"],
  merge_queues: ["read", "write"],
  metadata: ["read", "write"],
  packages: ["read", "write"],
  pages: ["read", "write"],
  pull_requests: ["read", "write"],
  repository_custom_properties: ["read", "write"],
  repository_hooks: ["read", "write"],
  repository_projects: ["read", "write", "admin"],
  secret_scanning_alerts: ["read", "write"],
  secrets: ["read", "write"],
  security_events: ["read", "write"],
  single_file: ["read", "write"],
  statuses: ["read", "write"],
  vulnerability_alerts: ["read", "write"],
  workflows: ["write"],
  custom_properties_for_organizations: ["read", "write"],
  members: ["read", "write"],
  organization_administration: ["read", "write"],
  organization_custom_roles: ["read", "write"],
  organization_custom_org_roles: ["read", "write"],
  organization_personal_access_tokens: ["read", "write"],
  organization_personal_access_token_requests: ["read", "write"],
  organization_plan: ["read"],
  organization_projects: ["read", "write", "admin"],
  organization_packages: ["read", "write"],
  organization_secrets: ["read", "write"],
  organization_self_hosted_runners: ["read", "write"],
  organization_user_blocking: ["read", "write"],
  email_addresses: ["read", "write"],
  followers: ["read", "write"],
  git_ssh_keys: ["read", "write"],
  gpg_keys: ["read", "write"],
  interaction_limits: ["read", "write"],
  profile: ["write"],
  starring: ["read", "write"],
  enterprise_custom_properties_for_organizations: ["read", "write", "admin"],
} as const satisfies Readonly<Record<string, readonly GitHubPermissionLevel[]>>;

export const DEFAULT_GITHUB_PERMISSIONS = { contents: "read" } as const;

const GitHubPermissionLevelSchema = z.enum(["read", "write", "admin"]);

/**
 * Authored step `github` block: permissions only (see header). An empty
 * block compiles to DEFAULT_GITHUB_PERMISSIONS.
 */
export const AuthoredGitHubAuthoritySchema = z
  .object({
    permissions: z.record(z.string(), GitHubPermissionLevelSchema).optional(),
  })
  .strict();

export type AuthoredGitHubAuthority = z.infer<typeof AuthoredGitHubAuthoritySchema>;

/** Throwing validation ported from upstream validateGitHubPermissions. */
export function validateGitHubPermissions(
  permissions: Readonly<Record<string, string>>,
  path: string,
): asserts permissions is Readonly<Record<string, GitHubPermissionLevel>> {
  for (const [name, level] of Object.entries(permissions)) {
    const supportedLevels = (
      GITHUB_PERMISSION_LEVELS as Readonly<
        Record<string, readonly GitHubPermissionLevel[] | undefined>
      >
    )[name];
    if (supportedLevels === undefined) {
      throw new Error(`${path}.${name}: unknown GitHub permission`);
    }
    if (!(supportedLevels as readonly string[]).includes(level)) {
      throw new Error(
        `${path}.${name}: level ${level} is not supported; GitHub allows ${supportedLevels.join(" or ")}`,
      );
    }
  }
}

// --- worktree (ported WorktreeTargetSchema) --------------------------------

export const WorktreeTargetSchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("branch-off"),
      newBranch: z.string().min(1),
      base: z.string().min(1).optional(),
    })
    .strict(),
  z.object({ mode: z.literal("checkout-branch"), branch: z.string().min(1) }).strict(),
  z
    .object({
      mode: z.literal("checkout-pr"),
      // A positive integer, or (validated in compile.ts) exactly the string
      // template "${{ event.number }}" for pull-request triggers only.
      prNumber: z.union([z.number().int().positive(), z.string()]),
    })
    .strict(),
]);

export type WorktreeTarget = z.infer<typeof WorktreeTargetSchema>;

// --- environments (daemon variant only, plus `profile`) --------------------

export const EnvironmentSchema = z
  .object({
    name: z.string().min(1),
    kind: z.literal("daemon"),
    daemon: z.string().min(1),
    cwd: z.string().min(1),
    /** One-line device profile used only for AI routing (design §3.2). */
    profile: z.string().optional(),
    worktree: WorktreeTargetSchema.optional(),
  })
  .strict();

export type AuthoredEnvironment = z.infer<typeof EnvironmentSchema>;

// --- agent (ported AgentSchema) --------------------------------------------

export const AgentSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1).optional(),
    mode: z.string().min(1).optional(),
    thinkingOptionId: z.string().min(1).optional(),
    options: z
      .record(
        z.string(),
        z.custom<JsonValue>((value) => isJsonValue(value)),
      )
      .optional(),
  })
  .strict();

export type AgentConfig = z.infer<typeof AgentSchema>;

// --- conversation continuity (upstream triggers/continuation.ts) ------------

export const ContinuationSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("conversation") }).strict(),
  z
    .object({
      mode: z.literal("key"),
      key: z
        .string()
        .min(1)
        .max(512)
        .refine((value) => value.trim().length > 0, "Continuation key must not be blank"),
    })
    .strict(),
  z.object({ mode: z.literal("new") }).strict(),
]);

export type ContinuationPolicy = z.infer<typeof ContinuationSchema>;

// --- inputs (ported AuthoredInputSchema) -----------------------------------

export const InputValueSchema = z.union([z.string(), z.number().finite(), z.boolean()]);
export type InputValue = z.infer<typeof InputValueSchema>;

export const AuthoredInputSchema = z
  .object({
    type: z.enum(["string", "number", "boolean"]),
    required: z.boolean().optional(),
    default: InputValueSchema.optional(),
    choices: z.array(InputValueSchema).min(1).optional(),
  })
  .strict();

export type AuthoredInput = z.infer<typeof AuthoredInputSchema>;

// --- trigger filters (GitHub subset of upstream AuthoredTriggerFilterSchema)

export const AuthoredTriggerFilterSchema = z
  .object({
    pattern: z.string().optional(),
    contains: z.string().optional(),
    /** GitHub text which makes an event ineligible, such as a command another trigger owns. */
    exclude_contains: z.string().optional(),
    label: z.string().min(1).optional(),
    labels: z.array(z.string().min(1)).min(1).optional(),
    repo: z.string().min(1).optional(),
    from_users: z.array(z.string().min(1)).optional(),
    /** GitHub repository associations whose holders may invoke the trigger. */
    author_associations: z.array(GitHubAuthorAssociationSchema).min(1).optional(),
    /** Workflow display names allowed for github.pull_request_ci_failed triggers. */
    workflows: z.array(z.string().min(1)).min(1).optional(),
    inputs: z.record(z.string(), InputValueSchema).optional(),
  })
  .strict();

export type AuthoredTriggerFilter = z.infer<typeof AuthoredTriggerFilterSchema>;

// --- routing (ForgeRelay addition, design §3.3) -----------------------------

const INPUT_NAME = /^[a-z][a-z0-9_-]*$/u;

export const RoutingSchema = z
  .object({
    /** Comment parameter name for explicit device selection (`device=win`). */
    input: z.string().regex(INPUT_NAME).optional(),
    /** Label prefix for label-based routing (`device:win`). */
    label_prefix: z.string().min(1).optional(),
    /** Environment names the router may pick. Non-empty is enforced in compile.ts. */
    candidates: z.array(z.string().min(1)),
    default: z.string().min(1),
    auto: z
      .object({
        enabled: z.boolean().optional(),
        min_confidence: z.number().min(0).max(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type AuthoredRouting = z.infer<typeof RoutingSchema>;

// --- steps ------------------------------------------------------------------

// Prompt blocks: literal text, or an include of a hub-stored global partial
// (upstream PromptBlockSchema; the partial content itself is resolved at
// compile/dispatch time — see compile.ts and partials-store.ts).
export const PromptBlockSchema = z.union([
  z.object({ text: z.string() }).strict(),
  z.object({ include: z.string().min(1) }).strict(),
]);
export type PromptBlock = z.infer<typeof PromptBlockSchema>;

export const StepSchema = z
  .object({
    id: z.string().min(1),
    environment: z.string().min(1),
    max_runtime: z.string().min(1),
    idle_timeout: z.string().min(1),
    startup_timeout: z.string().min(1).optional(),
    agent: AgentSchema,
    continuation: ContinuationSchema.optional(),
    title: z.string().min(1).optional(),
    prompt: z.array(PromptBlockSchema).min(1),
    env: z.record(z.string(), z.string()).optional(),
    /** Hide the dispatched agent in the Paseo UI (upstream step field; default false). */
    background: z.boolean().optional(),
    /**
     * Archive the Paseo workspace once the execution reaches a terminal
     * state (upstream `run.auto_archive`). Upstream defaults new triggers to
     * true; ForgeRelay defaults an omitted field to false so existing
     * configs keep their workspaces (backward compatible). The GUI writes
     * `auto_archive: true` explicitly on new steps instead.
     */
    auto_archive: z.boolean().optional(),
    /**
     * Allow this CI-analysis execution to call the Hub `rerun_failed_ci`
     * tool (Hub re-runs the failed jobs of the analysed PR CI run at most
     * once). Valid only on `github.pull_request_ci_failed` triggers; default
     * false.
     */
    rerun_failed_ci: z.boolean().optional(),
    /** Conditional step expression (issue #23): `${{ expr }}` or bare. */
    if: z.string().min(1).optional(),
    /** Structured step output declaration (issue #23); schema subset validated in compile.ts. */
    output: z
      .object({
        schema: z.custom<JsonValue>(
          (value) => isJsonValue(value),
          "output.schema must be valid JSON",
        ),
      })
      .strict()
      .optional(),
    github: AuthoredGitHubAuthoritySchema.optional(),
  })
  .strict();

export type AuthoredStep = z.infer<typeof StepSchema>;

// --- schedule.tick recurrence block (issue #8) ------------------------------

export const SCHEDULE_CHANGE_CHECKS = [
  "default_branch",
  "open_pull_requests",
  "open_issues",
] as const;
export type ScheduleChangeCheck = (typeof SCHEDULE_CHANGE_CHECKS)[number];

export const AuthoredScheduleSchema = z
  .object({
    /** Quoted local date-time without offset: YYYY-MM-DDTHH:MM:SS. */
    start: z.string().min(1),
    /** IANA timezone name. */
    timezone: z.string().min(1),
    /** One RRULE value without the RRULE: prefix. */
    rule: z.string().min(1).max(2048),
    /** Active-run limit for this trigger (1..10, default 1). */
    max_concurrency: z.number().int().min(1).max(10).optional(),
    /** Optional change checks; absent means always run. */
    only_if_changed: z
      .array(z.enum(SCHEDULE_CHANGE_CHECKS))
      .min(1)
      .refine((values) => new Set(values).size === values.length, {
        message: "only_if_changed must list each check at most once",
      })
      .optional(),
  })
  .strict();
export type AuthoredSchedule = z.infer<typeof AuthoredScheduleSchema>;

// --- triggers and the top-level document ------------------------------------

export const AuthoredTriggerSchema = z
  .object({
    name: z.string().min(1),
    on: z.string().min(1),
    max_runtime: z.string().min(1),
    filters: AuthoredTriggerFilterSchema.optional(),
    inputs: z.record(z.string(), AuthoredInputSchema).optional(),
    routing: RoutingSchema.optional(),
    /** True → one run per (repo, PR, head SHA, trigger) for PR events (design §4.3). */
    review_dedup: z.boolean().optional(),
    /**
     * Post the Hub's terminal comment when a run succeeds (default true).
     * false suppresses only that success comment; reactions, stored summary,
     * failure/timeout/condition/rejection comments and replies are unchanged.
     */
    success_comment: z.boolean().optional(),
    /** Optional push debounce duration (issue #32), pull_request_synchronized only. */
    debounce: z.string().min(1).optional(),
    /** Schedule recurrence (issue #8); required for schedule.tick and invalid otherwise. */
    schedule: AuthoredScheduleSchema.optional(),
    steps: z.array(StepSchema).min(1),
  })
  .strict();

export type AuthoredTrigger = z.infer<typeof AuthoredTriggerSchema>;

const REPOSITORY_FULL_NAME = /^[^/\s]+\/[^/\s]+$/u;

export const AuthoredHubConfigSchema = z
  .object({
    /** The project's repository ("owner/name"); one document per repository. */
    repo: z.string().regex(REPOSITORY_FULL_NAME, "repo must be in owner/name form"),
    environments: z.array(EnvironmentSchema).min(1),
    triggers: z.array(AuthoredTriggerSchema),
  })
  .strict();

/** Alias matching the upstream export name. */
export const HubConfigSchema = AuthoredHubConfigSchema;

export type AuthoredHubConfig = z.infer<typeof AuthoredHubConfigSchema>;
