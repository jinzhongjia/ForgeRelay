import type { Env } from "./env";
import { verifyGitHubWebhook } from "./github/webhook";

// Worker entry (design §2): stateless routing only. GitHub webhook HMAC
// verification happens HERE, before the request touches the Durable Object
// (design I1); everything else is forwarded to the single HubDO instance.

export { HubDO } from "./hub/durable-object";

const worker: ExportedHandler<Env> = {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({ ok: true }, { status: 200 });
    }

    const stub = env.HUB.getByName("hub");

    if (url.pathname === "/webhook") {
      if (request.method !== "POST") {
        return Response.json({ ok: false, reason: "method_not_allowed" }, { status: 405 });
      }
      const verified = await verifyGitHubWebhook(request, env.WEBHOOK_SECRET);
      if (!verified.ok) {
        return Response.json(
          { ok: false, reason: verified.reason },
          { status: verified.status },
        );
      }
      try {
        const result = await stub.ingest({
          deliveryId: verified.deliveryId,
          eventName: verified.eventName,
          signatureHash: verified.signatureHash,
          payload: verified.payload,
        });
        return Response.json({ ok: true, status: result.status }, { status: 200 });
      } catch (error) {
        // The receipt was not committed: answer 500 so GitHub marks the
        // delivery failed; the */10 cron reconciliation redelivers it (§6).
        console.log(
          JSON.stringify({
            level: "error",
            event: "worker.ingest_failed",
            deliveryId: verified.deliveryId,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        return Response.json({ ok: false, error: "ingest_failed" }, { status: 500 });
      }
    }

    return stub.fetch(request);
  },

  async scheduled(_controller, env) {
    // Cron backstop (§6): just re-arm the DO alarm (and bootstrap
    // next_reconcile_at if it is missing).
    const stub = env.HUB.getByName("hub");
    await stub.reconcile();
  },
};

export default worker;
