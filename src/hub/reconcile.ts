import type { HubContext } from "./context";

// GitHub delivery reconciliation (design §6): GitHub never redelivers a
// failed webhook on its own. List recent failed deliveries; for each one we
// neither received nor have already checked, ask GitHub to redeliver it and
// record a delivery_check so we never ask twice. This is the backstop for
// events lost while the Worker/DO was briefly unavailable (design I3).

const DAY_MS = 24 * 60 * 60_000;
const RECONCILE_INTERVAL_MS = 10 * 60_000;

function setMeta(ctx: HubContext, key: string, value: string): void {
  ctx.sql.run(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    key,
    value,
  );
}

export async function reconcileDeliveries(ctx: HubContext): Promise<void> {
  const now = ctx.now();
  try {
    const failed = await ctx.github.listFailedDeliveries(now - DAY_MS);
    for (const delivery of failed) {
      try {
        const received = ctx.sql.one<{ id: string }>(
          "SELECT id FROM receipts WHERE delivery_id = ? LIMIT 1",
          delivery.guid,
        );
        if (received !== undefined) continue;
        const checked = ctx.sql.one<{ delivery_guid: string }>(
          "SELECT delivery_guid FROM delivery_checks WHERE delivery_guid = ?",
          delivery.guid,
        );
        if (checked !== undefined) continue;

        await ctx.github.redeliver(delivery.id);
        // Record only after a successful redeliver request; conflicts are
        // impossible after the check above in this serial DO, but stay
        // conditional after the await anyway (design §2.1).
        ctx.sql.run(
          "INSERT INTO delivery_checks (delivery_guid, checked_at) VALUES (?, ?) " +
            "ON CONFLICT(delivery_guid) DO NOTHING",
          delivery.guid,
          ctx.now(),
        );
      } catch (error) {
        ctx.log("warn", "reconcile_delivery_failed", {
          deliveryId: delivery.id,
          guid: delivery.guid,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } catch (error) {
    ctx.log("warn", "reconcile_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    // Always re-arm, even on failure, so a broken listing cannot hot-loop.
    setMeta(ctx, "next_reconcile_at", String(ctx.now() + RECONCILE_INTERVAL_MS));
  }
}
