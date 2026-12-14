import type { HubContext } from "../hub/context";

// Dispatcher interface (implementation plan §2). T5 implements it
// (src/daemons/dispatcher.ts); tests use the fake in test/helpers.ts.

export type DispatchOutcome = "dispatched" | "queued" | "offline" | "failed";

export interface Dispatcher {
  tryDispatch(ctx: HubContext, runId: string): Promise<DispatchOutcome>;
  onConnected(ctx: HubContext, daemonId: string, generation: number): Promise<void>;
  onMessage(
    ctx: HubContext,
    daemonId: string,
    generation: number,
    raw: string,
  ): Promise<void>;
  onDisconnected(ctx: HubContext, daemonId: string, generation: number): Promise<void>;
  runTimers(ctx: HubContext): Promise<void>; // deadlines, rpc timeouts, lease revocation
  nextTimerAt(ctx: HubContext): number | null;
}
