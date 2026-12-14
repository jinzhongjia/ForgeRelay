import type { HubContext } from "./context";
import type { CompiledConfig, CompiledTrigger } from "../config/compile";
import { classifyGitHubEvent, type GitHubClassifiedEvent } from "../github/classification";
import type { NormalizedGitHubEvent } from "../github/events";
import type { JsonPrimitive } from "../github/invocation";

// Device routing (design §3.1/§3.2, plan §7):
//   explicit input → label with prefix → single candidate → AI → default.
// The decision is computed here and written exactly once per run by the
// accept transaction in process.ts (routing_decisions PK = run id). When a
// run already has a stored decision it is reused verbatim and the AI is
// never called again (design I5) — routeRun performs that lookup (by run id,
// or by receipt+project+trigger) before doing any work. routeRun itself
// never writes, which is what makes the panel simulator a pure dry run.

export type RoutingSource = "explicit" | "label" | "single" | "ai" | "default";

export interface RoutingDecision {
  source: RoutingSource;
  environment: string;
  daemonSlug: string;
  confidence?: number;
  reason?: string;
  model?: string;
}

export interface RouteRunInput {
  /** Existing run id, when the run row may already exist. */
  runId?: string;
  /** Natural key used to find an existing run/decision on reprocessing. */
  receiptId?: string;
  projectId?: string;
  triggerName?: string;
  config: CompiledConfig;
  trigger: CompiledTrigger;
  inputs: Readonly<Record<string, JsonPrimitive>>;
  event: NormalizedGitHubEvent;
  classified?: GitHubClassifiedEvent;
  /** Set false (simulator) to skip the AI step entirely. Default true. */
  allowAi?: boolean;
  /** Alias for allowAi. */
  callAi?: boolean;
}

interface DaemonRow {
  id: string;
  slug: string;
  connected: number;
}

interface DecisionRow {
  source: string;
  environment: string;
  daemon_slug: string;
  confidence: number | null;
  reason: string | null;
  model: string | null;
}

const INPUT_ENVIRONMENT_REF = /^\$\{\{\s*inputs\.([a-z][a-z0-9_-]*)\s*\}\}$/u;
const MAX_BODY_CHARS = 2000;
const MAX_FILES = 100;

/** True for a `default` decision reached after a failed/unsure AI attempt. */
export function isFallbackDefault(decision: RoutingDecision): boolean {
  return (
    decision.source === "default" &&
    decision.reason !== undefined &&
    decision.reason.startsWith("fallback:")
  );
}

function decisionFromRow(row: DecisionRow): RoutingDecision {
  return {
    source: row.source as RoutingSource,
    environment: row.environment,
    daemonSlug: row.daemon_slug,
    ...(row.confidence !== null && row.confidence !== undefined
      ? { confidence: row.confidence }
      : {}),
    ...(row.reason !== null && row.reason !== undefined ? { reason: row.reason } : {}),
    ...(row.model !== null && row.model !== undefined ? { model: row.model } : {}),
  };
}

export function existingDecisionForRun(
  ctx: HubContext,
  runId: string,
): RoutingDecision | undefined {
  const row = ctx.sql.one<DecisionRow>(
    "SELECT source, environment, daemon_slug, confidence, reason, model " +
      "FROM routing_decisions WHERE run_id = ?",
    runId,
  );
  return row === undefined ? undefined : decisionFromRow(row);
}

function daemonSlugFor(config: CompiledConfig, environment: string): string {
  return config.environments.find((env) => env.name === environment)?.daemon ?? environment;
}

function decision(
  config: CompiledConfig,
  source: RoutingSource,
  environment: string,
  extra?: Partial<RoutingDecision>,
): RoutingDecision {
  return {
    source,
    environment,
    daemonSlug: daemonSlugFor(config, environment),
    ...(extra?.confidence !== undefined ? { confidence: extra.confidence } : {}),
    ...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
    ...(extra?.model !== undefined ? { model: extra.model } : {}),
  };
}

function lookupDaemon(ctx: HubContext, slug: string): DaemonRow | undefined {
  return ctx.sql.one<DaemonRow>(
    "SELECT id, slug, connected FROM daemons WHERE slug = ?",
    slug,
  );
}

function queueDepthFor(ctx: HubContext, daemonId: string): number {
  const row = ctx.sql.one<{ c: number }>(
    "SELECT COUNT(*) AS c FROM wakeups WHERE waiting_for_daemon_id = ?",
    daemonId,
  );
  return row?.c ?? 0;
}

