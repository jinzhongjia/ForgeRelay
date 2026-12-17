import { authenticateApiKey, parseScopes } from "../../auth/apikeys";
import { clientIp } from "../../auth/ratelimit";
import { getSessionByToken, sessionTokenFromRequest, touchSession } from "../../auth/sessions";
import { getAccountById } from "../../auth/setup";
import {
  failureReference,
  reportFailure,
  shouldCorrelateFailure,
  withReference,
  type FailureKind,
} from "../../failures";
import type { PanelDeps, PanelSecretFlags } from "../services";
import {
  ApiError,
  assertMethod,
  assertMutationCsrf,
  bodyLimitFor,
  errorBody,
  errorResponse,
  jsonResponse,
  notFound,
  readJsonBody,
  type PanelApiContext,
  type PanelPrincipal,
} from "./http";
import {
  handleAuthMe,
  handleBreakGlassReset,
  handleLegacyMe,
  handleLogin,
  handleLogout,
  handleMfa,
  handleSetupFinish,
  handleSetupStart,
} from "./auth";
import {
  handleChangePassword,
  handleCreateApiKey,
  handleListApiKeys,
  handleListSessions,
  handleRegenerateRecoveryCodes,
  handleRevokeApiKey,
  handleRevokeOtherSessions,
  handleRevokeSession,
  handleTotpResetConfirm,
  handleTotpResetStart,
  handleUpdateLocale,
} from "./account";
import { handleDebugSnapshot, handleDebugTables } from "./debug";
import { handleDeviceApprove, handleDeviceDeny, handleDeviceLookup } from "./device";
import { handleGetRun, handleListRunFilters, handleListRuns } from "./activity";
import {
  handleCancelRun,
  handleCreatePairingKey,
  handleDeviceQueue,
  handleListDeviceProjects,
  handleListDeviceProviders,
  handleRefreshDeviceProviders,
  handleListDevices,
  handleRenameDevice,
  handleRevokeDevice,
  handleSetDeviceExecute,
  handleSetDeviceMaxConcurrent,
  handleStopRun,
} from "./devices";
import {
  handleGithub,
  handleReplayReceipt,
  handleSetRepositoryEnabled,
  handleSyncGithub,
} from "./github";
import {
  handleActivateConfig,
  handleConfigDiff,
  handleExportConfig,
  handleGenerateConfig,
  handleGetConfig,
  handleGetRevision,
  handleGetSchedules,
  handleListConfigs,
  handleSaveConfig,
  handleStarterConfig,
  handleValidateConfig,
} from "./configs";
import { handleListInbox } from "./inbox";
import {
  handleDeletePartial,
  handleGetPartial,
  handleListPartials,
  handlePutPartial,
  handleRestorePartial,
} from "./partials";
import { handleOverview } from "./session";
import { handleGetReceipt, handleListReceipts, handleSimulate } from "./simulator";
import { handleGetSystem, handleListAudit } from "./system";
import {
  handleCreateWebhook,
  handleDeleteWebhook,
  handleListWebhooks,
  handleRotateWebhook,
  handleSetWebhookEnabled,
} from "./webhooks";

// JSON API router for `/panel/api/*` (§3, security §2; auth model
// docs/auth-plan.md §5). This entry point owns authentication for the
// whole API surface: it resolves the session cookie (or, for
// GET /panel/api/debug/* only, a debug:read API key) into a principal.
// Public auth endpoints (setup/login/mfa/me/reset) run anonymously;
// every other /panel/api/* route requires a session and answers 401 JSON
// without one — API auth failures are never redirects. An
// `Authorization: Bearer …` header anywhere else (including a valid API
// key on a non-debug route or a mutation) is rejected with 401.
// Mutations then pass the §2 CSRF gate (JSON content type +
// `x-forge-csrf: 1` + Origin) before a bounded body read; every response
// carries the §2 security headers and `cache-control: no-store`.

