import type { HubDO } from "./hub/durable-object";

// Worker bindings and variables (wrangler.jsonc "vars" + `wrangler secret put`).
// Secret values live only in the Worker env / DO constructor; they are never
// logged or stored (AGENTS.md rule 7).

export interface Env {
  HUB: DurableObjectNamespace<HubDO>;
  AI: Ai;
  // Workers Static Assets binding (web/dist SPA). `run_worker_first: true`
  // makes every request hit the Worker first; the panel handler only calls
  // ASSETS for /panel paths after the Access check passes.
  ASSETS: Fetcher;
  PUBLIC_URL: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  AI_MODEL: string;
  GITHUB_API_BASE?: string;
  DEV_ALLOW_UNAUTHENTICATED?: string;
  // Secrets (`wrangler secret put`, or .dev.vars locally).
  WEBHOOK_SECRET: string;
  PEPPER: string;
  COMPLETION_SECRET: string;
  GITHUB_APP_ID: string;
  GITHUB_APP_PRIVATE_KEY: string;
}
