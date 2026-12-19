// English is the source catalog for Hub-authored GitHub system text.

export const githubEn = {
  "github.footer.completed": "✅ Completed",
  "github.footer.failed": "❌ Failed",
  "github.footer.inProgress": "💬 In progress",
  "github.footer.notice": "⚙️ System notice",
  "github.reference.run": "run {id}",
  "github.reference.execution": "execution {id}",

  "github.routing.auto": "Dispatched to {device} (auto-selected).",
  "github.routing.default": "Could not auto-select a device; using the default {device}.",
  "github.routing.reason": "Reason: {reason}",
  "github.routing.confidence": "Confidence: {confidence}",
  "github.routing.reroute": "Reply `{mention} {inputName}=<name>` to reroute.",

  "github.notice.superseded": "The earlier queued request was cancelled; rerouted as requested.",
  "github.invocation.invalid": "⚠️ Invalid invocation: {reason}.",
  "github.invocation.validChoices": "Valid choices: {choices}",
  "github.invocation.invalidChoice": "input {inputName} must be one of the declared choices",
  "github.invocation.invalidType": "input {inputName} must be a {expectedType}",
  "github.invocation.duplicateInput": "duplicate input {inputName}",
  "github.invocation.missingRequired": "required input {inputName} is missing",
  "github.invocation.invalidDefaultType":
    "input {inputName} default does not match type {expectedType}",
  "github.invocation.invalidDefaultChoice":
    "input {inputName} default is not one of the declared choices",

  "github.device.queued":
    "Device offline, queued ({device}); it will run when the device comes online.",
  "github.device.unknown": "Unknown device: {device}.",
  "github.device.validChoices": "Valid choices: {choices}",
  "github.run.completedFallback": "Completed.",
  "github.run.failure": "Execution failed: {reason}",
  "github.run.failureUnknown": "failed",
  "github.run.reason.run_timeout": "run timed out",
  "github.run.reason.startup_timeout": "startup timed out",
  "github.run.reason.device_offline": "device went offline before the task finished",
  "github.run.reason.step_hard_timeout":
    "step timed out: the agent stopped responding (the device may be offline or asleep)",
  "github.run.reason.step_idle_timeout": "step idle timeout",
  "github.run.reason.condition_evaluation_failed": "step condition could not be evaluated",
  "github.run.reason.step_output_unavailable":
    "a referenced step has no output (it may have been skipped)",
  "github.run.stoppedByUser": "Run stopped manually in the panel.",
  "github.run.startupTimeout":
    "Startup timed out{devicePart}: the device did not start in time; cancelled.{reasonPart}",
  "github.run.startupTimeout.devicePart": " ({device})",
  "github.run.startupTimeout.reasonPart": " {reason}",
} as const;

export type GitHubMessageKey = keyof typeof githubEn;
export type GitHubCatalog = Record<GitHubMessageKey, string>;
