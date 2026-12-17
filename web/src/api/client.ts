import type {
  ApiErrorBody,
  ApiKeysResponse,
  AuditResponse,
  CancelRunResponse,
  ChangePasswordRequest,
  ChangePasswordResponse,
  ConfigActivateRequest,
  ConfigActivateResponse,
  ConfigDetailResponse,
  ConfigDiffResponse,
  ConfigSchedulesResponse,
  ConfigGenerateRequest,
  ConfigGenerateResponse,
  ConfigListResponse,
  ConfigSaveConflictResponse,
  ConfigSaveRequest,
  ConfigSaveResponse,
  ConfigStarterResponse,
  ConfigValidateRequest,
  ConfigValidateResponse,
  CreateApiKeyRequest,
  CreateApiKeyResponse,
  CreatePairingKeyRequest,
  CreatePairingKeyResponse,
  CreateWebhookEndpointRequest,
  DeleteWebhookEndpointResponse,
  DeviceProjectsResponse,
  DeviceProvidersResponse,
  DeviceQueueResponse,
  DeletePartialResponse,
  DevicesResponse,
  GithubResponse,
  InboxResponse,
  LoginRequest,
  LoginResponse,
  LogoutResponse,
  MeResponse,
  MfaRequest,
  MfaResponse,
  OverviewResponse,
  PartialDetailResponse,
  PartialRevisionResponse,
  PartialRevisionsResponse,
  PartialsResponse,
  PutPartialRequest,
  PutPartialResponse,
  RestorePartialRequest,
  RestorePartialResponse,
  ReceiptDetailResponse,
  ReceiptsResponse,
  RegenerateRecoveryCodesRequest,
  RegenerateRecoveryCodesResponse,
  RenameDeviceResponse,
  ReplayReceiptResponse,
  RevisionDetailResponse,
  RevokeApiKeyResponse,
  RevokeOtherSessionsResponse,
  RevokeSessionResponse,
  RunDetailResponse,
  RunFiltersResponse,
  RunsResponse,
  SessionsResponse,
  SetupFinishRequest,
  SetupFinishResponse,
  SetupStartRequest,
  SetupStartResponse,
  SetDeviceExecuteResponse,
  SetDeviceMaxConcurrentResponse,
  SetRepositoryEnabledResponse,
  SetWebhookEnabledRequest,
  SetWebhookEnabledResponse,
  StopRunResponse,
  SimulateRequest,
  SimulateResponse,
  SyncGithubResponse,
  SystemResponse,
  TotpResetConfirmRequest,
  TotpResetConfirmResponse,
  TotpResetStartRequest,
  TotpResetStartResponse,
  UpdateLocaleRequest,
  UpdateLocaleResponse,
  WebhookSecretResponse,
  WebhooksResponse,
} from "../../../src/panel/api/types";
import { validateReturnPath } from "../auth/returnPath";

// Typed fetch wrapper for /panel/api/* (docs/panel-spa-plan.md §2/§3 and
// docs/auth-plan.md §5). Same-origin credentials; mutations are JSON with
// the x-forge-csrf header. A session 401 (code `unauthorized`) hands off to
// the registered unauthorized handler, which routes to the login page (no
// page reload, no loop — see web/src/auth/AuthGate.tsx). Credential 401s
// (`invalid_credentials`: wrong password/TOTP/recovery code on an otherwise
// valid flow) surface the server's generic message without navigating.
// Errors surface as ApiError carrying the server code/message/details and,
// for 429s, the Retry-After delay. The client keeps nothing in browser
// storage and never logs response bodies.

/** Panel device-approval lookup result (POST /panel/api/device/lookup). */
export interface DeviceLookupResponse {
  clientName: string;
  scopes: string[];
  clientIp: string | null;
  createdAt: number;
  expiresAt: number;
}

export interface DeviceApproveResponse {
  ok: true;
}

