import { z } from "zod";
import { audit } from "../../hub/audit";
import { getLastGitHubSync } from "../../hub/github-sync";
import { ApiError, jsonResponse, parsePathInt, parseWith, type PanelApiContext } from "./http";
import {
  listGithubInstallations,
  listGithubRepositories,
  listRecentReceipts,
  webhookUrlFor,
} from "./queries";
import type {
  GithubResponse,
  ReplayReceiptResponse,
  SetRepositoryEnabledResponse,
  SyncGithubResponse,
} from "./types";

// GitHub (§3): webhook URL + boolean-only configured flags (never secret
// values), installations/repositories, last sync, recent receipts, sync,
// per-repository enable switch, and receipt replay.

const emptySchema = z.strictObject({});

const setEnabledSchema = z.strictObject({
  enabled: z.boolean(),
});

function parsePermissions(raw: string | null): Record<string, string> | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const permissions: Record<string, string> = {};
    for (const [name, level] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof level === "string") permissions[name] = level;
    }
    return permissions;
  } catch {
    return null;
  }
}

function parseEvents(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter(
      (eventName): eventName is string => typeof eventName === "string" && eventName.length > 0,
    );
  } catch {
    return null;
  }
}

export function handleGithub(ac: PanelApiContext): Response {
  const flags = ac.secretFlags;
  const lastSync = getLastGitHubSync(ac.ctx);
  const body: GithubResponse = {
    webhookUrl: webhookUrlFor(ac.ctx.publicUrl),
    webhookConfigured: flags.webhookSecretSet,
    pepperConfigured: flags.pepperSet,
    completionConfigured: flags.completionSecretSet,
    installations: listGithubInstallations(ac.ctx.sql).map((row) => ({
      installationId: row.installation_id,
      accountLogin: row.account_login,
      suspended: row.suspended === 1,
      updatedAt: row.updated_at,
      permissions: parsePermissions(row.permissions),
      events: parseEvents(row.events),
    })),
    repositories: listGithubRepositories(ac.ctx.sql).map((row) => ({
      installationId: row.installation_id,
      repositoryId: row.repository_id,
      fullName: row.full_name,
      enabled: row.enabled === 1,
    })),
    lastSync:
      lastSync === undefined
        ? null
        : {
            ok: lastSync.ok,
            installations: lastSync.installations,
            repositories: lastSync.repositories,
            at: lastSync.at,
            ...(lastSync.error !== undefined ? { error: lastSync.error } : {}),
          },
    recentReceipts: listRecentReceipts(ac.ctx.sql, 20).map((row) => ({
      id: row.id,
      deliveryId: row.delivery_id,
      eventName: row.event_name,
      action: row.action,
      repositoryFullName: row.repository_full_name,
      senderLogin: row.sender_login,
      status: row.status,
      dropReason: row.drop_reason,
      receivedAt: row.received_at,
    })),
  };
  return jsonResponse(body);
}

export async function handleSyncGithub(ac: PanelApiContext, rawBody: unknown): Promise<Response> {
  parseWith(emptySchema, rawBody);
  const result = await ac.services.syncGitHub();
  if (result.ok === false) {
    audit(ac.ctx, ac.username, "github.sync", "github", { ok: false, error: result.error ?? null });
  } else {
    audit(ac.ctx, ac.username, "github.sync", "github", {
      ok: true,
      installations: result.installations,
      repositories: result.repositories,
    });
  }
  const body: SyncGithubResponse = {
    ok: result.ok,
    installations: result.installations,
    repositories: result.repositories,
    ...(result.error !== undefined ? { error: result.error } : {}),
  };
  return jsonResponse(body);
}

export async function handleSetRepositoryEnabled(
  ac: PanelApiContext,
  installationIdRaw: string,
  repositoryIdRaw: string,
  rawBody: unknown,
): Promise<Response> {
  const installationId = parsePathInt(installationIdRaw, "installation id must be an integer");
  const repositoryId = parsePathInt(repositoryIdRaw, "repository id must be an integer");
  if (installationId < 0 || repositoryId < 0) {
    throw new ApiError(400, "validation_failed", "repository ids must be non-negative");
  }
  const input = parseWith(setEnabledSchema, rawBody);
  // Audited by the PanelServices implementation itself (github-sync.ts),
  // exactly as the HTML toggle handler relies on — no second row here.
  await ac.services.setRepositoryEnabled(installationId, repositoryId, input.enabled, ac.username);
  const body: SetRepositoryEnabledResponse = {
    ok: true,
    installationId,
    repositoryId,
    enabled: input.enabled,
  };
  return jsonResponse(body);
}

export async function handleReplayReceipt(
  ac: PanelApiContext,
  receiptId: string,
  rawBody: unknown,
): Promise<Response> {
  parseWith(emptySchema, rawBody);
  await ac.services.replayReceipt(receiptId);
  audit(ac.ctx, ac.username, "receipt.replay", receiptId, {});
  const body: ReplayReceiptResponse = { ok: true, receiptId };
  return jsonResponse(body);
}
