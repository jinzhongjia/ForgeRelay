import type { SupportedLocale as CoreSupportedLocale } from "../../i18n/core/locales";

/**
 * Shared request/response types for the panel JSON API (`/panel/api/*`,
 * docs/panel-spa-plan.md §3). This module is type-only by design: it has no
 * runtime imports, so the browser app (`web/`, P2) can import these types
 * without pulling any Worker code into the bundle.
 *
 * Times are integer epoch milliseconds; the SPA formats them for display.
 *
 * Secrets and data exposure (§2) — deliberately excluded from every type
 * below, after reviewing each response against the storage schema:
 * - daemon credential material: `daemons.credential_verifier` (the daemon
 *   `machine_id` is never a raw response field anywhere; it is only used to
 *   build the opaque `executions[].paseoLink` in run detail, and the debug
 *   export still omits it);
 * - one-time credential verifiers: `enrollment_tokens.verifier` and
 *   `pairing_keys.verifier` (only hashes are ever stored);
 * - GitHub App installation tokens: `token_leases.token_ciphertext` and
 *   `installation_token_cache.token_ciphertext`;
 * - execution secrets: `executions.launch_intent` (its env values can
 *   carry credentials; only the whitelisted agent selection plus the
 *   strict-boolean `autoArchive` / `background` flags leave) and
 *   `executions.completion_token_hash`;
 * - review dedup material: `trigger_runs.review_key`;
 * - webhook verification material: `receipts.signature_hash`
 *   (receipt `delivery_id` is shown only as a plain identifier);
 * - every secret *value* (webhook secret, pepper, completion secret,
 *   GitHub App private key, session/MFA tokens, setup token): the GitHub/system responses
 *   carry only boolean "configured" flags, deliberately named without
 *   the word for the secret itself (`webhookConfigured`, …), and the
 *   system row counts use UI-safe aliases (`enrollments`, `leases`,
 *   `installationsCache`, `pairings`) instead of raw table names.
 *
 * The single exception is `CreatePairingKeyResponse`: the freshly minted
 * pairing key (and the `paseo hub connect --api-key …` command embedding
 * it) is returned exactly once, in that create response only. It is never
 * stored by the API, never audited, and the SPA must keep it only in the
 * dialog's local state (panel-spa-plan §2).
 */

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
    /** Log-correlation id for unexpected retryable/internal failures. */
    reference?: string;
  };
}

/** One validation/config issue: a structural path plus a short message. */
export interface ConfigIssue {
  path: (string | number)[];
  message: string;
}

/** Empty JSON body for mutations that take no input fields. */
export type EmptyRequest = Record<string, never>;

/** Optional pagination inputs accepted by the list endpoints. */
export interface PageQuery {
  cursor?: string;
  limit?: number;
}

// --- Session / authentication (docs/auth-plan.md §4/§5) ---------------------
//
// Own authentication replaces Cloudflare Access. The SPA shell and hashed
// assets are public; every data endpoint requires a session cookie (or,
// for GET /panel/api/debug/* only, a debug:read API key).
// `GET /panel/api/auth/me` returns this shape with 200 when a session is
// valid and with 401 (username: null) when it is not — the status tells
// the SPA to show the login or setup page, `setupRequired` says which.

export type SupportedLocale = CoreSupportedLocale;
export type PanelLocalePreference = "system" | SupportedLocale;

export interface I18nSettings {
  panelPreference: PanelLocalePreference;
  resolvedPanelLocale: SupportedLocale;
  githubLocale: SupportedLocale;
  availableLocales: readonly SupportedLocale[];
}

export interface MeResponse {
  /** Signed-in username, or null when unauthenticated (401 responses). */
  username: string | null;
  /** True while no account exists yet (first-time setup is required). */
  setupRequired: boolean;
  /** Locale preferences and the server-resolved panel locale. */
  i18n: I18nSettings;
  /**
   * @deprecated Legacy Access-era fields. The server no longer returns
   * them; they stay optional here only so the not-yet-migrated SPA keeps
   * typechecking until it adopts {username, setupRequired}. Remove with
   * the SPA auth migration.
   */
  email?: string;
  publicUrl?: string;
  devBypass?: boolean;
}

