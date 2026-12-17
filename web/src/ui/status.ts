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
  // Receipt statuses share the run-status colors: received ≈ accepted
  // (info), processed ≈ succeeded (success), dropped ≈ queued-ish
  // attention state (warning).
  processed: { label: "已处理", tone: "success" },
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

// --- Routing sources (routing_decisions.source) --------------------------------
// Human labels for the enum; the raw value rides in the pill's title.
// Unknown sources fall back to the raw text with a neutral tone.

const ROUTING_SOURCE_MAP: Readonly<Record<string, StatusMeta>> = {
  explicit: { label: "显式指定", tone: "info" },
  label: { label: "标签", tone: "info" },
  single: { label: "唯一候选", tone: "success" },
  ai: { label: "AI 判断", tone: "info" },
  default: { label: "默认设备", tone: "neutral" },
};

export function routingSourceMeta(raw: string): StatusMeta {
  const hit = ROUTING_SOURCE_MAP[raw.trim().toLowerCase()];
  return hit !== undefined ? hit : { label: raw, tone: "neutral" };
}

export function routingSourceLabelFor(raw: string): string {
  return routingSourceMeta(raw).label;
}

// --- Run/execution error codes ---------------------------------------------------
// Human labels for stored error codes; unknown codes render raw.

const ERROR_CODE_MAP: Readonly<Record<string, string>> = {
  stopped_by_user: "已被手动停止",
  superseded_by_newer_message: "已被新消息取代",
  superseded_by_newer_push: "已被更新的推送取代",
  cancelled_by_panel: "已取消排队",
  run_timeout: "运行超时",
  startup_timeout: "启动超时",
  step_hard_timeout: "步骤执行超时",
  step_idle_timeout: "步骤空闲超时",
  agent_interrupted: "Agent 被中断",
  agent_create_failed: "Agent 创建失败",
  agent_message_failed: "提示词发送失败",
  workspace_restore_failed: "工作区恢复失败",
  workspace_recovery_failed: "工作区恢复失败",
  github_token_mint_failed: "GitHub 令牌签发失败",
  github_token_lease_failed: "GitHub 令牌租约失败",
};

export function errorCodeLabelFor(raw: string): string {
  const hit = ERROR_CODE_MAP[raw.trim().toLowerCase()];
  return hit ?? raw;
}

// --- Receipt drop reasons (receipts.drop_reason) ---------------------------------
// One mapping, reused by GitHub receipts and the inbox. Unknown reasons
// ("others") render as the raw value.

const DROP_REASON_MAP: Readonly<Record<string, StatusMeta>> = {
  no_match: { label: "未匹配触发器", tone: "warning" },
  no_project: { label: "无对应配置", tone: "warning" },
  hub_reply: { label: "Hub 自身回帖", tone: "neutral" },
  repo_disabled: { label: "仓库已禁用", tone: "warning" },
  installation_event: { label: "安装事件", tone: "neutral" },
  invocation_rejected: { label: "参数被拒", tone: "danger" },
  invalid_event: { label: "无法解析", tone: "danger" },
  ci_action_ignored: { label: "CI 未完成", tone: "neutral" },
  ci_not_pull_request: { label: "非 PR 触发 CI", tone: "neutral" },
  ci_conclusion_ignored: { label: "CI 结果无需处理", tone: "neutral" },
  ci_payload_incomplete: { label: "CI 数据不完整", tone: "danger" },
  ci_pr_not_found: { label: "未找到对应 PR", tone: "warning" },
  ci_pr_ambiguous: { label: "对应 PR 不唯一", tone: "warning" },
  ci_pr_head_moved: { label: "PR 已有新提交", tone: "warning" },
  stale_push: { label: "过期推送", tone: "neutral" },
  error: { label: "处理出错", tone: "danger" },
};

export function dropReasonMeta(raw: string): StatusMeta {
  const hit = DROP_REASON_MAP[raw.trim().toLowerCase()];
  return hit !== undefined ? hit : { label: raw, tone: "neutral" };
}

export function dropReasonLabelFor(raw: string): string {
  return dropReasonMeta(raw).label;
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
  "cancelled",
] as const;
