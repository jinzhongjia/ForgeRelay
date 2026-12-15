import { jsonResponse, type PanelApiContext } from "./http";
import { getOverviewData, toRunSummary } from "./queries";
import type { MeResponse, OverviewResponse } from "./types";

// Session + home (§3): who is signed in, and the overview aggregates the
// HTML home page shows (device online/total, today's running/queued,
// unmatched last 7 days, last 10 runs).

export function handleMe(ac: PanelApiContext): Response {
  const body: MeResponse = {
    email: ac.email,
    publicUrl: ac.ctx.publicUrl.replace(/\/+$/, ""),
    devBypass: ac.env.DEV_ALLOW_UNAUTHENTICATED === "1",
  };
  return jsonResponse(body);
}

export function handleOverview(ac: PanelApiContext): Response {
  const overview = getOverviewData(ac.ctx.sql, ac.services, ac.ctx.now());
  const body: OverviewResponse = {
    devicesOnline: overview.devicesOnline,
    devicesTotal: overview.devicesTotal,
    runningToday: overview.runningToday,
    queuedToday: overview.queuedToday,
    todayRuns: overview.todayRuns,
    unmatched7d: overview.unmatched7d,
    recentRuns: overview.recentRuns.map(toRunSummary),
  };
  return jsonResponse(body);
}
