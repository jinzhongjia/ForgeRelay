import { z } from "zod";
import { audit } from "../../hub/audit";
import { requestDaemonProjects } from "../../daemons/projects";
import {
  MAX_CWD_CHARS,
  normalizeCwd,
  refreshProviderSnapshot,
  requestProviderSnapshot,
  type ProviderSnapshotOutcome,
} from "../../daemons/providers";
import { ApiError, jsonResponse, notFound, parseWith, type PanelApiContext } from "./http";
import {
  DAEMON_SLUG_PATTERN,
  deviceRunToRunSummary,
  getDaemonById,
  isDaemonConnected,
  listDaemonRows,
  pairingCommand,
  runsForDaemon,
  toDeviceSummary,
  type DaemonRow,
} from "./queries";
import type {
  CancelRunResponse,
  CreatePairingKeyRequest,
  CreatePairingKeyResponse,
  DeviceProjectsResponse,
  DeviceProvidersResponse,
  DeviceQueueResponse,
  DevicesResponse,
  RenameDeviceResponse,
  RevokeDeviceResponse,
  SetDeviceExecuteResponse,
  SetDeviceMaxConcurrentResponse,
  StopRunResponse,
} from "./types";

// Devices (§3): list, one-time pairing key, execute/max-concurrent/rename/
// revoke actions, the per-device queue, and queued-run cancellation. Every
// write is audited with the session username as actor (auth-plan §5).

const createPairingKeySchema = z.strictObject({
  execute: z.boolean(),
});

const setExecuteSchema = z.strictObject({
  enabled: z.boolean(),
});

const setMaxConcurrentSchema = z.strictObject({
  value: z.number().int().min(0).max(100),
});

const renameSchema = z.strictObject({
  slug: z
    .string()
    .min(1)
    .max(72)
    .regex(DAEMON_SLUG_PATTERN, "slug must be lowercase letters, digits, and hyphens"),
});

const revokeSchema = z.strictObject({
  confirmSlug: z.string().min(1).max(72),
});

const emptySchema = z.strictObject({});

const refreshProvidersSchema = z.strictObject({
  cwd: z.string().max(MAX_CWD_CHARS).optional(),
});

function requireDaemon(ac: PanelApiContext, daemonId: string): DaemonRow {
  const daemon = getDaemonById(ac.ctx.sql, daemonId);
  if (daemon === undefined) throw notFound("device not found");
  return daemon;
}

export async function handleListDeviceProjects(
  ac: PanelApiContext,
  daemonId: string,
): Promise<Response> {
  const daemon = requireDaemon(ac, daemonId);
  const projects = await requestDaemonProjects(ac.ctx, daemon.id);
  const body: DeviceProjectsResponse = { projects };
  return jsonResponse(body);
}

function cwdOrThrow(raw: string | null | undefined): string | undefined {
  const cwd = normalizeCwd(raw);
  if (cwd === null) {
    throw new ApiError(400, "validation_failed", "cwd is not a valid path", {
      issues: [{ path: ["cwd"], message: "must be a path without control characters" }],
    });
  }
  return cwd;
}

function providersBody(outcome: ProviderSnapshotOutcome): DeviceProvidersResponse {
  return outcome.ok
    ? {
        available: true,
        reason: null,
        entries: outcome.snapshot.entries,
        generatedAt: outcome.snapshot.generatedAt,
      }
    : { available: false, reason: outcome.reason, entries: [], generatedAt: null };
}

/**
 * The daemon's provider/model/mode catalog for the config editor. Never
 * fails because of the daemon: offline / legacy / timeout come back as
 * `available: false` so the editor degrades to free-text fields.
 */
export async function handleListDeviceProviders(
  ac: PanelApiContext,
  daemonId: string,
): Promise<Response> {
  const daemon = requireDaemon(ac, daemonId);
  const cwd = cwdOrThrow(ac.url.searchParams.get("cwd"));
  const outcome = await requestProviderSnapshot(
    ac.ctx,
    daemon.id,
    cwd !== undefined ? { cwd } : {},
  );
  return jsonResponse(providersBody(outcome));
}

