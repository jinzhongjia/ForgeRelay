import type { HubContext } from "../hub/context";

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
  replayReceipt(receiptId: string): Promise<void>;
  simulate(input: { eventName: string; payload: unknown; yaml?: string; callAi: boolean }): Promise<unknown>;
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
}

/** Minimal fetch shape: the JWKS fetch in auth.ts is the panel's only use. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Worker env vars the panel reads. Secret *values* never belong here for the
 * panel: only boolean "is it set" flags may be passed in (see PanelDeps).
 */
export interface PanelEnv {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  DEV_ALLOW_UNAUTHENTICATED?: string;
  // Optional boolean-only secret presence flags some workers may inject.
  WEBHOOK_SECRET_SET?: string | boolean;
  PEPPER_SET?: string | boolean;
  COMPLETION_SECRET_SET?: string | boolean;
  [key: string]: string | boolean | undefined;
}

/** Boolean-only secret presence (never the secret values themselves). */
export interface PanelSecretFlags {
  webhookSecretSet: boolean;
  pepperSet: boolean;
  completionSecretSet: boolean;
  appIdSet?: boolean;
  appPrivateKeySet?: boolean;
}

/** Dependencies handed to handlePanel (router.ts). */
export interface PanelDeps {
  ctx: HubContext;
  services: PanelServices;
  env: PanelEnv;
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

/** Everything a page handler needs for one request. */
export interface PanelPageContext {
  ctx: HubContext;
  services: PanelServices;
  env: PanelEnv;
  fetchFn?: FetchLike;
  email: string;
  secretFlags: PanelSecretFlags;
  url: URL;
  /** Parsed form body for POST requests; null for GET. */
  form: FormData | null;
}

/**
 * A page handler result. `audit` is written by the router after the handler
 * runs (actor = the authenticated email). Config save/activate leave it null
 * because src/config/store.ts already writes its audit row with the author.
 */
export interface PanelHandlerResult {
  response: Response;
  audit?: {
    action: string;
    target?: string | null;
    detail?: Record<string, unknown> | string | null;
  } | null;
}

export function panelResult(response: Response, audit?: PanelHandlerResult["audit"]): PanelHandlerResult {
  return audit === undefined ? { response } : { response, audit };
}
