import { checkCsrf, verifyAccessJwtDetailed } from "./auth";
import { layout } from "./html";
import type { PanelDeps, PanelHandlerResult, PanelPageContext, PanelSecretFlags } from "./services";
import { handleHome } from "./pages/home";
import {
  handleActivateRevision,
  handleConfigDiff,
  handleConfigImport,
  handleConfigList,
  handleConfigNew,
  handleConfigPost,
  handleConfigProject,
  handleConfigRevision,
  handleExportConfig,
} from "./pages/config";
import {
  handleCancelQueuedRun,
  handleCreateEnrollment,
  handleDevices,
  handleDevicesPost,
  handleRenameDaemon,
  handleRevokeDaemon,
  handleSetMaxConcurrent,
  handleToggleExecute,
} from "./pages/devices";
import {
  handleGithub,
  handleReplayReceipt,
  handleSyncGitHub,
  handleToggleRepository,
} from "./pages/github";
import { handleSimulatorGet, handleSimulatorPost } from "./pages/simulator";
import { handleActivity, handleActivityDetail } from "./pages/activity";
import { handleInbox } from "./pages/inbox";
import { handleSystem } from "./pages/system";
import { htmlResponse, redirect303 } from "./pages/shared";
import { audit } from "../hub/audit";

export type { PanelDeps } from "./services";

// Panel router (design §8, Fix 3). Owns `/panel` (exact, the home page) and
// `/panel/*`; `GET /` is a bare 302 to `/panel` with NO Access check (it
// serves no data) so Cloudflare Access can protect only the `panel` path and
// never covers /webhook, /api/daemons/*, /agent-executions/* or /health.
// Returns null for every other path so the Worker can route elsewhere.
// Order on every owned request: Access auth (401 page) -> CSRF for POST
// (403 page) -> handler -> audit row for writes (actor = email). POST
// handlers are HTML forms; successful writes redirect 303 with a flash
// message in the query string.