export async function routeRun(
  ctx: HubContext,
  input: RouteRunInput,
): Promise<RoutingDecision> {
  const { config, trigger, inputs, event } = input;
  const classified = input.classified ?? classifyGitHubEvent(event);

  // I5: a stored decision is final — reuse it, never call AI again.
  if (input.runId !== undefined) {
    const existing = existingDecisionForRun(ctx, input.runId);
    if (existing !== undefined) return existing;
  }
  if (
    input.receiptId !== undefined &&
    input.projectId !== undefined &&
    input.triggerName !== undefined
  ) {
    const run = ctx.sql.one<{ id: string }>(
      "SELECT id FROM trigger_runs WHERE receipt_id = ? AND project_id = ? AND trigger_name = ?",
      input.receiptId,
      input.projectId,
      input.triggerName,
    );
    if (run !== undefined) {
      const existing = existingDecisionForRun(ctx, run.id);
      if (existing !== undefined) return existing;
    }
  }

  const routing = trigger.routing;

  // No routing block: the (first) step's literal environment, or a resolved
  // `${{ inputs.x }}` environment. Source is "explicit" when the environment
  // came from invocation inputs, else "single" (plan §7/task §4 wording).
  if (routing === undefined) {
    const stepEnvironment = trigger.steps[0]?.environment ?? "";
    const inputRef = INPUT_ENVIRONMENT_REF.exec(stepEnvironment);
    if (inputRef !== null) {
      const inputName = inputRef[1]!;
      const value = inputs[inputName];
      if (typeof value === "string" && value.length > 0) {
        return decision(config, "explicit", value);
      }
      const first = config.environments[0]?.name;
      if (first !== undefined) {
        return decision(config, "single", first, {
          reason: `input ${inputName} did not resolve an environment; using ${first}`,
        });
      }
      return decision(config, "single", stepEnvironment);
    }
    return decision(config, "single", stepEnvironment);
  }

  const candidates = routing.candidates;

  // 1. Explicit invocation input (`device=win`). process.ts validates the
  // value against the candidates during invocation parsing; a value that
  // is not a candidate here (direct callers) simply does not take this step.
  if (routing.input !== undefined) {
    const explicit = inputs[routing.input];
    if (typeof explicit === "string" && explicit.length > 0 && candidates.includes(explicit)) {
      return decision(config, "explicit", explicit);
    }
  }

  // 2. Label with the configured prefix (`device:win`).
  if (routing.labelPrefix !== undefined && routing.labelPrefix.length > 0) {
    const prefix = routing.labelPrefix;
    const labels = [...classified.labels];
    if (classified.changedLabel !== undefined && !labels.includes(classified.changedLabel)) {
      labels.push(classified.changedLabel);
    }
    for (const label of labels) {
      if (label.length <= prefix.length) continue;
      if (label.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) continue;
      const suffix = label.slice(prefix.length);
      const candidate =
        candidates.find((name) => name === suffix) ??
        candidates.find((name) => name.toLowerCase() === suffix.toLowerCase());
      if (candidate !== undefined) {
        return decision(config, "label", candidate);
      }
    }
  }

  // 3. Single candidate — no AI call.
  if (candidates.length === 1) {
    return decision(config, "single", candidates[0]!);
  }

  const allowAi = input.allowAi ?? input.callAi ?? true;

  // 4. Workers AI shallow classification — only when enabled, AI is allowed
  // for this call, and at least two candidates are ONLINE. Offline
  // candidates are removed before the AI sees them; if none (or only one)
  // is online, fall straight through to the default without calling AI.
  if (routing.auto.enabled && allowAi) {
    const online: Array<{ name: string; profile: string; queueDepth: number }> = [];
    for (const candidateName of candidates) {
      const environment = config.environments.find((env) => env.name === candidateName);
      if (environment === undefined) continue;
      const daemon = lookupDaemon(ctx, environment.daemon);
      if (daemon === undefined) continue;
      if (daemon.connected !== 1) continue;
      if (ctx.sockets.connected(daemon.id) === undefined) continue;
      online.push({
        name: candidateName,
        profile: environment.profile ?? "",
        queueDepth: queueDepthFor(ctx, daemon.id),
      });
    }

    if (online.length >= 2) {
      const onlineNames = online.map((candidate) => candidate.name);
      let files: string[] = [];
      const prNumber =
        classified.item?.type === "pull_request" ? classified.item.number : null;
      if (prNumber !== null && prNumber !== undefined) {
        try {
          files = (
            await ctx.github.listPullRequestFiles(
              event.installationId,
              event.repo,
              prNumber,
              MAX_FILES,
            )
          ).slice(0, MAX_FILES);
        } catch (error) {
          // File listing is best-effort context for the classifier.
          ctx.log("warn", "routing_files_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
          files = [];
        }
      }

      const isCommentLike =
        event.type === "issue_comment" ||
        event.type === "pull_request_review" ||
        event.type === "pull_request_review_comment";
      const rawBody = isCommentLike
        ? [classified.item?.body ?? "", classified.text].filter((part) => part.length > 0).join("\n")
        : (classified.item?.body ?? classified.text);

      try {
        const result = await ctx.classifier.classify({
          repo: event.repo,
          eventType: classified.semanticEvent ?? event.type,
          title: classified.item?.title ?? "",
          body: rawBody.slice(0, MAX_BODY_CHARS),
          labels: [...classified.labels],
          files,
          candidates: online,
        });
        const minConfidence = routing.auto.minConfidence;
        if (
          result.device !== "unsure" &&
          onlineNames.includes(result.device) &&
          candidates.includes(result.device) &&
          result.confidence >= minConfidence
        ) {
          return decision(config, "ai", result.device, {
            confidence: result.confidence,
            reason: result.reason,
            model: result.model,
          });
        }
        const detail =
          result.device === "unsure"
            ? `AI unsure${result.reason.length > 0 ? `: ${result.reason}` : ""}`
            : !onlineNames.includes(result.device)
              ? `AI returned unavailable device ${result.device}`
              : `AI confidence ${result.confidence} below minimum ${minConfidence}`;
        return decision(config, "default", routing.default, {
          confidence: result.confidence,
          reason: `fallback: ${detail}`,
          model: result.model,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return decision(config, "default", routing.default, {
          reason: `fallback: AI classifier failed: ${message}`,
        });
      }
    }

    // Fewer than two candidates online: no AI call, straight to default.
    return decision(config, "default", routing.default, {
      reason: "no online candidates; using default",
    });
  }

  // 5. Default device.
  return decision(config, "default", routing.default, {
    reason: allowAi ? "auto routing disabled; using default" : "AI skipped; using default",
  });
}