export interface PanelApiDeps extends PanelDeps {
  // Deliberately NO pre-resolved principal field: handlePanelApi resolves
  // the principal ONLY from the request itself (session cookie, or a
  // debug API key on GET /panel/api/debug/*). A caller-supplied
  // `principal` property (e.g. via a crafted/cast deps object) is ignored
  // at runtime and rejected at compile time — there is no test backdoor.
  /** Pre-resolved boolean secret-presence flags (see resolveSecretFlags). */
  secretFlags?: PanelSecretFlags;
}

/** Routes that run without a session (docs/auth-plan.md §5). */
export function isPublicAuthRoute(method: string, pathname: string): boolean {
  const upper = method.toUpperCase();
  if (pathname === "/panel/api/auth/me" && (upper === "GET" || upper === "HEAD")) return true;
  if (upper !== "POST") return false;
  return (
    pathname === "/panel/api/auth/setup/start" ||
    pathname === "/panel/api/auth/setup/finish" ||
    pathname === "/panel/api/auth/login" ||
    pathname === "/panel/api/auth/mfa" ||
    pathname === "/panel/api/auth/reset"
  );
}

function isDebugRoute(pathname: string): boolean {
  return pathname === "/panel/api/debug" || pathname.startsWith("/panel/api/debug/");
}

/** Boolean-only secret presence (never the secret values). Moved from
 * src/panel/router.ts so the API and the HTML panel resolve flags identically. */
