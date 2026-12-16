import type { HubContext } from "../hub/context";
import type { CompiledConfig } from "../config/compile";
import type { ConfigIssue } from "../config/template";
import {
  agentValidationTargets,
  mapDaemonIssuePath,
  stableStringify,
  type AgentValidationTarget,
} from "../config/agent-targets";
import { getDaemonBySlug } from "./enrollment";
import {
  DEFAULT_AGENT_VALIDATE_TIMEOUT_MS,
  providerCapableConnection,
  requestAgentValidation,
  type AgentValidationOutcome,
  type DaemonUnavailableReason,
} from "./providers";

// Save-time daemon validation (issue #1). For every step agent that can
// run on an online, providersSnapshot-capable daemon, ask that daemon
// (`hub.execution.agent.validate.request`) whether the provider / model /
// mode / thinking option exist in the environment's cwd.
//
//   valid=false             -> field-level errors (block the save)
//   offline / old daemon /
//   timeout / daemon error  -> warnings only (never block offline editing)
//
// Upstream (`configuration/store.ts` validateNamedAgents) turns an
// unreachable daemon into an error; the issue for this port explicitly asks
// for a warning instead so configs stay editable while a daemon is down.

/** Upper bound on distinct validate requests per save (dedupe first). */
export const MAX_AGENT_VALIDATIONS = 32;

export interface DaemonAgentValidationResult {
  errors: ConfigIssue[];
  warnings: ConfigIssue[];
}

export interface DaemonAgentValidationOptions {
  timeoutMs?: number;
  maxRequests?: number;
}

function reasonText(reason: DaemonUnavailableReason): string {
  switch (reason) {
    case "offline":
      return "is offline";
    case "unsupported":
      return "does not support provider validation (update Paseo on that device)";
    case "not_executable":
      return "is not allowed to execute agents";
    case "timeout":
      return "did not answer in time";
    case "error":
      return "reported an error";
  }
}

export async function validateAgentsWithDaemons(
  ctx: HubContext,
  config: CompiledConfig,
  options: DaemonAgentValidationOptions = {},
): Promise<DaemonAgentValidationResult> {
  const errors: ConfigIssue[] = [];
  const warnings: ConfigIssue[] = [];
  const maxRequests = options.maxRequests ?? MAX_AGENT_VALIDATIONS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_AGENT_VALIDATE_TIMEOUT_MS;

  // Resolve each referenced environment's daemon once.
  const envState = new Map<string, { daemonId: string } | { skip: true }>();
  const groups = new Map<string, { daemonId: string; targets: AgentValidationTarget[] }>();
  for (const target of agentValidationTargets(config)) {
    let state = envState.get(target.environmentName);
    if (state === undefined) {
      const daemon = getDaemonBySlug(ctx, target.daemonSlug);
      if (daemon === undefined || daemon.status !== "active") {
        // Unknown / revoked slugs are already reported by daemonSlugWarnings.
        state = { skip: true };
      } else {
        const connection = providerCapableConnection(ctx, daemon.id);
        if ("reason" in connection) {
          warnings.push({
            path: ["environments", target.environmentIndex, "daemon"],
            message:
              `environment ${target.environmentName}: device ${target.daemonSlug} ${reasonText(connection.reason)}; ` +
              `provider/model/mode were not checked against the device`,
          });
          state = { skip: true };
        } else {
          state = { daemonId: daemon.id };
        }
      }
      envState.set(target.environmentName, state);
    }
    if ("skip" in state) continue;
    const key = `${state.daemonId}\u0000${target.cwd}\u0000${stableStringify(target.agent)}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { daemonId: state.daemonId, targets: [target] });
    else group.targets.push(target);
  }

  const entries = [...groups.values()];
  const checked = entries.slice(0, maxRequests);
  if (entries.length > checked.length) {
    warnings.push({
      path: [],
      message: `only the first ${maxRequests} distinct step agents were checked against devices`,
    });
  }

  const outcomes = await Promise.all(
    checked.map(
      async (group): Promise<[typeof group, AgentValidationOutcome]> => [
        group,
        await requestAgentValidation(
          ctx,
          group.daemonId,
          group.targets[0]!.agent,
          group.targets[0]!.cwd,
          timeoutMs,
        ),
      ],
    ),
  );

  for (const [group, outcome] of outcomes) {
    for (const target of group.targets) {
      const where = `trigger step ${target.stepId} on environment ${target.environmentName} (device ${target.daemonSlug})`;
      if (!outcome.ok) {
        const detail = outcome.message !== null ? `: ${outcome.message}` : "";
        warnings.push({
          path: target.agentPath,
          message: `${where}: device ${reasonText(outcome.reason)}${detail}; agent was not checked`,
        });
        continue;
      }
      if (outcome.valid) continue;
      for (const issue of outcome.issues) {
        errors.push({
          path: [...target.agentPath, ...mapDaemonIssuePath(issue.path)],
          message: `${where}: ${issue.message}`,
        });
      }
    }
  }
  return { errors, warnings };
}
