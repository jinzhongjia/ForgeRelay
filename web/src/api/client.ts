import type {
  ApiErrorBody,
  AuditResponse,
  CancelRunResponse,
  ConfigActivateRequest,
  ConfigActivateResponse,
  ConfigDetailResponse,
  ConfigDiffResponse,
  ConfigListResponse,
  ConfigSaveConflictResponse,
  ConfigSaveRequest,
  ConfigSaveResponse,
  ConfigStarterResponse,
  ConfigValidateRequest,
  ConfigValidateResponse,
  CreatePairingKeyRequest,
  CreatePairingKeyResponse,
  DeviceQueueResponse,
  DevicesResponse,
  GithubResponse,
  InboxResponse,
  MeResponse,
  OverviewResponse,
  ReceiptDetailResponse,
  ReceiptsResponse,
  RenameDeviceResponse,
  ReplayReceiptResponse,
  RevisionDetailResponse,
  RunDetailResponse,
  RunsResponse,
  SetDeviceExecuteResponse,
  SetDeviceMaxConcurrentResponse,
  SetRepositoryEnabledResponse,
  SimulateRequest,
  SimulateResponse,
  SyncGithubResponse,
  SystemResponse,
} from "../../../src/panel/api/types";

// Typed fetch wrapper for /panel/api/* (docs/panel-spa-plan.md §2/§3).
// Same-origin credentials; mutations are JSON with the x-forge-csrf header;
// a 401 reloads the page so Cloudflare Access can re-authenticate. Errors
// surface as ApiError carrying the server code/message/details. The client
// keeps nothing in browser storage and never logs response bodies.

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  readonly body: unknown;

  constructor(status: number, code: string, message: string, details?: unknown, body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.body = body;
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

function defaultOnUnauthorized(): void {
  try {
    window.location.reload();
  } catch {
    // Navigation unavailable (e.g. detached document); the ApiError still throws.
  }
}

function parseErrorEnvelope(status: number, data: unknown): ApiError {
  if (data !== null && typeof data === "object" && "error" in data) {
    const body = data as ApiErrorBody;
    const err = body.error;
    if (err !== null && typeof err === "object") {
      const code = typeof err.code === "string" ? err.code : `http_${status}`;
      const message = typeof err.message === "string" ? err.message : "request failed";
      return new ApiError(status, code, message, err.details, data);
    }
  }
  return new ApiError(status, `http_${status}`, "request failed", undefined, data);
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

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const mutating = method !== "GET" && method !== "HEAD";
    const headers: Record<string, string> = { accept: "application/json" };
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

    if (response.status === 401) {
      onUnauthorized();
      throw new ApiError(401, "unauthorized", "authentication required");
    }

    let data: unknown = null;
    try {
      const text = await response.text();
      if (text.trim() !== "") data = JSON.parse(text) as unknown;
    } catch {
      data = null;
    }

    if (!response.ok) throw parseErrorEnvelope(response.status, data);
    return data as T;
  }

  const get = <T>(path: string): Promise<T> => request<T>("GET", path);
  const post = <T>(path: string, body: unknown = {}): Promise<T> => request<T>("POST", path, body);

  return {
    me: (): Promise<MeResponse> => get("/me"),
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
    revokeDevice: (deviceId: string, confirmSlug: string): Promise<{ ok: true; deviceId: string; slug: string }> =>
      post(`/devices/${seg(deviceId)}/revoke`, { confirmSlug }),
    deviceQueue: (deviceId: string): Promise<DeviceQueueResponse> =>
      get(`/devices/${seg(deviceId)}/queue`),
    cancelRun: (runId: string): Promise<CancelRunResponse> => post(`/runs/${seg(runId)}/cancel`, {}),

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

    configs: (): Promise<ConfigListResponse> => get("/configs"),
    config: (projectId: string): Promise<ConfigDetailResponse> => get(`/configs/${seg(projectId)}`),
    configRevision: (projectId: string, version: number): Promise<RevisionDetailResponse> =>
      get(`/configs/${seg(projectId)}/revisions/${version}`),
    configDiff: (
      projectId: string,
      from: number,
      to?: number,
    ): Promise<ConfigDiffResponse> =>
      get(`/configs/${seg(projectId)}/diff${buildQuery({ from, to })}`),
    validateConfig: (yaml: string): Promise<ConfigValidateResponse> => {
      const body: ConfigValidateRequest = { yaml };
      return post("/configs/validate", body);
    },
    saveConfig: (body: ConfigSaveRequest): Promise<ConfigSaveResponse> => post("/configs/save", body),
    activateConfig: (projectId: string, version: number): Promise<ConfigActivateResponse> => {
      const body: ConfigActivateRequest = { version };
      return post(`/configs/${seg(projectId)}/activate`, body);
    },
    starter: (): Promise<ConfigStarterResponse> => get("/configs/starter"),

    simulate: (body: SimulateRequest): Promise<SimulateResponse> => post("/simulate", body),
    receipts: (params: { cursor?: string; limit?: number } = {}): Promise<ReceiptsResponse> =>
      get(`/receipts${buildQuery(params)}`),
    receipt: (receiptId: string): Promise<ReceiptDetailResponse> =>
      get(`/receipts/${seg(receiptId)}`),

    runs: (params: { status?: string; repo?: string; cursor?: string; limit?: number } = {}): Promise<RunsResponse> =>
      get(`/runs${buildQuery(params)}`),
    run: (runId: string): Promise<RunDetailResponse> => get(`/runs/${seg(runId)}`),

    inbox: (params: { cursor?: string; limit?: number } = {}): Promise<InboxResponse> =>
      get(`/inbox${buildQuery(params)}`),

    system: (): Promise<SystemResponse> => get("/system"),
    audit: (params: { action?: string; cursor?: string; limit?: number } = {}): Promise<AuditResponse> =>
      get(`/audit${buildQuery(params)}`),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

/** Shared singleton client used by every page. */
export const api: ApiClient = createApiClient();
