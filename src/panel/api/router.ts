import { verifyAccessJwtDetailed } from "../auth";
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
} from "./http";
import { handleGetRun, handleListRuns } from "./activity";
import {
  handleCancelRun,
  handleCreatePairingKey,
  handleDeviceQueue,
  handleListDevices,
  handleRenameDevice,
  handleRevokeDevice,
  handleSetDeviceExecute,
  handleSetDeviceMaxConcurrent,
} from "./devices";
import { handleGithub, handleReplayReceipt, handleSetRepositoryEnabled, handleSyncGithub } from "./github";
import {
  handleActivateConfig,
  handleConfigDiff,
  handleExportConfig,
  handleGetConfig,
  handleGetRevision,
  handleListConfigs,
  handleSaveConfig,
  handleStarterConfig,
  handleValidateConfig,
} from "./configs";
import { handleListInbox } from "./inbox";
import { handleMe, handleOverview } from "./session";
import { handleGetReceipt, handleListReceipts, handleSimulate } from "./simulator";
import { handleGetSystem, handleListAudit } from "./system";

// JSON API router for `/panel/api/*` (§3, security §2). `handlePanel`
// (src/panel/router.ts) runs the existing Access check first and only then
// delegates here with the verified email; when called directly without an
// email this entry point verifies Access itself and answers 401 JSON —
// API auth failures are never redirects. Mutations then pass the §2 CSRF
// gate (JSON content type + `x-forge-csrf: 1` + Origin) before a bounded
// body read; every response carries the §2 security headers and
// `cache-control: no-store` (via jsonResponse / panelSecurityHeaders).

export interface PanelApiDeps extends PanelDeps {
  /**
   * Verified Access email. Panel/router wiring passes it after its own
   * Access check; when omitted, handlePanelApi verifies the request JWT
   * itself (401 JSON on failure) — defense in depth for direct callers.
   */
  email?: string;
  /** Pre-resolved boolean secret-presence flags (see resolveSecretFlags). */
  secretFlags?: PanelSecretFlags;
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
  const secretIsSet = (value: string | undefined): boolean =>
    value !== undefined && value !== "";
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
    appPrivateKeySet:
      deps.secrets?.appPrivateKeySet ?? secretIsSet(ctx.secrets.appPrivateKeyPem),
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
  const segments = url.pathname.split("/").filter((part) => part !== "").map(decodeSegment);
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
      return handleMe(ac);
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
      throw notFound("api route not found");
    }
    case "runs": {
      if (rest.length === 1) {
        assertMethod(request, "GET");
        return handleListRuns(ac);
      }
      if (a !== undefined && rest.length === 3 && b === "cancel") {
        assertMethod(request, "POST");
        return handleCancelRun(ac, a, await mutationBody());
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
      if (a === "repositories" && rest.length === 5 && d === "enabled" && b !== undefined && c !== undefined) {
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

export async function handlePanelApi(request: Request, deps: PanelApiDeps): Promise<Response> {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return jsonResponse(errorBody("not_found", "api route not found"), 404);
  }
  const { ctx } = deps;
  const env = deps.env ?? {};
  const fetchFn = deps.fetch ?? deps.fetchFn;

  let email = deps.email ?? "";
  if (email === "") {
    const auth = await verifyAccessJwtDetailed(request, {
      teamDomain: env.ACCESS_TEAM_DOMAIN ?? "",
      aud: env.ACCESS_AUD ?? "",
      fetch: fetchFn,
      now: ctx.now,
      env: { DEV_ALLOW_UNAUTHENTICATED: env.DEV_ALLOW_UNAUTHENTICATED },
    });
    if (auth.user === null) {
      ctx.log("warn", "panel.access_auth_failed", { reason: auth.reason, path: url.pathname });
      return jsonResponse(errorBody("unauthorized", "authentication required"), 401);
    }
    email = auth.user.email;
  }

  const ac: PanelApiContext = {
    ctx,
    services: deps.services,
    env,
    email,
    secretFlags: deps.secretFlags ?? resolveSecretFlags(deps),
    url,
    request,
  };

  try {
    return await dispatch(ac);
  } catch (error) {
    if (error instanceof ApiError) return errorResponse(error);
    const detail = error instanceof Error ? error.message : "internal error";
    ctx.log("error", "panel_api.handler_error", { path: url.pathname, message: detail });
    return jsonResponse(errorBody("internal_error", "internal error"), 500);
  }
}