export interface SetupStartRequest {
  setupToken: string;
  password: string;
}

/** One-time enrollment material: the only response carrying the TOTP secret. */
export interface SetupStartResponse {
  username: string;
  secret: string;
  otpauthUrl: string;
  expiresAt: number;
}

export interface SetupFinishRequest {
  code: string;
}

/** Recovery codes are returned exactly once, here and only here. */
export interface SetupFinishResponse {
  ok: true;
  username: string;
  recoveryCodes: string[];
}

export interface LoginRequest {
  username: string;
  password: string;
}

export interface LoginResponse {
  ok: true;
  mfaRequired: true;
  username: string;
}

export interface MfaRequest {
  /** 6-digit TOTP code (exactly one of code / recoveryCode). */
  code?: string;
  /** Single-use recovery code (exactly one of code / recoveryCode). */
  recoveryCode?: string;
}

export interface MfaResponse {
  ok: true;
  username: string;
}

export interface LogoutResponse {
  ok: true;
}

export interface BreakGlassResetRequest {
  setupToken: string;
}

export interface BreakGlassResetResponse {
  ok: true;
  setupRequired: true;
}

// --- Account -----------------------------------------------------------------

export interface UpdateLocaleRequest {
  panelLocale: PanelLocalePreference;
  githubLocale: SupportedLocale;
}

export interface UpdateLocaleResponse {
  ok: true;
  i18n: I18nSettings;
}

export interface SessionItem {
  /** Session id_hash (safe to display/revoke by; never a credential). */
  id: string;
  createdAt: number;
  lastSeenAt: number;
  idleExpiresAt: number;
  expiresAt: number;
  ip: string | null;
  userAgent: string | null;
  current: boolean;
}

export interface SessionsResponse {
  sessions: SessionItem[];
}

export interface RevokeSessionResponse {
  ok: true;
}

export interface RevokeOtherSessionsResponse {
  ok: true;
  revoked: number;
}

export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
  /** Fresh TOTP code. */
  code: string;
}

export interface ChangePasswordResponse {
  ok: true;
}

export interface RegenerateRecoveryCodesRequest {
  /** Fresh TOTP code. */
  code: string;
}

/** New recovery codes, shown exactly once. */
export interface RegenerateRecoveryCodesResponse {
  recoveryCodes: string[];
}

export interface TotpResetStartRequest {
  password: string;
  /** Current TOTP code (exactly one of code / recoveryCode). */
  code?: string;
  /** Single-use recovery code (exactly one of code / recoveryCode). Consumed only on a successful start. */
  recoveryCode?: string;
}

/**
 * New PENDING TOTP enrollment material, shown exactly once. It is not
 * active yet: the current secret keeps working until
 * `POST /panel/api/account/totp/reset/confirm` verifies a code minted
 * from this secret (10-minute pending window).
 */
export interface TotpResetStartResponse {
  username: string;
  secret: string;
  otpauthUrl: string;
  /** Epoch ms at which the pending secret expires. */
  expiresAt: number;
}

export interface TotpResetConfirmRequest {
  /** Fresh 6-digit code generated from the PENDING secret. */
  code: string;
}

export interface TotpResetConfirmResponse {
  ok: true;
  username: string;
}

/** Legacy one-shot names, kept as aliases of the start step. */
export type TotpResetRequest = TotpResetStartRequest;
export type TotpResetResponse = TotpResetStartResponse;

export interface ApiKeyItem {
  id: string;
  name: string;
  /** Display prefix (first 12 chars of the key); never the full key. */
  prefix: string;
  scopes: string[];
  expiresAt: number;
  lastUsedAt: number | null;
  lastUsedIp: string | null;
  createdAt: number;
  revokedAt: number | null;
}

export interface ApiKeysResponse {
  apiKeys: ApiKeyItem[];
}

