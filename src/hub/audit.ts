import type { HubContext } from "./context";

// Append-only audit_log writer (design §4.5). All management operations
// (enrollment, revocation, permission changes, config save/rollback, secret
// rotation) are recorded through here. Never put secrets in `detail`.

export function audit(
  ctx: HubContext,
  actor: string,
  action: string,
  target?: string | null,
  detail?: string | Record<string, unknown> | null,
): void {
  const detailText =
    detail === undefined || detail === null
      ? null
      : typeof detail === "string"
        ? detail
        : JSON.stringify(detail);
  ctx.sql.run(
    'INSERT INTO audit_log ("at", actor, action, target, detail) VALUES (?, ?, ?, ?, ?)',
    ctx.now(),
    actor,
    action,
    target ?? null,
    detailText,
  );
}
