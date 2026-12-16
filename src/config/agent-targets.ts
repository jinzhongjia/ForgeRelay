import type { AgentConfig } from "./schema";
import {
  INPUT_ENVIRONMENT_REF,
  ROUTING_ENVIRONMENT_REF,
  type CompiledConfig,
  type CompiledTrigger,
} from "./compile";

// Pure: which (step agent, daemon environment) pairs a compiled config can
// dispatch. Used by save-time daemon validation (issue #1), mirroring
// upstream `.reference/hub/src/configuration/store.ts` validateNamedAgents,
// which validates each agent against every daemon environment it may run in.

export interface AgentValidationTarget {
  triggerIndex: number;
  stepIndex: number;
  /** Issue path prefix for this step's agent: ["triggers", t, "steps", s, "agent"]. */
  agentPath: (string | number)[];
  stepId: string;
  environmentName: string;
  environmentIndex: number;
  daemonSlug: string;
  cwd: string;
  agent: AgentConfig;
}

/**
 * Every environment name a step may select: its literal name, every routing
 * candidate (`${{ routing.environment }}`), or every string choice of the
 * referenced input (`${{ inputs.X }}`). Same resolution as compile.ts uses
 * for the checkout-pr guard.
 */
export function stepEnvironmentCandidates(trigger: CompiledTrigger, environmentRef: string): string[] {
  if (ROUTING_ENVIRONMENT_REF.test(environmentRef)) {
    return trigger.routing === undefined ? [] : [...trigger.routing.candidates];
  }
  const inputRef = INPUT_ENVIRONMENT_REF.exec(environmentRef);
  if (inputRef !== null) {
    const choices = trigger.inputs[inputRef[1]!]?.choices ?? [];
    return choices.filter((choice): choice is string => typeof choice === "string");
  }
  return environmentRef.includes("${{") ? [] : [environmentRef];
}

export function agentValidationTargets(config: CompiledConfig): AgentValidationTarget[] {
  const environmentIndex = new Map(config.environments.map((environment, index) => [environment.name, index]));
  const targets: AgentValidationTarget[] = [];
  config.triggers.forEach((trigger, triggerIndex) => {
    trigger.steps.forEach((step, stepIndex) => {
      const names = new Set(stepEnvironmentCandidates(trigger, step.environment));
      for (const name of names) {
        const index = environmentIndex.get(name);
        if (index === undefined) continue;
        const environment = config.environments[index]!;
        targets.push({
          triggerIndex,
          stepIndex,
          agentPath: ["triggers", triggerIndex, "steps", stepIndex, "agent"],
          stepId: step.id,
          environmentName: environment.name,
          environmentIndex: index,
          daemonSlug: environment.daemon,
          cwd: environment.cwd,
          agent: step.agent,
        });
      }
    });
  });
  return targets;
}

/** Deterministic JSON (sorted object keys) for de-duplicating identical requests. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// Daemon issue paths are relative to the validate request
// (`provider`, `model`, `modeId`, `thinkingOptionId`, `providerOptions`).
// Map them back onto the authored agent fields; anything unrecognised is
// reported on the agent itself so a daemon cannot point an error at an
// unrelated part of the config.
const DAEMON_FIELD_TO_AGENT_FIELD: Readonly<Record<string, string>> = {
  provider: "provider",
  model: "model",
  modeId: "mode",
  mode: "mode",
  thinkingOptionId: "thinkingOptionId",
  providerOptions: "options",
  options: "options",
};

export function mapDaemonIssuePath(path: readonly (string | number)[]): (string | number)[] {
  const [first, ...rest] = path;
  if (typeof first !== "string") return [];
  const field = Object.prototype.hasOwnProperty.call(DAEMON_FIELD_TO_AGENT_FIELD, first)
    ? DAEMON_FIELD_TO_AGENT_FIELD[first]
    : undefined;
  if (field === undefined) return [];
  return field === "options" ? [field, ...rest] : [field];
}
