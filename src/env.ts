import type { HubDO } from "./hub/durable-object";

// Worker bindings and variables (wrangler.jsonc "vars" + `wrangler secret put`).
// Secret values live only in the Worker env / DO constructor; they are never
// logged or stored (AGENTS.md rule 7).

export interface Env {
  HUB: DurableObjectNamespace<HubDO>;
  AI: Ai;
  // Workers Static Assets binding (web/dist SPA). `run_worker_first: true`
  // makes every request hit the Worker first; the panel handler serves
  // ASSETS only for /panel paths. The shell/assets are public (no data);
  // all data stays behind /panel/api/* session auth (auth-plan §5).
  ASSETS: Fetcher;
  PUBLIC_URL: string;
  AI_MODEL: string;
  /** Optional model override for AI config generation (default: DeepSeek V4.1 Flash). */
  CONFIG_AI_MODEL?: string;
  GITHUB_API_BASE?: string;
  // Secrets (`wrangler secret put`, or .dev.vars locally).
  WEBHOOK_SECRET: string;
  PEPPER: string;
  COMPLETION_SECRET: string;
  GITHUB_APP_ID: string;
  GITHUB_APP_PRIVATE_KEY: string;
  /**
   * Optional first-time-setup / break-glass secret (docs/auth-plan.md §4).
   * NOT in wrangler `secrets.required`: unset disables setup + reset.
   * Delete it after setup completes (system checklist warns while set).
   */
  SETUP_TOKEN?: string;
}
