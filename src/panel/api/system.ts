import { getLastGitHubSync } from "../../hub/github-sync";
import { negotiateRequestLocale } from "../../i18n/core/locales";
import { parseJsonSafe } from "./shared";
import { ApiError, jsonResponse, type PanelApiContext } from "./http";
import { encodeCursor, parsePagination } from "./pagination";
import { buildSystemChecklist, getSystemCounts, listAuditRows } from "./queries";
import type { AuditResponse, SystemResponse } from "./types";

// System (§3): the security checklist (boolean flags + format checks,
// never secret values), last GitHub sync, and row counts under UI-safe
// aliases; plus the audit log with an action filter, cursor-paginated.

export function handleGetSystem(ac: PanelApiContext): Response {
  const lastSync = getLastGitHubSync(ac.ctx);
  const body: SystemResponse = {
    checklist: buildSystemChecklist({
      ctx: ac.ctx,
      secretFlags: ac.secretFlags,
      env: ac.env,
      requestOrigin: ac.url.origin,
      locale: negotiateRequestLocale(
        ac.request.headers.get("x-forge-locale"),
        ac.request.headers.get("accept-language"),
      ),
    }),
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
    counts: getSystemCounts(ac.ctx.sql),
  };
  return jsonResponse(body);
}

export function handleListAudit(ac: PanelApiContext): Response {
  const actionParam = ac.url.searchParams.get("action") ?? "";
  if (actionParam.length > 100) {
    throw new ApiError(400, "validation_failed", "action filter is too long");
  }
  const { limit, cursor } = parsePagination(ac.url);
  const rows = listAuditRows(
    ac.ctx.sql,
    actionParam !== "" ? { action: actionParam } : {},
    limit + 1,
    cursor,
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > limit && last !== undefined ? encodeCursor({ at: last.at, id: last.id }) : null;
  const body: AuditResponse = {
    audit: page.map((row) => ({
      id: row.id,
      at: row.at,
      actor: row.actor,
      action: row.action,
      target: row.target,
      detail: row.detail === null ? null : parseJsonSafe(row.detail, row.detail),
    })),
    nextCursor,
  };
  return jsonResponse(body);
}