export interface CreateApiKeyRequest {
  name: string;
  /** Fresh TOTP code (required). */
  code: string;
  /** Allowed lifetimes in seconds: 3600, 28800, 86400, 604800, 2592000, 7776000; defaults to 30d. */
  expiresInSeconds?: number;
}

/**
 * The sole exception to the no-key-in-responses rule (like the pairing-key
 * create response): the freshly minted API key, shown exactly once. Only
 * its HMAC is stored; the SPA must not persist or log it.
 */
export interface CreateApiKeyResponse {
  ok: true;
  /** Full `frk_…` key — one-time only. */
  apiKey: string;
  id: string;
  prefix: string;
  name: string;
  scopes: string[];
  expiresAt: number;
  createdAt: number;
}

export interface RevokeApiKeyResponse {
  ok: true;
  id: string;
}

// --- Debug export (docs/auth-plan.md §6) --------------------------------------

export interface DebugTableInfo {
  name: string;
  rowCount: number;
  /** Exported columns (the per-table allowlist), in export order. */
  columns: string[];
}

export interface DebugTablesResponse {
  schemaVersion: number;
  tables: DebugTableInfo[];
}

export interface DebugSnapshotResponse {
  table: string;
  columns: string[];
  rows: Record<string, unknown>[];
  nextCursor: string | null;
}

// --- Home / overview -----------------------------------------------------------

export interface RunSummary {
  id: string;
  status: string;
  triggerName: string;
  repoFullName: string;
  itemNumber: number | null;
  createdAt: number;
  daemonSlug: string | null;
  environment: string | null;
  routingSource: string | null;
  /** Stored terminal/stop error code (e.g. superseded_by_newer_push); null when unset. */
  error: string | null;
  /** Epoch ms expected dispatch time while a debounce run is waiting; null otherwise. */
  debounceUntil: number | null;
}

export interface OverviewResponse {
  devicesOnline: number;
  devicesTotal: number;
  runningToday: number;
  queuedToday: number;
  /** Runs created today (UTC day start), any status. */
  todayRuns: number;
  unmatched7d: number;
  recentRuns: RunSummary[];
}

// --- Devices -------------------------------------------------------------------

export interface DeviceSummary {
  id: string;
  slug: string;
  name: string;
  hostname: string | null;
  platform: string | null;
  version: string | null;
  permissions: string[];
  canExecute: boolean;
  status: string;
  generation: number;
  maxConcurrent: number;
  connected: boolean;
  lastSeenAt: number | null;
  createdAt: number;
  runningCount: number;
  queuedCount: number;
}

export interface DevicesResponse {
  devices: DeviceSummary[];
}

/** One project known to a Paseo daemon, used as a cwd suggestion. */
export interface DeviceProject {
  id: string;
  name: string;
  rootPath: string;
}

export interface DeviceProjectsResponse {
  projects: DeviceProject[];
}

/** One selectable option (e.g. a thinking level) advertised by a daemon provider. */
export interface DeviceProviderSelectOption {
  id: string;
  label: string;
  description: string | null;
  isDefault: boolean;
}

export interface DeviceProviderModel {
  id: string;
  label: string;
  description: string | null;
  aliases: string[];
  isDefault: boolean;
  isSelectable: boolean;
  thinkingOptions: DeviceProviderSelectOption[];
  defaultThinkingOptionId: string | null;
}

export interface DeviceProviderMode {
  id: string;
  label: string;
  description: string | null;
}

/** One provider from a daemon's provider snapshot (bounded, metadata dropped). */
export interface DeviceProviderEntry {
  provider: string;
  label: string | null;
  description: string | null;
  status: "ready" | "loading" | "error" | "unavailable";
  enabled: boolean;
  error: string | null;
  models: DeviceProviderModel[];
  modes: DeviceProviderMode[];
  defaultModeId: string | null;
}

/**
 * GET /devices/:id/providers and POST /devices/:id/providers/refresh.
 * `available: false` means the daemon could not be asked (offline, legacy,
 * no providersSnapshot feature, timeout, or error) — the editor falls back
 * to free-text fields; it is never an HTTP error.
 */
