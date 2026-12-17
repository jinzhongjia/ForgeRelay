import type { HubContext } from "../hub/context";
import type { ConfigGenerationInput, ConfigGenerationResult } from "../ai/config-generator";

// Panel <-> hub/daemon boundary (task T6a). T4 (src/hub/) and T5
// (src/daemons/ + src/executions/) run in parallel and do not exist yet, so
// the panel talks to them only through this interface. Everything else the
// panel reads straight from the SQL tables (src/db/schema.ts).

/** Result of a GitHub sync (Fix 4): counts on success, sanitized error otherwise. */
export interface GitHubSyncResult {
  ok: boolean;
  installations: number;
  repositories: number;
  error?: string;
}

export interface PanelServices {
  /**
   * Create a pairing code. `permissions` is the panel-approved permission
   * set stored with the token (F10; default ["hub.execute"]).
   */
  createEnrollmentToken(options?: {
    permissions?: string[];
  }): Promise<{ token: string; expiresAt: number }>;
  /**
   * Create a one-time pairing key for the real CLI flow
   * (`paseo hub connect --api-key <key>`). Exchanged at
   * POST /api/v1/daemons/enrollment-tokens for an enrollment token
   * carrying the same approved permissions (Fix 1).
   */
  createPairingKey(options?: {
    permissions?: string[];
  }): Promise<{ token: string; expiresAt: number }>;
  /** Rename a daemon slug (validated + unique checked by the implementation); undefined when missing/conflicting. */
  renameDaemon(daemonId: string, slug: string, actor: string): Promise<unknown>;
  revokeDaemon(daemonId: string, actor: string): Promise<void>;
  setDaemonExecute(daemonId: string, enabled: boolean, actor: string): Promise<void>;
  setDaemonMaxConcurrent(daemonId: string, n: number, actor: string): Promise<void>;
  cancelQueuedRun(runId: string, actor: string): Promise<void>;
  /** Stop a running run/execution (issue #25); false when missing/already terminal. */
  stopRun(runId: string, actor: string): Promise<boolean>;
  replayReceipt(receiptId: string): Promise<void>;
  simulate(input: {
    eventName: string;
    payload: unknown;
    yaml?: string;
    callAi: boolean;
  }): Promise<unknown>;
  isConnected(daemonId: string): boolean;
  /** Sync GitHub installations/repositories now (Fix 2; never throws). */
  syncGitHub(): Promise<GitHubSyncResult>;
  /** Per-repository enable switch; audited by the implementation. */
  setRepositoryEnabled(
    installationId: number,
    repositoryId: number,
    enabled: boolean,
    actor: string,
  ): Promise<void>;
  /** Generate a draft config with Workers AI (never saves it). */
  generateConfig(input: ConfigGenerationInput): Promise<ConfigGenerationResult>;
}

/** Minimal fetch shape kept for PanelDeps compatibility (no current use). */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Workers Static Assets binding shape (env.ASSETS): serves files from
 * web/dist. The panel handler calls it only for /panel paths; the SPA
 * shell and hashed assets are public (they contain no data — every data
 * endpoint under /panel/api/* requires a session, docs/auth-plan.md §5).
 */
export interface AssetsFetcher {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

/**
 * Worker env vars the panel reads. Secret *values* never belong here for the
 * panel: only boolean "is it set" flags may be passed in (see PanelDeps).
 * The one exception is `setupToken` on PanelDeps itself — the optional
 * SETUP_TOKEN secret value, which the first-time-setup and break-glass
 * handlers must compare against (docs/auth-plan.md §4); it is never
 * logged, audited or returned.
 */
export interface PanelEnv {
  // Optional boolean-only secret presence flags some workers may inject.
  WEBHOOK_SECRET_SET?: string | boolean;
  PEPPER_SET?: string | boolean;
  COMPLETION_SECRET_SET?: string | boolean;
  SETUP_TOKEN_SET?: string | boolean;
  [key: string]: string | boolean | undefined;
}

/** Boolean-only secret presence (never the secret values themselves). */
export interface PanelSecretFlags {
  webhookSecretSet: boolean;
  pepperSet: boolean;
  completionSecretSet: boolean;
  appIdSet?: boolean;
  appPrivateKeySet?: boolean;
  /** SETUP_TOKEN secret is present (setup-token value itself never appears). */
  setupTokenSet?: boolean;
}

/** Dependencies handed to handlePanel (router.ts). */
export interface PanelDeps {
  ctx: HubContext;
  services: PanelServices;
  env: PanelEnv;
  /**
   * The optional SETUP_TOKEN secret value (docs/auth-plan.md §4). Empty or
   * undefined disables first-time setup and the break-glass reset. This is
   * the only secret value the panel layer receives; handlers must never
   * log, audit or return it.
   */
  setupToken?: string;
  setupTokenSet?: boolean;
  /**
   * PBKDF2 iteration override for new password hashes. Production never
   * sets this (the Workers cap of 100,000 applies); tests inject a small
   * count so the auth suite stays fast (AGENTS.md rule 5).
   */
  passwordIterations?: number;
  /** Static-assets binding for the SPA shell/assets; undefined disables serving (404). */
  assets?: AssetsFetcher;
  fetch?: FetchLike;
  /** Alias for `fetch`, accepted for convenience. */
  fetchFn?: FetchLike;
  /**
   * Boolean-only secret presence flags. When a flag is given here it wins
   * over the (in Worker deployments, indirectly derived) ctx.secrets check.
   */
  secrets?: Partial<PanelSecretFlags>;
  webhookSecretSet?: boolean;
  pepperSet?: boolean;
  completionSecretSet?: boolean;
}

// The server-rendered page context/result types that lived here were
// removed with the HTML panel (P3): the SPA talks to /panel/api/* only,
// and every API handler builds its own PanelApiContext (api/http.ts) and
// audits its own writes with the authenticated session username (or
// `apikey:<prefix>` for debug API-key calls, docs/auth-plan.md §5).