export interface DeviceDenyResponse {
  ok: true;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  readonly body: unknown;
  /** Seconds from the Retry-After header (429 rate limit / lockout). */
  readonly retryAfterSeconds?: number;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown,
    body?: unknown,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.body = body;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface ApiClientOptions {
  fetchFn?: typeof fetch;
  onUnauthorized?: () => void;
  baseUrl?: string;
}

type QueryValue = string | number | undefined | null;

function seg(value: string | number): string {
  return encodeURIComponent(String(value));
}

function buildQuery(params: Record<string, QueryValue>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

/** Download URL for a config export (served as a YAML attachment). */
export function configExportUrl(projectId: string, version?: number): string {
  const base = `/panel/api/configs/${seg(projectId)}/export`;
  return version === undefined ? base : `${base}?version=${version}`;
}

/**
 * Handler registered by the auth gate (App mount). Invoked on a session
 * 401 instead of reloading the page. Null outside the mounted app
 * (unit tests, detached pages): the fallback navigates to /panel/login.
 */
let registeredUnauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  registeredUnauthorizedHandler = handler;
}

/** Registered by I18nProvider so server-generated human content can resolve the current locale. */
let registeredLocaleProvider: (() => string) | null = null;

export function setLocaleHeaderProvider(provider: (() => string) | null): void {
  registeredLocaleProvider = provider;
}

function localeHeaderValue(): string | null {
  const value = registeredLocaleProvider?.();
  return typeof value === "string" && /^[A-Za-z0-9-]{1,32}$/u.test(value) ? value : null;
}

function defaultOnUnauthorized(): void {
  if (registeredUnauthorizedHandler !== null) {
    registeredUnauthorizedHandler();
    return;
  }
  try {
    const current = `${window.location.pathname}${window.location.search}`;
    const next = validateReturnPath(current);
    window.location.href =
      next === null ? "/panel/login" : `/panel/login?next=${encodeURIComponent(next)}`;
  } catch {
    // Navigation unavailable (e.g. detached document); the ApiError still throws.
  }
}

function retryAfterSecondsOf(response: Response): number | undefined {
  try {
    const headers = (response as { headers?: { get?: (name: string) => string | null } }).headers;
    const raw = typeof headers?.get === "function" ? headers.get("retry-after") : null;
    if (raw === null || raw === undefined || raw === "") return undefined;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseErrorEnvelope(status: number, data: unknown, retryAfterSeconds?: number): ApiError {
  if (data !== null && typeof data === "object" && "error" in data) {
    const body = data as ApiErrorBody;
    const err = body.error;
    if (err !== null && typeof err === "object") {
      const code = typeof err.code === "string" ? err.code : `http_${status}`;
      const message = typeof err.message === "string" ? err.message : "request failed";
      return new ApiError(status, code, message, err.details, data, retryAfterSeconds);
    }
    // Plain-string errors (`{ "error": "not_found" }`) carry the code directly.
    if (typeof err === "string" && err !== "") {
      return new ApiError(status, err, err, undefined, data, retryAfterSeconds);
    }
  }
  return new ApiError(
    status,
    `http_${status}`,
    "request failed",
    undefined,
    data,
    retryAfterSeconds,
  );
}

/** Server error code from a parsed body, when it is an error envelope. */
function errorCodeOf(data: unknown): string | null {
  if (data !== null && typeof data === "object" && "error" in data) {
    const err = (data as ApiErrorBody).error;
    if (err !== null && typeof err === "object" && typeof err.code === "string") return err.code;
    if (typeof err === "string" && err !== "") return err;
  }
  return null;
}

export function isConflictError(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 409;
}

/**
 * Extract the 409 config-save conflict payload, whether it arrived under
 * error.details.conflict (the documented shape) or as a top-level field.
 */
export function conflictFromError(
  error: ApiError,
): ConfigSaveConflictResponse["conflict"] | undefined {
  const details = error.details;
  if (details !== null && typeof details === "object" && "conflict" in details) {
    return (details as { conflict: ConfigSaveConflictResponse["conflict"] }).conflict;
  }
  const body = error.body;
  if (body !== null && typeof body === "object" && "conflict" in body) {
    return (body as { conflict: ConfigSaveConflictResponse["conflict"] }).conflict;
  }
  return undefined;
}

export function createApiClient(options: ApiClientOptions = {}) {
  const baseUrl = (options.baseUrl ?? "/panel/api").replace(/\/+$/, "");
  const onUnauthorized = options.onUnauthorized ?? defaultOnUnauthorized;
  const doFetch =
    options.fetchFn ??
    ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));

  async function parseBody(response: Response): Promise<unknown> {
    try {
      const text = await response.text();
      if (text.trim() === "") return null;
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }

  async function request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { suppressUnauthorized?: boolean } = {},
  ): Promise<T> {
    const mutating = method !== "GET" && method !== "HEAD";
    const headers: Record<string, string> = { accept: "application/json" };
    const locale = localeHeaderValue();
    if (locale !== null) headers["x-forge-locale"] = locale;
    const init: RequestInit = {
      method,
      credentials: "same-origin",
      headers,
    };
    if (mutating) {
      headers["content-type"] = "application/json";
      headers["x-forge-csrf"] = "1";
      init.body = JSON.stringify(body ?? {});
    }

    let response: Response;
    try {
      response = await doFetch(`${baseUrl}${path}`, init);
    } catch (error) {
      const message = error instanceof Error ? error.message : "network error";
      throw new ApiError(0, "network_error", message);
    }

    const retryAfterSeconds = retryAfterSecondsOf(response);
    const data = await parseBody(response);

    if (response.status === 401) {
      const code = errorCodeOf(data);
      // Credential failures (wrong password/code on the login, MFA, setup
      // and account-security flows) stay on the page with the server's
      // generic message. Everything else is a session expiry: hand off to
      // the auth gate, which routes to /panel/login (never a reload loop).
      if (
        options.suppressUnauthorized === true ||
        code === "invalid_credentials" ||
        code === "invalid_totp"
      ) {
        throw parseErrorEnvelope(401, data, retryAfterSeconds);
      }
      onUnauthorized();
      const parsed = parseErrorEnvelope(401, data, retryAfterSeconds);
      throw new ApiError(
        401,
        parsed.code === "http_401" ? "unauthorized" : parsed.code,
        parsed.code === "http_401" ? "authentication required" : parsed.message,
        parsed.details,
        parsed.body,
        retryAfterSeconds,
      );
    }

    if (!response.ok) throw parseErrorEnvelope(response.status, data, retryAfterSeconds);
    return data as T;
  }

  const get = <T>(path: string): Promise<T> => request<T>("GET", path);
  const post = <T>(path: string, body: unknown = {}, suppressUnauthorized = false): Promise<T> =>
    request<T>("POST", path, body, { suppressUnauthorized });

  /**
   * Session probe for the auth gate: `GET /panel/api/auth/me` answers 401
   * with a `{username: null, setupRequired}` body (not an error envelope),
   * so this never invokes the unauthorized handler and never throws on 401.
   */
  async function authMe(): Promise<{ status: number; body: MeResponse }> {
    let response: Response;
    const headers: Record<string, string> = { accept: "application/json" };
    const locale = localeHeaderValue();
    if (locale !== null) headers["x-forge-locale"] = locale;
    try {
      response = await doFetch(`${baseUrl}/auth/me`, {
        method: "GET",
        credentials: "same-origin",
        headers,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "network error";
      throw new ApiError(0, "network_error", message);
    }
    const data = await parseBody(response);
    if (response.status !== 401 && !response.ok) {
      throw parseErrorEnvelope(response.status, data, retryAfterSecondsOf(response));
    }
    const fallbackI18n: MeResponse["i18n"] = {
      panelPreference: "system",
      resolvedPanelLocale: "en",
      githubLocale: "en",
      availableLocales: ["en", "zh-CN"],
    };
    const body =
      data !== null && typeof data === "object"
        ? (data as MeResponse)
        : { username: null, setupRequired: false, i18n: fallbackI18n };
    return { status: response.status, body };
  }

  return {
    me: (): Promise<MeResponse> => get("/me"),
    authMe,
    setupStart: (body: SetupStartRequest): Promise<SetupStartResponse> =>
      post("/auth/setup/start", body, true),
    setupFinish: (body: SetupFinishRequest): Promise<SetupFinishResponse> =>
      post("/auth/setup/finish", body, true),
    login: (body: LoginRequest): Promise<LoginResponse> => post("/auth/login", body, true),
    mfa: (body: MfaRequest): Promise<MfaResponse> => post("/auth/mfa", body, true),
    logout: (): Promise<LogoutResponse> => post("/auth/logout", {}),

    sessions: (): Promise<SessionsResponse> => get("/account/sessions"),
    revokeSession: (sessionId: string): Promise<RevokeSessionResponse> =>
      post(`/account/sessions/${seg(sessionId)}/revoke`, {}),
    revokeOtherSessions: (): Promise<RevokeOtherSessionsResponse> =>
      post("/account/sessions/revoke-others", {}),
    updateLocale: (body: UpdateLocaleRequest): Promise<UpdateLocaleResponse> =>
      post("/account/locale", body),
    changePassword: (body: ChangePasswordRequest): Promise<ChangePasswordResponse> =>
      post("/account/password", body),
    regenerateRecoveryCodes: (
      body: RegenerateRecoveryCodesRequest,
    ): Promise<RegenerateRecoveryCodesResponse> => post("/account/recovery-codes/regenerate", body),
    startTotpReset: (body: TotpResetStartRequest): Promise<TotpResetStartResponse> =>
      post("/account/totp/reset/start", body),
    confirmTotpReset: (body: TotpResetConfirmRequest): Promise<TotpResetConfirmResponse> =>
      post("/account/totp/reset/confirm", body),
    apiKeys: (): Promise<ApiKeysResponse> => get("/account/api-keys"),
    createApiKey: (body: CreateApiKeyRequest): Promise<CreateApiKeyResponse> =>
      post("/account/api-keys", body),
    revokeApiKey: (apiKeyId: string): Promise<RevokeApiKeyResponse> =>
      post(`/account/api-keys/${seg(apiKeyId)}/revoke`, {}),

    lookupDevice: (userCode: string): Promise<DeviceLookupResponse> =>
      post("/device/lookup", { userCode }),
    approveDevice: (
      userCode: string,
      totpCode: string,
      expiresInSeconds?: number,
    ): Promise<DeviceApproveResponse> =>
      post(
        "/device/approve",
        expiresInSeconds === undefined
          ? { userCode, totpCode }
          : { userCode, totpCode, expiresInSeconds },
      ),
    denyDevice: (userCode: string): Promise<DeviceDenyResponse> =>
      post("/device/deny", { userCode }),

    overview: (): Promise<OverviewResponse> => get("/overview"),

    devices: (): Promise<DevicesResponse> => get("/devices"),
    createPairingKey: (body: CreatePairingKeyRequest): Promise<CreatePairingKeyResponse> =>
      post("/devices/pairing-keys", body),
    setDeviceExecute: (deviceId: string, enabled: boolean): Promise<SetDeviceExecuteResponse> =>
      post(`/devices/${seg(deviceId)}/execute`, { enabled }),
    setDeviceMaxConcurrent: (
      deviceId: string,
      value: number,
    ): Promise<SetDeviceMaxConcurrentResponse> =>
      post(`/devices/${seg(deviceId)}/max-concurrent`, { value }),
    renameDevice: (deviceId: string, slug: string): Promise<RenameDeviceResponse> =>
      post(`/devices/${seg(deviceId)}/rename`, { slug }),
    revokeDevice: (
      deviceId: string,
      confirmSlug: string,
    ): Promise<{ ok: true; deviceId: string; slug: string }> =>
      post(`/devices/${seg(deviceId)}/revoke`, { confirmSlug }),
    deviceQueue: (deviceId: string): Promise<DeviceQueueResponse> =>
      get(`/devices/${seg(deviceId)}/queue`),
    deviceProjects: (deviceId: string): Promise<DeviceProjectsResponse> =>
      get(`/devices/${seg(deviceId)}/projects`),
    deviceProviders: (deviceId: string, cwd?: string): Promise<DeviceProvidersResponse> =>
      get(
        `/devices/${seg(deviceId)}/providers${
          cwd !== undefined && cwd !== "" ? `?cwd=${encodeURIComponent(cwd)}` : ""
        }`,
      ),
    refreshDeviceProviders: (deviceId: string, cwd?: string): Promise<DeviceProvidersResponse> =>
      post(
        `/devices/${seg(deviceId)}/providers/refresh`,
        cwd !== undefined && cwd !== "" ? { cwd } : {},
      ),
    cancelRun: (runId: string): Promise<CancelRunResponse> =>
      post(`/runs/${seg(runId)}/cancel`, {}),
    stopRun: (runId: string): Promise<StopRunResponse> => post(`/runs/${seg(runId)}/stop`, {}),

    github: (): Promise<GithubResponse> => get("/github"),
    syncGithub: (): Promise<SyncGithubResponse> => post("/github/sync", {}),
    setRepositoryEnabled: (
      installationId: number,
      repositoryId: number,
      enabled: boolean,
    ): Promise<SetRepositoryEnabledResponse> =>
      post(`/github/repositories/${installationId}/${repositoryId}/enabled`, { enabled }),
    replayReceipt: (receiptId: string): Promise<ReplayReceiptResponse> =>
      post(`/receipts/${seg(receiptId)}/replay`, {}),

    webhooks: (): Promise<WebhooksResponse> => get("/webhooks"),
    createWebhook: (projectId: string, triggerName: string): Promise<WebhookSecretResponse> => {
      const body: CreateWebhookEndpointRequest = { projectId, triggerName };
      return post("/webhooks", body);
    },
    rotateWebhook: (endpointId: string): Promise<WebhookSecretResponse> =>
      post(`/webhooks/${seg(endpointId)}/rotate`, {}),
    setWebhookEnabled: (
      endpointId: string,
      enabled: boolean,
    ): Promise<SetWebhookEnabledResponse> => {
      const body: SetWebhookEnabledRequest = { enabled };
      return post(`/webhooks/${seg(endpointId)}/enabled`, body);
    },
    deleteWebhook: (endpointId: string): Promise<DeleteWebhookEndpointResponse> =>
      request<DeleteWebhookEndpointResponse>("DELETE", `/webhooks/${seg(endpointId)}`, {}),

    configs: (): Promise<ConfigListResponse> => get("/configs"),
    config: (projectId: string): Promise<ConfigDetailResponse> => get(`/configs/${seg(projectId)}`),
    configRevision: (projectId: string, version: number): Promise<RevisionDetailResponse> =>
      get(`/configs/${seg(projectId)}/revisions/${version}`),
    configDiff: (projectId: string, from: number, to?: number): Promise<ConfigDiffResponse> =>
      get(`/configs/${seg(projectId)}/diff${buildQuery({ from, to })}`),
    configSchedules: (projectId: string): Promise<ConfigSchedulesResponse> =>
      get(`/configs/${seg(projectId)}/schedules`),
    validateConfig: (yaml: string): Promise<ConfigValidateResponse> => {
      const body: ConfigValidateRequest = { yaml };
      return post("/configs/validate", body);
    },
    generateConfig: (body: ConfigGenerateRequest): Promise<ConfigGenerateResponse> =>
      post("/configs/generate", body),
    saveConfig: (body: ConfigSaveRequest): Promise<ConfigSaveResponse> =>
      post("/configs/save", body),
    activateConfig: (projectId: string, version: number): Promise<ConfigActivateResponse> => {
      const body: ConfigActivateRequest = { version };
      return post(`/configs/${seg(projectId)}/activate`, body);
    },
    starter: (): Promise<ConfigStarterResponse> => get("/configs/starter"),

    partials: (options: { includeDeleted?: boolean } = {}): Promise<PartialsResponse> =>
      get(
        `/partials${buildQuery({ includeDeleted: options.includeDeleted === true ? "1" : undefined })}`,
      ),
    // The path travels as one segment (encodeURIComponent escapes "/").
    // Revision views are query selectors (?revisions / ?version=N /
    // ?restore) on that segment, so paths containing "revisions" stay
    // unambiguous (same scheme as /api/v1).
    partial: (path: string): Promise<PartialDetailResponse> => get(`/partials/${seg(path)}`),
    partialRevisions: (path: string): Promise<PartialRevisionsResponse> =>
      get(`/partials/${seg(path)}?revisions`),
    partialRevision: (path: string, version: number): Promise<PartialRevisionResponse> =>
      get(`/partials/${seg(path)}?version=${version}`),
    restorePartial: (path: string, body: RestorePartialRequest): Promise<RestorePartialResponse> =>
      post(`/partials/${seg(path)}?restore`, body),
    putPartial: (path: string, body: PutPartialRequest): Promise<PutPartialResponse> =>
      request<PutPartialResponse>("PUT", `/partials/${seg(path)}`, body),
    deletePartial: (path: string, baseVersion?: number | null): Promise<DeletePartialResponse> =>
      request<DeletePartialResponse>("DELETE", `/partials/${seg(path)}`, {
        baseVersion: baseVersion ?? null,
      }),

    simulate: (body: SimulateRequest): Promise<SimulateResponse> => post("/simulate", body),
    receipts: (params: { cursor?: string; limit?: number } = {}): Promise<ReceiptsResponse> =>
      get(`/receipts${buildQuery(params)}`),
    receipt: (receiptId: string): Promise<ReceiptDetailResponse> =>
      get(`/receipts/${seg(receiptId)}`),

    runs: (
      params: {
        status?: string;
        repo?: string;
        range?: string;
        from?: number;
        to?: number;
        trigger?: string;
        daemon?: string;
        event?: string;
        reason?: string;
        q?: string;
        cursor?: string;
        limit?: number;
      } = {},
    ): Promise<RunsResponse> => get(`/runs${buildQuery(params)}`),
    runsFilters: (): Promise<RunFiltersResponse> => get("/runs/filters"),
    run: (runId: string): Promise<RunDetailResponse> => get(`/runs/${seg(runId)}`),

    inbox: (params: { cursor?: string; limit?: number } = {}): Promise<InboxResponse> =>
      get(`/inbox${buildQuery(params)}`),

    system: (): Promise<SystemResponse> => get("/system"),
    audit: (
      params: { action?: string; cursor?: string; limit?: number } = {},
    ): Promise<AuditResponse> => get(`/audit${buildQuery(params)}`),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

/** Shared singleton client used by every page. */
export const api: ApiClient = createApiClient();