function resolveSecretFlags(deps: PanelDeps): PanelSecretFlags {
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

function simplePage(title: string, heading: string, message: string, status: number): Response {
  const body = `<h1>${heading}</h1><p>${message}</p>`;
  // Titles/messages here are fixed server-side strings (no user input).
  return new Response(layout(title, body, ""), {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function parseVersion(segment: string): number | undefined {
  const parsed = Number(segment);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

async function dispatch(pc: PanelPageContext, method: string): Promise<PanelHandlerResult | null> {
  let path = pc.url.pathname;
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  const segments = path.split("/").filter((part) => part !== "").map(decodeSegment);

  if (segments[0] !== "panel") return null;

  const rest = segments.slice(1);
  if (rest.length === 0) {
    // Home owns exactly `/panel` (Fix 3: `/` is only a redirect, see below).
    if (method !== "GET") return methodNotAllowed();
    return handleHome(pc);
  }

  const [section, a, b, c, d] = rest as [string, string?, string?, string?, string?];

  switch (section) {
    case "devices": {
      if (rest.length === 1) {
        if (method === "GET") return handleDevices(pc);
        if (method === "POST") return handleDevicesPost(pc);
        return methodNotAllowed();
      }
      if (a === "enroll" && rest.length === 2) {
        if (method !== "POST") return methodNotAllowed();
        return handleCreateEnrollment(pc);
      }
      if (a !== undefined && rest.length === 2) {
        if (method !== "POST") return methodNotAllowed();
        return handleToggleExecute(pc, a);
      }
      if (a !== undefined && rest.length === 3 && (b === "execute" || b === "toggle-execute")) {
        if (method !== "POST") return methodNotAllowed();
        return handleToggleExecute(pc, a);
      }
      if (a !== undefined && rest.length === 3 && (b === "max-concurrent" || b === "max_concurrent")) {
        if (method !== "POST") return methodNotAllowed();
        return handleSetMaxConcurrent(pc, a);
      }
      if (a !== undefined && rest.length === 3 && b === "rename") {
        if (method !== "POST") return methodNotAllowed();
        return handleRenameDaemon(pc, a);
      }
      if (a !== undefined && rest.length === 3 && b === "revoke") {
        if (method !== "POST") return methodNotAllowed();
        return handleRevokeDaemon(pc, a);
      }
      if (a !== undefined && rest.length === 3 && b === "cancel-run") {
        if (method !== "POST") return methodNotAllowed();
        const form = pc.form;
        const runId = typeof form?.get("run_id") === "string" ? (form.get("run_id") as string) : "";
        if (runId === "") return { response: redirect303("/panel/devices", "缺少运行 ID", "error") };
        return handleCancelQueuedRun(pc, runId, "/panel/devices");
      }
      if (a !== undefined && rest.length === 5 && b === "runs" && d === "cancel" && c !== undefined) {
        if (method !== "POST") return methodNotAllowed();
        return handleCancelQueuedRun(pc, c, "/panel/devices");
      }
      return notFound(pc, "设备页面不存在");
    }
    case "github": {
      if (rest.length === 1) {
        if (method !== "GET") return methodNotAllowed();
        return handleGithub(pc);
      }
      if (a === "sync" && rest.length === 2) {
        if (method !== "POST") return methodNotAllowed();
        return handleSyncGitHub(pc);
      }
      if (a === "repositories" && rest.length === 5 && d === "toggle" && b !== undefined && c !== undefined) {
        if (method !== "POST") return methodNotAllowed();
        return handleToggleRepository(pc, b, c);
      }
      if (a === "replay" && rest.length === 2) {
        if (method !== "POST") return methodNotAllowed();
        return handleReplayReceipt(pc);
      }
      if (a !== undefined && b === "replay" && rest.length === 3) {
        if (method !== "POST") return methodNotAllowed();
        return handleReplayReceipt(pc, a);
      }
      return notFound(pc, "GitHub 页面不存在");
    }
    case "config": {
      if (rest.length === 1) {
        if (method === "GET") return handleConfigList(pc);
        if (method === "POST") return handleConfigPost(pc);
        return methodNotAllowed();
      }
      if (a === "new" && rest.length === 2) {
        if (method === "GET") return handleConfigNew(pc);
        if (method === "POST") return handleConfigPost(pc);
        return methodNotAllowed();
      }
      if (a === "new" && rest.length === 3 && (b === "validate" || b === "save")) {
        if (method !== "POST") return methodNotAllowed();
        return handleConfigPost(pc, undefined, b);
      }
      if (a !== undefined && rest.length === 3 && (b === "validate" || b === "save")) {
        if (method !== "POST") return methodNotAllowed();
        return handleConfigPost(pc, a, b);
      }
      if (a === "import" && rest.length === 2) {
        if (method !== "POST") return methodNotAllowed();
        return handleConfigImport(pc);
      }
      if (a !== undefined && rest.length === 2) {
        if (method === "GET") return handleConfigProject(pc, a);
        if (method === "POST") return handleConfigPost(pc, a);
        return methodNotAllowed();
      }
      if (a !== undefined && b === "import" && rest.length === 3) {
        if (method !== "POST") return methodNotAllowed();
        return handleConfigImport(pc, a);
      }
      if (a !== undefined && b === "export" && rest.length === 3) {
        if (method !== "GET") return methodNotAllowed();
        return handleExportConfig(pc, a);
      }
      if (a !== undefined && b === "activate" && rest.length === 3) {
        if (method !== "POST") return methodNotAllowed();
        return handleActivateRevision(pc, a);
      }
      if (a !== undefined && b === "diff" && rest.length === 3) {
        if (method !== "GET") return methodNotAllowed();
        const versionParam = pc.url.searchParams.get("version") ?? pc.url.searchParams.get("from");
        const version = versionParam !== null ? parseVersion(versionParam) : undefined;
        const toParam = pc.url.searchParams.get("to");
        const toVersion = toParam !== null ? parseVersion(toParam) : undefined;
        if (version === undefined) {
          return {
            response: redirect303(`/panel/config/${encodeURIComponent(a)}`, "缺少要比较的版本号（?version=N）", "error"),
          };
        }
        return handleConfigDiff(pc, a, version, toVersion);
      }
      if (a !== undefined && b === "revisions" && rest.length === 3 && c !== undefined) {
        if (method !== "GET") return methodNotAllowed();
        const version = parseVersion(c);
        if (version === undefined) return notFound(pc, "配置版本不存在");
        return handleConfigRevision(pc, a, version);
      }
      if (a !== undefined && b === "revisions" && rest.length === 4 && c !== undefined && d === "diff") {
        if (method !== "GET") return methodNotAllowed();
        const version = parseVersion(c);
        if (version === undefined) return notFound(pc, "配置版本不存在");
        return handleConfigDiff(pc, a, version);
      }
      if (a !== undefined && b === "revisions" && rest.length === 4 && c !== undefined && d === "activate") {
        if (method !== "POST") return methodNotAllowed();
        const version = parseVersion(c);
        if (version === undefined) return notFound(pc, "配置版本不存在");
        return handleActivateRevision(pc, a, version);
      }
      if (a !== undefined && b === "revisions" && rest.length === 4 && c !== undefined && d === "export") {
        if (method !== "GET") return methodNotAllowed();
        const version = parseVersion(c);
        if (version === undefined) return notFound(pc, "配置版本不存在");
        const withVersion = new URL(pc.url.href);
        withVersion.searchParams.set("version", String(version));
        const versionedPc: PanelPageContext = { ...pc, url: withVersion };
        return handleExportConfig(versionedPc, a);
      }
      return notFound(pc, "配置页面不存在");
    }
    case "simulator": {
      if (rest.length === 1) {
        if (method === "GET") return handleSimulatorGet(pc);
        if (method === "POST") return handleSimulatorPost(pc);
        return methodNotAllowed();
      }
      return notFound(pc, "模拟器页面不存在");
    }
    case "activity": {
      if (rest.length === 1) {
        if (method !== "GET") return methodNotAllowed();
        return handleActivity(pc);
      }
      if (a !== undefined && rest.length === 2) {
        if (method !== "GET") return methodNotAllowed();
        return handleActivityDetail(pc, a);
      }
      if (a !== undefined && rest.length === 3 && (b === "cancel-queued" || b === "cancel")) {
        if (method !== "POST") return methodNotAllowed();
        return handleCancelQueuedRun(pc, a, `/panel/activity/${encodeURIComponent(a)}`);
      }
      return notFound(pc, "活动页面不存在");
    }
    case "inbox": {
      if (rest.length === 1) {
        if (method !== "GET") return methodNotAllowed();
        return handleInbox(pc);
      }
      return notFound(pc, "未匹配页面不存在");
    }
    case "system": {
      if (rest.length === 1) {
        if (method !== "GET") return methodNotAllowed();
        return handleSystem(pc);
      }
      return notFound(pc, "系统页面不存在");
    }
    default:
      return notFound(pc, "页面不存在");
  }
}

function methodNotAllowed(): PanelHandlerResult {
  return { response: simplePage("方法不允许", "405", "<p>该页面不支持此请求方法。</p>", 405) };
}

function notFound(pc: PanelPageContext, message: string): PanelHandlerResult {
  const body = `<h1>404</h1><p>${message}</p><p><a href="/panel">返回首页</a></p>`;
  return { response: htmlResponse(pc, "未找到", "", body, 404) };
}

export async function handlePanel(request: Request, deps: PanelDeps): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;

  const owns =
    path === "/" ||
    path === "/panel" ||
    path.startsWith("/panel/");
  if (!owns) return null;

  // Fix 3: `GET /` is a bare 302 to `/panel` and is NOT access-checked — it
  // serves no data, and keeping `/` outside Access is what lets Access cover
  // only the `panel` path (webhooks/daemons/MCP stay reachable).
  if (path === "/") {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return simplePage("方法不允许", "405", "<p>该页面不支持此请求方法。</p>", 405);
    }
    return new Response(null, { status: 302, headers: { location: "/panel" } });
  }

  const { ctx, services } = deps;
  const env = deps.env ?? {};
  const fetchFn = deps.fetch ?? deps.fetchFn;

  // 1. Access authentication.
  const auth = await verifyAccessJwtDetailed(request, {
    teamDomain: env.ACCESS_TEAM_DOMAIN ?? "",
    aud: env.ACCESS_AUD ?? "",
    fetch: fetchFn,
    now: ctx.now,
    env: { DEV_ALLOW_UNAUTHENTICATED: env.DEV_ALLOW_UNAUTHENTICATED },
  });
  const user = auth.user;
  if (user === null) {
    // Fix 8: log only the sanitized failure category, and hint the two
    // configuration values that most commonly mismatch.
    ctx.log("warn", "panel.access_auth_failed", { reason: auth.reason, path });
    return simplePage(
      "未登录",
      "401 未登录",
      "<p>请通过 Cloudflare Access 登录后再访问面板。</p>" +
        "<p>提示：登录失败时请检查 Access 团队域名（ACCESS_TEAM_DOMAIN）与应用 AUD（ACCESS_AUD）是否与 Access 应用的配置一致。</p>",
      401,
    );
  }

  // 2. CSRF for state-changing requests.
  if (request.method.toUpperCase() !== "GET" && !checkCsrf(request, ctx.publicUrl)) {
    return simplePage("CSRF 校验失败", "403", "<p>请求来源校验失败（CSRF），已拒绝。请从面板页面内提交表单。</p>", 403);
  }

  const method = request.method.toUpperCase();

  let form: FormData | null = null;
  if (method === "POST") {
    try {
      form = await request.formData();
    } catch {
      // Fallback for urlencoded bodies sent without a form content type:
      // parse the raw text ourselves.
      try {
        const text = await request.clone().text();
        const params = new URLSearchParams(text);
        const parsed = new FormData();
        params.forEach((value, key) => parsed.append(key, value));
        form = parsed;
      } catch {
        form = null;
      }
    }
  }

  const pc: PanelPageContext = {
    ctx,
    services,
    env,
    ...(fetchFn !== undefined ? { fetchFn } : {}),
    email: user.email,
    secretFlags: resolveSecretFlags(deps),
    url,
    form,
  };

  let result: PanelHandlerResult | null;
  try {
    result = await dispatch(pc, method === "HEAD" ? "GET" : method);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "服务器错误";
    ctx.log("error", "panel.handler_error", { path, message: detail });
    return simplePage("服务器错误", "500", "<p>服务器处理请求时出错。</p>", 500);
  }
  if (result === null) return null;

  // 3. Audit for writes (config save/activate already audited inside store).
  if (method === "POST" && result.audit) {
    try {
      audit(ctx, user.email, result.audit.action, result.audit.target ?? null, result.audit.detail ?? null);
    } catch (error) {
      ctx.log("error", "panel.audit_failed", {
        message: error instanceof Error ? error.message : "audit failed",
      });
    }
  }

  return result.response;
}
