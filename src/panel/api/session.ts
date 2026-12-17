import { jsonResponse, type PanelApiContext } from "./http";
import { getOverviewData, toRunSummary } from "./queries";
import type { OverviewResponse } from "./types";

// Home (§3): the overview aggregates the HTML home page shows (device
// online/total, today's running/queued, unmatched last 7 days, last 10
// runs). Identity (`GET /panel/api/me`, `GET /panel/api/auth/me`) lives in
// auth.ts since the Access removal.

export function handleOverview(ac: PanelApiContext): Response {
  const now = ac.ctx.now();
  const overview = getOverviewData(ac.ctx.sql, ac.services, now);
  const body: OverviewResponse = {
    devicesOnline: overview.devicesOnline,
    devicesTotal: overview.devicesTotal,
    runningToday: overview.runningToday,
    queuedToday: overview.queuedToday,
    todayRuns: overview.todayRuns,
    unmatched7d: overview.unmatched7d,
    recentRuns: overview.recentRuns.map((row) => toRunSummary(row, now)),
  };
  return jsonResponse(body);
}