/** Ask the daemon to re-probe its providers (CSRF-gated mutation, audited). */
export async function handleRefreshDeviceProviders(
  ac: PanelApiContext,
  daemonId: string,
  rawBody: unknown,
): Promise<Response> {
  const daemon = requireDaemon(ac, daemonId);
  const input = parseWith(refreshProvidersSchema, rawBody);
  const cwd = cwdOrThrow(input.cwd);
  const outcome = await refreshProviderSnapshot(
    ac.ctx,
    daemon.id,
    cwd !== undefined ? { cwd } : {},
  );
  // The audit row records who asked and the outcome — never daemon output.
  audit(ac.ctx, ac.username, "daemon.providers.refresh", daemon.id, {
    slug: daemon.slug,
    ok: outcome.ok,
    ...(outcome.ok ? {} : { reason: outcome.reason }),
  });
  return jsonResponse(providersBody(outcome));
}

export function handleListDevices(ac: PanelApiContext): Response {
  const devices = listDaemonRows(ac.ctx.sql).map((daemon) => {
    const deviceRuns = runsForDaemon(ac.ctx.sql, daemon);
    return toDeviceSummary(daemon, {
      connected: isDaemonConnected(ac.services, daemon),
      runningCount: deviceRuns.filter((run) => run.status === "running").length,
      queuedCount: deviceRuns.filter((run) => run.status === "queued" || run.status === "accepted")
        .length,
    });
  });
  const body: DevicesResponse = { devices };
  return jsonResponse(body);
}

export async function handleCreatePairingKey(
  ac: PanelApiContext,
  rawBody: unknown,
): Promise<Response> {
  const input = parseWith(createPairingKeySchema, rawBody) as CreatePairingKeyRequest;
  const permissions = input.execute ? ["hub.execute"] : [];
  const created =
    typeof ac.services.createPairingKey === "function"
      ? await ac.services.createPairingKey({ permissions })
      : await ac.services.createEnrollmentToken({ permissions });
  const command = pairingCommand(ac.ctx.publicUrl, {
    token: created.token,
    expiresAt: created.expiresAt,
    permissions,
  });
  // Audit never carries the key itself — only its expiry and permissions.
  audit(ac.ctx, ac.username, "daemon.pairing_key.create", "enrollment", {
    expiresAt: created.expiresAt,
    permissions,
  });
  const body: CreatePairingKeyResponse = {
    key: created.token,
    expiresAt: created.expiresAt,
    command,
  };
  return jsonResponse(body);
}

export async function handleSetDeviceExecute(
  ac: PanelApiContext,
  daemonId: string,
  rawBody: unknown,
): Promise<Response> {
  const daemon = requireDaemon(ac, daemonId);
  const input = parseWith(setExecuteSchema, rawBody);
  await ac.services.setDaemonExecute(daemon.id, input.enabled, ac.username);
  audit(ac.ctx, ac.username, "daemon.execute.set", daemon.id, {
    slug: daemon.slug,
    enabled: input.enabled,
  });
  const body: SetDeviceExecuteResponse = { ok: true, deviceId: daemon.id, enabled: input.enabled };
  return jsonResponse(body);
}

export async function handleSetDeviceMaxConcurrent(
  ac: PanelApiContext,
  daemonId: string,
  rawBody: unknown,
): Promise<Response> {
  const daemon = requireDaemon(ac, daemonId);
  const input = parseWith(setMaxConcurrentSchema, rawBody);
  await ac.services.setDaemonMaxConcurrent(daemon.id, input.value, ac.username);
  audit(ac.ctx, ac.username, "daemon.max_concurrent.set", daemon.id, {
    slug: daemon.slug,
    maxConcurrent: input.value,
  });
  const body: SetDeviceMaxConcurrentResponse = {
    ok: true,
    deviceId: daemon.id,
    value: input.value,
  };
  return jsonResponse(body);
}