export interface DeviceProvidersResponse {
  available: boolean;
  reason: "offline" | "unsupported" | "not_executable" | "timeout" | "error" | null;
  entries: DeviceProviderEntry[];
  generatedAt: string | null;
}

export interface DeviceProvidersRefreshRequest {
  cwd?: string;
}

export interface CreatePairingKeyRequest {
  execute: boolean;
}

/** One-time only: the sole response allowed to carry a pairing credential. */
export interface CreatePairingKeyResponse {
  key: string;
  expiresAt: number;
  command: string;
}

// --- Inbound webhooks ---------------------------------------------------------

/** Inbound webhook endpoint (never includes the secret hash or secret). */
export interface WebhookEndpoint {
  endpointId: string;
  projectId: string;
  repo: string | null;
  triggerName: string;
  enabled: boolean;
  /** True while the active config still declares this trigger as webhook.received. */
  triggerActive: boolean;
  url: string;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface WebhookTriggerCandidate {
  projectId: string;
  repo: string;
  triggerName: string;
  endpointId: string | null;
}

export interface WebhooksResponse {
  endpoints: WebhookEndpoint[];
  triggers: WebhookTriggerCandidate[];
}

export interface CreateWebhookEndpointRequest {
  projectId: string;
  triggerName: string;
}

/** The secret is returned exactly once, by create and rotate only. */
export interface WebhookSecretResponse {
  endpoint: WebhookEndpoint;
  secret: string;
}

export interface SetWebhookEnabledRequest {
  enabled: boolean;
}

export interface SetWebhookEnabledResponse {
  ok: true;
  endpoint: WebhookEndpoint;
}

export interface DeleteWebhookEndpointResponse {
  ok: true;
  endpointId: string;
}

export interface SetDeviceExecuteRequest {
  enabled: boolean;
}

export interface SetDeviceExecuteResponse {
  ok: true;
  deviceId: string;
  enabled: boolean;
}

export interface SetDeviceMaxConcurrentRequest {
  value: number;
}

export interface SetDeviceMaxConcurrentResponse {
  ok: true;
  deviceId: string;
  value: number;
}

export interface RenameDeviceRequest {
  slug: string;
}

export interface RenameDeviceResponse {
  ok: true;
  deviceId: string;
  slug: string;
}

export interface RevokeDeviceRequest {
  confirmSlug: string;
}

export interface RevokeDeviceResponse {
  ok: true;
  deviceId: string;
  slug: string;
}

export interface DeviceQueueResponse {
  deviceId: string;
  slug: string;
  queuedRuns: RunSummary[];
}

export interface CancelRunResponse {
  ok: true;
  runId: string;
}

export interface StopRunResponse {
  ok: true;
  runId: string;
}

// --- GitHub --------------------------------------------------------------------

export interface GithubInstallation {
  installationId: number;
  accountLogin: string;
  suspended: boolean;
  updatedAt: number;
  /** Granted GitHub App permissions from the last sync; null before the first permission sync. */
  permissions: Record<string, string> | null;
  /** Webhook event subscriptions from the last sync; null before the first event sync. */
  events: string[] | null;
}

export interface GithubRepository {
  installationId: number;
  repositoryId: number;
  fullName: string;
  enabled: boolean;
}

export interface GithubLastSync {
  ok: boolean;
  installations: number;
  repositories: number;
  at: number;
  error?: string;
}

export interface ReceiptSummary {
  id: string;
  deliveryId: string;
  eventName: string;
  action: string | null;
  repositoryFullName: string | null;
  senderLogin: string | null;
  status: string;
  dropReason: string | null;
  receivedAt: number;
}

export interface GithubResponse {
  webhookUrl: string;
  webhookConfigured: boolean;
  pepperConfigured: boolean;
  completionConfigured: boolean;
  installations: GithubInstallation[];
  repositories: GithubRepository[];
  lastSync: GithubLastSync | null;
  recentReceipts: ReceiptSummary[];
}

export interface SyncGithubResponse {
  ok: boolean;
  installations: number;
  repositories: number;
  error?: string;
}

export interface SetRepositoryEnabledRequest {
  enabled: boolean;
}

export interface SetRepositoryEnabledResponse {
  ok: true;
  installationId: number;
  repositoryId: number;
  enabled: boolean;
}

export interface ReplayReceiptResponse {
  ok: true;
  receiptId: string;
}

// --- Configs -------------------------------------------------------------------

export interface ConfigProjectSummary {
  id: string;
  repo: string;
  activeVersion: number | null;
  createdAt: number;
  updatedAt: number | null;
}

export interface ConfigListResponse {
  projects: ConfigProjectSummary[];
}

export interface RevisionSummary {
  version: number;
  author: string;
  note: string | null;
  baseVersion: number | null;
  createdAt: number;
}

export interface ConfigDetailResponse {
  project: ConfigProjectSummary;
  activeVersion: number | null;
  activeYaml: string | null;
  revisions: RevisionSummary[];
}

export interface RevisionDetailResponse {
  projectId: string;
  version: number;
  yaml: string;
  author: string;
  note: string | null;
  baseVersion: number | null;
  createdAt: number;
}

export interface DiffLine {
  op: " " | "+" | "-";
  line: string;
}

export interface ConfigDiffResponse {
  projectId: string;
  fromVersion: number;
  toVersion: number;
  lines: DiffLine[];
}

export interface ConfigValidateRequest {
  yaml: string;
}

export interface ConfigValidateResponse {
  ok: boolean;
  errors: ConfigIssue[];
  warnings: ConfigIssue[];
}

export interface ConfigSaveRequest {
  yaml: string;
  baseVersion: number | null;
  note?: string | null;
  projectId?: string;
}

export interface ConfigSaveResponse {
  ok: true;
  projectId: string;
  version: number;
  warnings: ConfigIssue[];
}

export interface ConfigConflict {
  currentVersion: number | null;
  currentYaml: string;
  diff: DiffLine[];
}

/**
 * 409 body for a stale `baseVersion` save (§3): the standard error envelope
 * plus a top-level `conflict` object, mirrored under `error.details`.
 */
export interface ConfigSaveConflictResponse {
  error: {
    code: string;
    message: string;
    details: { conflict: ConfigConflict };
  };
  conflict: ConfigConflict;
}

export interface ConfigActivateRequest {
  version: number;
}

export interface ConfigActivateResponse {
  ok: true;
  projectId: string;
  version: number;
  sourceVersion: number;
}

export interface ProjectScheduleItem {
  triggerName: string;
  start: string;
  timezone: string;
  rule: string;
  maxConcurrency: number;
  onlyIfChanged: string[];
  nextAt: number | null;
  exhausted: boolean;
  lastCheckedAt: number | null;
  lastResult: string | null;
  lastReason: string | null;
  lastWarning: string | null;
  lastRunId: string | null;
}

export interface ConfigSchedulesResponse {
  schedules: ProjectScheduleItem[];
}

export interface ConfigStarterResponse {
  yaml: string;
}

export interface ConfigGenerateRequest {
  description: string;
  /** Current editor YAML, used as the baseline/reference for generation. */
  currentYaml?: string;
  /** Existing project id (resolves repo and falls back to its active YAML). */
  projectId?: string;
}

export interface ConfigGenerateResponse {
  ok: true;
  yaml: string;
  explanation: string;
  model: string;
  attempts: number;
  warnings: ConfigIssue[];
  diff: DiffLine[];
}

// --- Prompt partials -------------------------------------------------------------

export interface PartialSummary {
  path: string;
  version: number;
  contentHash: string;
  updatedAt: number;
  updatedBy: string;
  bytes: number;
}

export interface PartialsResponse {
  partials: PartialSummary[];
  /** Present only with `?includeDeleted=1`. */
  deleted?: DeletedPartialSummary[];
}

export interface PartialDetail {
  path: string;
  version: number;
  content: string;
  contentHash: string;
  updatedAt: number;
  updatedBy: string;
}

export interface PartialDetailResponse {
  path: string;
  version: number;
  content: string;
  contentHash: string;
  updatedAt: number;
  updatedBy: string;
}

export interface PutPartialRequest {
  content: string;
  baseVersion: number | null;
  note?: string | null;
}

export interface PutPartialResponse {
  path: string;
  version: number;
  contentHash: string;
}

export interface DeletePartialRequest {
  baseVersion?: number | null;
}

export interface DeletePartialResponse {
  ok: true;
  path: string;
  deleted: true;
}

export interface PartialRevisionSummary {
  version: number;
  contentHash: string | null;
  createdAt: number | null;
  createdBy: string | null;
  deleted: boolean;
  bytes: number;
}

/** `GET …/partials/<path>?revisions` — newest first, content excluded. */
export interface PartialRevisionsResponse {
  revisions: PartialRevisionSummary[];
}

/** `GET …/partials/<path>?version=N` — one revision, content included. */
export interface PartialRevisionResponse {
  path: string;
  version: number;
  content: string | null;
  contentHash: string | null;
  createdAt: number | null;
  createdBy: string | null;
  deleted: boolean;
}

/** Currently-deleted partial (listed when `?includeDeleted=1`). */
export interface DeletedPartialSummary {
  path: string;
  /** The deletion revision's version. */
  version: number;
  contentHash: string | null;
  updatedAt: number | null;
  updatedBy: string | null;
  bytes: number;
  deleted: true;
}

export interface RestorePartialRequest {
  /** Revision version to restore. */
  version: number;
  /** Current version the restore is based on; null when currently deleted. */
  baseVersion: number | null;
  note?: string | null;
}

export interface RestorePartialResponse {
  path: string;
  /** The NEW version created by the restore. */
  version: number;
}

export interface PartialUsage {
  projectId: string;
  repo: string;
  trigger: string;
  step: string;
}

// --- Simulator -------------------------------------------------------------------

export interface SimulateRequest {
  eventName: string;
  payload: unknown;
  yaml?: string;
  callAi: boolean;
}

export interface SimulateResponse {
  result: unknown;
}

/** Paginated recent receipts (`GET /panel/api/receipts?cursor=`). */
export interface ReceiptsResponse {
  receipts: ReceiptSummary[];
  nextCursor: string | null;
}

export interface ReceiptDetailResponse {
  id: string;
  eventName: string;
  action: string | null;
  repositoryFullName: string | null;
  senderLogin: string | null;
  status: string;
  receivedAt: number;
  payload: unknown;
}

// --- Activity --------------------------------------------------------------------

export interface RunsResponse {
  runs: RunSummary[];
  nextCursor: string | null;
}

/** Distinct dropdown values for Activity filters (each list capped at 100). */
export interface RunFiltersResponse {
  triggers: string[];
  repos: string[];
  daemons: string[];
}

export interface RunDetail {
  id: string;
  receiptId: string;
  projectId: string;
  configVersion: number;
  triggerName: string;
  status: string;
  repoFullName: string;
  installationId: number;
  itemNumber: number | null;
  commentId: number | null;
  inputs: unknown;
  prompt: string;
  context: string;
  error: string | null;
  queuedNoticeSent: boolean;
  /** Epoch ms expected dispatch time while a debounce run is waiting; null otherwise. */
  debounceUntil: number | null;
  startupDeadlineAt: number | null;
  deadlineAt: number;
  /**
   * Timeline anchors derived server-side from executions/step_runs/run
   * rows (epoch ms, null until the stage really happens): dispatchedAt =
   * first execution row created, null while no execution exists (a
   * queued run whose device is offline is NOT dispatched — step_runs
   * alone never count); startedAt only when an execution actually
   * reached running; finishedAt = run.updated_at once the run is in a
   * terminal status.
   */
  dispatchedAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RoutingDecisionResponse {
  source: string;
  environment: string;
  daemonSlug: string;
  confidence: number | null;
  reason: string | null;
  model: string | null;
  createdAt: number;
}

/**
 * Whitelisted agent selection fields from a step config or launch intent.
 * Never carries free-form `options` or any execution env values.
 */
export interface AgentSelection {
  provider: string | null;
  model: string | null;
  mode: string | null;
  thinkingOptionId: string | null;
}

/**
 * Where a run came from: the GitHub item in `trigger_runs.context` plus
 * receipt event metadata. All selected fields are already panel-safe.
 */
export interface RunTriggerInfo {
  eventName: string | null;
  action: string | null;
  senderLogin: string | null;
  receivedAt: number | null;
  itemType: "issue" | "pull_request" | null;
  itemNumber: number | null;
  title: string | null;
  url: string | null;
  actor: string | null;
  labels: string[];
  headSha: string | null;
  isPullRequest: boolean;
}

export interface StepRunSummary {
  id: string;
  ordinal: number;
  stepId: string;
  executionId: string;
  status: string;
  /** Skip/failure reason code (for example condition_false); null when none. */
  reason: string | null;
  /** Agent/provider/model configured for this step (from the run's config revision). */
  agent: AgentSelection | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * The exact prompt text actually sent for one execution (issue #35):
 * - sent: stored at first send; concatenation is prefix + step + suffix,
 *   byte-identical to the daemon frame's `text`.
 * - not_sent: `_promptSent` is not true; composed text is never exposed.
 * - no_record: `_promptSent` is true but no valid stored record exists
 *   (execution from before migration v19); never regenerated.
 */
export type ExecutionSentPrompt =
  | { status: "sent"; prefix: string; step: string; suffix: string }
  | { status: "not_sent" }
  | { status: "no_record" };

export interface ExecutionSummary {
  id: string;
  status: string;
  daemonId: string;
  agentId: string | null;
  workspaceId: string | null;
  /** Agent actually dispatched (whitelisted from launch_intent; null if never sent). */
  agent: AgentSelection | null;
  startupDeadlineAt: number | null;
  idleDeadlineAt: number | null;
  hardDeadlineAt: number;
  lastActivityAt: number | null;
  summary: string | null;
  /** Structured step output validated against the frozen schema (parsed JSON); null when none. */
  output: unknown;
  error: string | null;
  /** Prompt parts actually sent (or not_sent / no_record); never launch_intent secrets. */
  sentPrompt: ExecutionSentPrompt;
  /**
   * Paseo agent deep link built from the execution daemon's `machine_id`
   * and `agent_id`; null when the daemon/ids are missing or unsafe.
   */
  paseoLink: string | null;
  /** Strict boolean read from `launch_intent.autoArchive` (non-boolean → false). */
  autoArchive: boolean;
  /** Strict boolean read from `launch_intent.background` (non-boolean → false). */
  background: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface RunDetailResponse {
  run: RunDetail;
  trigger: RunTriggerInfo;
  routing: RoutingDecisionResponse | null;
  stepRuns: StepRunSummary[];
  executions: ExecutionSummary[];
}

// --- Inbox -------------------------------------------------------------------------

export interface InboxItem {
  id: string;
  eventName: string;
  action: string | null;
  repositoryFullName: string | null;
  senderLogin: string | null;
  dropReason: string | null;
  receivedAt: number;
  processedAt: number | null;
}

export interface InboxResponse {
  receipts: InboxItem[];
  nextCursor: string | null;
}

// --- System --------------------------------------------------------------------------

export interface ChecklistItem {
  label: string;
  ok: boolean;
  detail: string;
}

export interface SystemResponse {
  checklist: ChecklistItem[];
  lastSync: GithubLastSync | null;
  counts: Record<string, number>;
}

export interface AuditItem {
  id: number;
  at: number;
  actor: string;
  action: string;
  target: string | null;
  detail: unknown;
}

export interface AuditResponse {
  audit: AuditItem[];
  nextCursor: string | null;
}
