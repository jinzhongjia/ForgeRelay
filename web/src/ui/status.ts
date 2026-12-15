// The single status -> label/color mapping used by every pill in the app
// (§4): Chinese labels, raw value carried in the title attribute by
// StatusPill. Unknown values fall back to the raw text with a neutral tone.

export type StatusTone = "success" | "warning" | "danger" | "info" | "neutral";

export interface StatusMeta {
  label: string;
  tone: StatusTone;
}

const STATUS_MAP: Readonly<Record<string, StatusMeta>> = {
  // Run lifecycle
  accepted: { label: "已受理", tone: "info" },
  queued: { label: "排队中", tone: "warning" },
  running: { label: "运行中", tone: "info" },
  succeeded: { label: "成功", tone: "success" },
  success: { label: "成功", tone: "success" },
  completed: { label: "完成", tone: "success" },
  ok: { label: "成功", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  failure: { label: "失败", tone: "danger" },
  error: { label: "错误", tone: "danger" },
  timed_out: { label: "已超时", tone: "danger" },
  timeout: { label: "已超时", tone: "danger" },
  rejected: { label: "已拒绝", tone: "danger" },
  cancelled: { label: "已取消", tone: "neutral" },
  canceled: { label: "已取消", tone: "neutral" },
  pending: { label: "等待中", tone: "warning" },
  dispatched: { label: "已派发", tone: "info" },
  routed: { label: "已路由", tone: "info" },
  // Receipts / matching
  dropped: { label: "已丢弃", tone: "warning" },
  unmatched: { label: "未匹配", tone: "warning" },
  matched: { label: "已匹配", tone: "success" },
  not_matched: { label: "未匹配", tone: "warning" },
  processed: { label: "已处理", tone: "neutral" },
  received: { label: "已接收", tone: "info" },
  skipped: { label: "已跳过", tone: "neutral" },
  draft: { label: "草稿", tone: "neutral" },
  // Devices / enablement
  active: { label: "生效中", tone: "success" },
  enabled: { label: "已启用", tone: "success" },
  configured: { label: "已设置", tone: "success" },
  disabled: { label: "已禁用", tone: "neutral" },
  unconfigured: { label: "未设置", tone: "neutral" },
  connected: { label: "已连接", tone: "success" },
  online: { label: "在线", tone: "success" },
  offline: { label: "离线", tone: "neutral" },
  disconnected: { label: "未连接", tone: "neutral" },
  suspended: { label: "已挂起", tone: "warning" },
  revoked: { label: "已吊销", tone: "danger" },
  // Health
  healthy: { label: "健康", tone: "success" },
  degraded: { label: "降级", tone: "warning" },
  unhealthy: { label: "不健康", tone: "danger" },
};

export function statusMeta(raw: string): StatusMeta {
  const key = raw.trim().toLowerCase();
  const hit = STATUS_MAP[key];
  if (hit !== undefined) return hit;
  return { label: raw, tone: "neutral" };
}

export function statusLabelFor(raw: string): string {
  return statusMeta(raw).label;
}

export function statusToneFor(raw: string): StatusTone {
  return statusMeta(raw).tone;
}

/** Known run statuses accepted by GET /panel/api/runs?status=. */
export const RUN_STATUSES = [
  "accepted",
  "queued",
  "running",
  "succeeded",
  "failed",
  "timed_out",
  "rejected",
] as const;
