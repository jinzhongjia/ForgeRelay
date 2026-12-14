import { DurableObject } from "cloudflare:workers";

// Placeholder entry point (T0). T6 replaces this with the real router,
// scheduled() cron handler and HubDO wiring (src/hub/durable-object.ts).

export class HubDO extends DurableObject {}

export default {
  fetch(): Response {
    return new Response("forge-relay", { status: 200 });
  },
};