export function resolveSecretFlags(deps: PanelDeps): PanelSecretFlags {
  const { ctx, env } = deps;
  const fromEnv = (key: string): boolean | undefined => {
    const value = env[key];
    if (value === undefined) return undefined;
    if (typeof value === "boolean") return value;
    return value !== "";
  };
  const secretIsSet = (value: string | undefined): boolean => value !== undefined && value !== "";
  return {
    webhookSecretSet:
      deps.secrets?.webhookSecretSet ??
      deps.webhookSecretSet ??
      fromEnv("WEBHOOK_SECRET_SET") ??
      fromEnv("WEBHOOK_SECRET") ??
      secretIsSet(ctx.secrets.webhookSecret),
    pepperSet:
      deps.secrets?.pepperSet ??
      deps.pepperSet ??
      fromEnv("PEPPER_SET") ??
      fromEnv("PEPPER") ??
      secretIsSet(ctx.secrets.pepper),
    completionSecretSet:
      deps.secrets?.completionSecretSet ??
      deps.completionSecretSet ??
      fromEnv("COMPLETION_SECRET_SET") ??
      fromEnv("COMPLETION_SECRET") ??
      secretIsSet(ctx.secrets.completionSecret),
    appIdSet: deps.secrets?.appIdSet ?? secretIsSet(ctx.secrets.appId),
    appPrivateKeySet: deps.secrets?.appPrivateKeySet ?? secretIsSet(ctx.secrets.appPrivateKeyPem),
    setupTokenSet:
      deps.secrets?.setupTokenSet ??
      deps.setupTokenSet ??
      fromEnv("SETUP_TOKEN_SET") ??
      (deps.setupToken !== undefined ? deps.setupToken !== "" : false),
  };
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

async function dispatch(ac: PanelApiContext): Promise<Response> {
  const { request, url } = ac;
  const segments = url.pathname
    .split("/")
    .filter((part) => part !== "")
    .map(decodeSegment);
  if (segments[0] !== "panel" || segments[1] !== "api" || segments.length < 3) {
    throw notFound("api route not found");
  }
  const rest = segments.slice(2);
  const [area, a, b, c, d] = rest as [string, string?, string?, string?, string?];

  // Mutations: CSRF gate first, then the bounded read, then the handler.
  const mutationBody = async (): Promise<unknown> => {
    assertMutationCsrf(request, ac.ctx.publicUrl);
    return readJsonBody(request, bodyLimitFor(url.pathname));
  };

  switch (area) {
    case "me": {
      if (rest.length !== 1) throw notFound("api route not found");
      assertMethod(request, "GET");
      return handleLegacyMe(ac);
    }
    case "auth": {
      if (a === "me" && rest.length === 2) {
        assertMethod(request, "GET");
        return handleAuthMe(ac);
      }
      if (a === "setup" && b === "start" && rest.length === 3) {
        assertMethod(request, "POST");
        return handleSetupStart(ac, await mutationBody());
      }
      if (a === "setup" && b === "finish" && rest.length === 3) {
        assertMethod(request, "POST");
        return handleSetupFinish(ac, await mutationBody());
      }
      if (a === "login" && rest.length === 2) {
        assertMethod(request, "POST");
        return handleLogin(ac, await mutationBody());
      }
      if (a === "mfa" && rest.length === 2) {
        assertMethod(request, "POST");
        return handleMfa(ac, await mutationBody());
      }
      if (a === "reset" && rest.length === 2) {
        assertMethod(request, "POST");
        return handleBreakGlassReset(ac, await mutationBody());
      }
      if (a === "logout" && rest.length === 2) {
        assertMethod(request, "POST");
        await mutationBody();
        return handleLogout(ac);
      }
      throw notFound("api route not found");
    }
    case "account": {
      if (a === "locale" && rest.length === 2) {
        assertMethod(request, "POST");
        return handleUpdateLocale(ac, await mutationBody());
      }
      if (a === "sessions" && rest.length === 2) {
        assertMethod(request, "GET");
        return handleListSessions(ac);
      }
      if (a === "sessions" && b === "revoke-others" && rest.length === 3) {
        assertMethod(request, "POST");
        return handleRevokeOtherSessions(ac, await mutationBody());
      }
      if (a === "sessions" && b !== undefined && c === "revoke" && rest.length === 4) {
        assertMethod(request, "POST");
        return handleRevokeSession(ac, b, await mutationBody());
      }
      if (a === "password" && rest.length === 2) {
        assertMethod(request, "POST");
        return handleChangePassword(ac, await mutationBody());
      }
      if (a === "recovery-codes" && b === "regenerate" && rest.length === 3) {
        assertMethod(request, "POST");
        return handleRegenerateRecoveryCodes(ac, await mutationBody());
      }
      // Two-step TOTP reset: start (verify current factors, stage a
      // pending secret) then confirm (verify a code from the pending
      // secret). The old one-shot POST /account/totp/reset is gone (404).
      if (a === "totp" && b === "reset" && c === "start" && rest.length === 4) {
        assertMethod(request, "POST");
        return handleTotpResetStart(ac, await mutationBody());
      }
      if (a === "totp" && b === "reset" && c === "confirm" && rest.length === 4) {
        assertMethod(request, "POST");
        return handleTotpResetConfirm(ac, await mutationBody());
      }
      if (a === "api-keys" && rest.length === 2) {
        if (request.method.toUpperCase() === "GET") return handleListApiKeys(ac);
        assertMethod(request, "POST");
        return handleCreateApiKey(ac, await mutationBody());
      }
      if (a === "api-keys" && b !== undefined && c === "revoke" && rest.length === 4) {
        assertMethod(request, "POST");
        return handleRevokeApiKey(ac, b, await mutationBody());
      }
      throw notFound("api route not found");
    }
    case "debug": {
      if (a === "tables" && rest.length === 2) {
        assertMethod(request, "GET");
        return handleDebugTables(ac);
      }
      if (a === "snapshot" && rest.length === 2) {
        assertMethod(request, "GET");
        return handleDebugSnapshot(ac);
      }
      throw notFound("api route not found");
    }
    case "device": {
      // Device authorization approval (spec §3): session + CSRF are
      // enforced by the router/mutation gate; approve additionally
      // requires a fresh TOTP inside the handler. Bearer API keys are
      // rejected with 401 by resolvePrincipal (non-debug route).
      if (a === "lookup" && rest.length === 2) {
        assertMethod(request, "POST");
        return handleDeviceLookup(ac, await mutationBody());
      }
      if (a === "approve" && rest.length === 2) {
        assertMethod(request, "POST");
        return handleDeviceApprove(ac, await mutationBody());
      }
      if (a === "deny" && rest.length === 2) {
        assertMethod(request, "POST");
        return handleDeviceDeny(ac, await mutationBody());
      }
      throw notFound("api route not found");
    }
    case "overview": {
      if (rest.length !== 1) throw notFound("api route not found");
      assertMethod(request, "GET");
      return handleOverview(ac);
    }
    case "devices": {
      if (rest.length === 1) {
        assertMethod(request, "GET");
        return handleListDevices(ac);
      }
      if (a === "pairing-keys" && rest.length === 2) {
        assertMethod(request, "POST");
        return handleCreatePairingKey(ac, await mutationBody());
      }
      if (a !== undefined && rest.length === 3 && b === "execute") {
        assertMethod(request, "POST");
        return handleSetDeviceExecute(ac, a, await mutationBody());
      }
      if (a !== undefined && rest.length === 3 && b === "max-concurrent") {
        assertMethod(request, "POST");
        return handleSetDeviceMaxConcurrent(ac, a, await mutationBody());
      }
      if (a !== undefined && rest.length === 3 && b === "rename") {
        assertMethod(request, "POST");
        return handleRenameDevice(ac, a, await mutationBody());
      }
      if (a !== undefined && rest.length === 3 && b === "revoke") {
        assertMethod(request, "POST");
        return handleRevokeDevice(ac, a, await mutationBody());
      }
      if (a !== undefined && rest.length === 3 && b === "queue") {
        assertMethod(request, "GET");
        return handleDeviceQueue(ac, a);
      }
      if (a !== undefined && rest.length === 3 && b === "projects") {
        assertMethod(request, "GET");
        return handleListDeviceProjects(ac, a);
      }
      if (a !== undefined && rest.length === 3 && b === "providers") {
        assertMethod(request, "GET");
        return handleListDeviceProviders(ac, a);
      }
      if (a !== undefined && rest.length === 4 && b === "providers" && c === "refresh") {
        assertMethod(request, "POST");
        return handleRefreshDeviceProviders(ac, a, await mutationBody());
      }
      throw notFound("api route not found");
    }
    case "runs": {
      if (rest.length === 1) {
        assertMethod(request, "GET");
        return handleListRuns(ac);
      }
      // Static segment before the :runId GET below so /runs/filters is
      // never interpreted as a run id.
      if (a === "filters" && rest.length === 2) {
        assertMethod(request, "GET");
        return handleListRunFilters(ac);
      }
      if (a !== undefined && rest.length === 3 && b === "cancel") {
        assertMethod(request, "POST");
        return handleCancelRun(ac, a, await mutationBody());
      }
      if (a !== undefined && rest.length === 3 && b === "stop") {
        assertMethod(request, "POST");
        return handleStopRun(ac, a, await mutationBody());
      }
      if (a !== undefined && rest.length === 2) {
        assertMethod(request, "GET");
        return handleGetRun(ac, a);
      }
      throw notFound("api route not found");
    }
    case "github": {
      if (rest.length === 1) {
        assertMethod(request, "GET");
        return handleGithub(ac);
      }
      if (a === "sync" && rest.length === 2) {
        assertMethod(request, "POST");
        return handleSyncGithub(ac, await mutationBody());
      }
      if (
        a === "repositories" &&
        rest.length === 5 &&
        d === "enabled" &&
        b !== undefined &&
        c !== undefined
      ) {
        assertMethod(request, "POST");
        return handleSetRepositoryEnabled(ac, b, c, await mutationBody());
      }
      throw notFound("api route not found");
    }
    case "receipts": {
      if (rest.length === 1) {
        assertMethod(request, "GET");
        return handleListReceipts(ac);
      }
      if (a !== undefined && rest.length === 3 && b === "replay") {
        assertMethod(request, "POST");
        return handleReplayReceipt(ac, a, await mutationBody());
      }
      if (a !== undefined && rest.length === 2) {
        assertMethod(request, "GET");
        return handleGetReceipt(ac, a);
      }
      throw notFound("api route not found");
    }
    case "configs": {
      if (rest.length === 1) {
        assertMethod(request, "GET");
        return handleListConfigs(ac);
      }
      if (a === "starter" && rest.length === 2) {
        assertMethod(request, "GET");
        return handleStarterConfig(ac);
      }
      if (a === "validate" && rest.length === 2) {
        assertMethod(request, "POST");
        return handleValidateConfig(ac, await mutationBody());
      }
      if (a === "save" && rest.length === 2) {
        assertMethod(request, "POST");
        return handleSaveConfig(ac, await mutationBody());
      }
      if (a === "generate" && rest.length === 2) {
        assertMethod(request, "POST");
        return handleGenerateConfig(ac, await mutationBody());
      }
      if (a !== undefined && rest.length === 2) {
        assertMethod(request, "GET");
        return handleGetConfig(ac, a);
      }
      if (a !== undefined && rest.length === 3 && b === "activate") {
        assertMethod(request, "POST");
        return handleActivateConfig(ac, a, await mutationBody());
      }
      if (a !== undefined && rest.length === 3 && b === "export") {
        assertMethod(request, "GET");
        return handleExportConfig(ac, a);
      }
      if (a !== undefined && rest.length === 3 && b === "schedules") {
        assertMethod(request, "GET");
        return handleGetSchedules(ac, a);
      }
      if (a !== undefined && rest.length === 3 && b === "diff") {
        assertMethod(request, "GET");
        return handleConfigDiff(ac, a);
      }
      if (a !== undefined && rest.length === 4 && b === "revisions" && c !== undefined) {
        assertMethod(request, "GET");
        return handleGetRevision(ac, a, c);
      }
      throw notFound("api route not found");
    }
    case "partials": {
      // The partial path travels as ONE URL segment (the client encodes
      // "/" as %2F); the router already URL-decodes segments, so `a` is
      // the full relative path (e.g. "partials/review.md").
      if (rest.length === 1) {
        assertMethod(request, "GET");
        return handleListPartials(ac);
      }
      if (a !== undefined && rest.length === 2) {
        if (request.method.toUpperCase() === "GET") return handleGetPartial(ac, a);
        if (request.method.toUpperCase() === "PUT")
          return handlePutPartial(ac, a, await mutationBody());
        if (request.method.toUpperCase() === "POST")
          return handleRestorePartial(ac, a, await mutationBody());
        if (request.method.toUpperCase() === "DELETE")
          return handleDeletePartial(ac, a, await mutationBody());
        assertMethod(request, "PUT");
      }
      throw notFound("api route not found");
    }
    case "simulate": {
      if (rest.length !== 1) throw notFound("api route not found");
      assertMethod(request, "POST");
      return handleSimulate(ac, await mutationBody());
    }
    case "inbox": {
      if (rest.length !== 1) throw notFound("api route not found");
      assertMethod(request, "GET");
      return handleListInbox(ac);
    }
    case "webhooks": {
      if (rest.length === 1) {
        if (request.method.toUpperCase() === "GET") return handleListWebhooks(ac);
        assertMethod(request, "POST");
        return handleCreateWebhook(ac, await mutationBody());
      }
      if (a !== undefined && rest.length === 3 && b === "rotate") {
        assertMethod(request, "POST");
        return handleRotateWebhook(ac, a, await mutationBody());
      }
      if (a !== undefined && rest.length === 3 && b === "enabled") {
        assertMethod(request, "POST");
        return handleSetWebhookEnabled(ac, a, await mutationBody());
      }
      if (a !== undefined && rest.length === 2) {
        assertMethod(request, "DELETE");
        return handleDeleteWebhook(ac, a, await mutationBody());
      }
      throw notFound("api route not found");
    }
    case "system": {
      if (rest.length !== 1) throw notFound("api route not found");
      assertMethod(request, "GET");
      return handleGetSystem(ac);
    }
    case "audit": {
      if (rest.length !== 1) throw notFound("api route not found");
      assertMethod(request, "GET");
      return handleListAudit(ac);
    }
    default:
      throw notFound("api route not found");
  }
}

function unauthorized(): Response {
  return jsonResponse(errorBody("unauthorized", "authentication required"), 401);
}

/**
 * Resolve the request principal: API key (debug GETs only), else session
 * cookie, else anonymous. Any Authorization header that is not a valid
 * debug API key is a hard 401 here — API keys never reach the panel API,
 * log in, or mutate (auth-plan §5).
 */
async function resolvePrincipal(
  request: Request,
  deps: PanelApiDeps,
  url: URL,
): Promise<PanelPrincipal | Response> {
  const { ctx } = deps;

  const authorization = request.headers.get("authorization");
  if (authorization !== null && authorization.trim() !== "") {
    const debugGet = isDebugRoute(url.pathname) && request.method.toUpperCase() === "GET";
    if (!debugGet || !authorization.startsWith("Bearer ")) return unauthorized();
    const presented = authorization.slice("Bearer ".length).trim();
    const row = await authenticateApiKey(
      ctx.sql,
      ctx.secrets.pepper,
      presented,
      ctx.now(),
      clientIp(request),
    );
    if (row === undefined) return unauthorized();
    const scopes = parseScopes(row.scopes);
    if (!scopes.includes("debug:read")) return unauthorized();
    const account = getAccountById(ctx.sql, row.account_id);
    if (account === undefined) return unauthorized();
    return {
      kind: "apikey",
      accountId: account.id,
      username: account.username,
      apiKeyId: row.id,
      prefix: row.prefix,
      scopes,
    };
  }

  const token = sessionTokenFromRequest(request, ctx.publicUrl);
  if (token !== null) {
    const row = await getSessionByToken(ctx.sql, token, ctx.now());
    if (row !== undefined) {
      const touched = touchSession(ctx.sql, row, ctx.now());
      const account = getAccountById(ctx.sql, touched.account_id);
      if (account !== undefined) {
        return {
          kind: "session",
          accountId: account.id,
          username: account.username,
          sessionIdHash: touched.id_hash,
        };
      }
    }
  }
  return { kind: "anonymous" };
}

/** Fixed copy for an unexpected handler failure; never exception text. */
function panelFailureMessage(kind: FailureKind): string {
  switch (kind) {
    case "authentication":
      return "upstream authentication failed";
    case "forbidden":
      return "upstream permission denied";
    case "notFound":
      return "upstream resource not found";
    case "conflict":
      return "upstream conflict";
    case "validation":
      return "upstream request validation failed";
    case "rateLimited":
      return "upstream rate limit";
    case "network":
      return "upstream network error";
    case "timeout":
      return "upstream timeout";
    case "upstreamUnavailable":
      return "upstream service unavailable";
    case "internal":
      return "internal error";
  }
}

export async function handlePanelApi(request: Request, deps: PanelApiDeps): Promise<Response> {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return jsonResponse(errorBody("not_found", "api route not found"), 404);
  }
  const { ctx } = deps;
  const env = deps.env ?? {};

  try {
    const principal = await resolvePrincipal(request, deps, url);
    if (principal instanceof Response) return principal;

    // Authorization gate (§5): public auth endpoints run anonymously;
    // debug accepts session or API key; everything else needs a session.
    if (!isPublicAuthRoute(request.method, url.pathname)) {
      if (isDebugRoute(url.pathname)) {
        if (principal.kind === "anonymous") return unauthorized();
      } else if (principal.kind !== "session") {
        ctx.log("warn", "panel.auth_required", { path: url.pathname });
        return unauthorized();
      }
    }

    const username =
      principal.kind === "apikey"
        ? `apikey:${principal.prefix}`
        : principal.kind === "session"
          ? principal.username
          : "";

    const ac: PanelApiContext = {
      ctx,
      services: deps.services,
      env,
      principal,
      username,
      setupToken: deps.setupToken ?? "",
      passwordIterations: deps.passwordIterations,
      secretFlags: deps.secretFlags ?? resolveSecretFlags(deps),
      url,
      request,
    };

    return await dispatch(ac);
  } catch (error) {
    if (error instanceof ApiError) return errorResponse(error);
    const reference = failureReference(ctx.randomBytes);
    const report = reportFailure(error, {
      log: ctx.log,
      event: "panel_api.handler_error",
      reference,
      fields: { path: url.pathname },
    });
    const message = panelFailureMessage(report.kind);
    const visible = shouldCorrelateFailure(report.kind)
      ? withReference(message, report.reference)
      : message;
    const body = errorBody("internal_error", visible);
    if (shouldCorrelateFailure(report.kind)) body.error.reference = report.reference;
    return jsonResponse(body, 500);
  }
}