export async function handleRenameDevice(
  ac: PanelApiContext,
  daemonId: string,
  rawBody: unknown,
): Promise<Response> {
  const daemon = requireDaemon(ac, daemonId);
  const input = parseWith(renameSchema, rawBody);
  let renamed: unknown;
  try {
    renamed = await ac.services.renameDaemon(daemon.id, input.slug, ac.username);
  } catch {
    throw new ApiError(409, "slug_conflict", "slug is already in use");
  }
  if (renamed === undefined || renamed === null || renamed === false) {
    throw new ApiError(409, "slug_conflict", "slug is already in use");
  }
  const actualSlug = getDaemonById(ac.ctx.sql, daemon.id)?.slug ?? input.slug;
  audit(ac.ctx, ac.username, "daemon.rename", daemon.id, {
    previousSlug: daemon.slug,
    slug: input.slug,
  });
  const body: RenameDeviceResponse = { ok: true, deviceId: daemon.id, slug: actualSlug };
  return jsonResponse(body);
}

export async function handleRevokeDevice(
  ac: PanelApiContext,
  daemonId: string,
  rawBody: unknown,
): Promise<Response> {
  const daemon = requireDaemon(ac, daemonId);
  const input = parseWith(revokeSchema, rawBody);
  if (input.confirmSlug !== daemon.slug) {
    throw new ApiError(400, "validation_failed", "confirmSlug must match the device slug exactly", {
      issues: [{ path: ["confirmSlug"], message: "does not match the device slug" }],
    });
  }
  await ac.services.revokeDaemon(daemon.id, ac.username);
  audit(ac.ctx, ac.username, "daemon.revoke", daemon.id, { slug: daemon.slug });
  const body: RevokeDeviceResponse = { ok: true, deviceId: daemon.id, slug: daemon.slug };
  return jsonResponse(body);
}

export function handleDeviceQueue(ac: PanelApiContext, daemonId: string): Response {
  const daemon = requireDaemon(ac, daemonId);
  const now = ac.ctx.now();
  const queuedRuns = runsForDaemon(ac.ctx.sql, daemon)
    .filter((run) => run.status === "queued" || run.status === "accepted")
    .map((run) => deviceRunToRunSummary(run, daemon.slug, now));
  const body: DeviceQueueResponse = { deviceId: daemon.id, slug: daemon.slug, queuedRuns };
  return jsonResponse(body);
}

export async function handleCancelRun(
  ac: PanelApiContext,
  runId: string,
  rawBody: unknown,
): Promise<Response> {
  parseWith(emptySchema, rawBody);
  await ac.services.cancelQueuedRun(runId, ac.username);
  audit(ac.ctx, ac.username, "run.cancel_queued", runId, {});
  const body: CancelRunResponse = { ok: true, runId };
  return jsonResponse(body);
}

const TERMINAL_RUN_STATUSES = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "rejected",
  "cancelled",
]);

/**
 * Manual stop for a live run (issue #25). 404 for unknown runs and 409
 * conflict for already-finished runs; the core stopRun transaction writes
 * the audit row itself.
 */
export async function handleStopRun(
  ac: PanelApiContext,
  runId: string,
  rawBody: unknown,
): Promise<Response> {
  parseWith(emptySchema, rawBody);
  const run = ac.ctx.sql.one<{ status: string }>(
    "SELECT status FROM trigger_runs WHERE id = ?",
    runId,
  );
  if (run === undefined) throw notFound("run not found");
  if (TERMINAL_RUN_STATUSES.has(run.status)) {
    throw new ApiError(409, "conflict", "run is already finished");
  }
  const stopped = await ac.services.stopRun(runId, ac.username);
  if (!stopped) throw new ApiError(409, "conflict", "run is already finished");
  const body: StopRunResponse = { ok: true, runId };
  return jsonResponse(body);
}
