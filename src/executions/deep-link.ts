// Pure builder for "Open in Paseo" deep links (issue #5).
//
// Both values come from daemon-reported data, so treat them as untrusted:
// only a conservative id charset/length is accepted and the output scheme
// and path shape are fixed by construction. Anything else yields null so
// callers render no link at all.

const SAFE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/u;
const MAX_ID_LENGTH = 200;

function safeIdPart(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0 || value.length > MAX_ID_LENGTH) return null;
  if (value === "." || value === "..") return null;
  if (!SAFE_ID_PATTERN.test(value)) return null;
  return value;
}

/**
 * Build the Paseo agent deep link `paseo://h/<serverId>/agent/<agentId>`,
 * or null when either id is missing, too long, "." / "..", or contains
 * anything outside `[A-Za-z0-9._:-]` (including whitespace/unicode/newlines).
 */
export function agentDeepLink(
  serverId: string | null | undefined,
  agentId: string | null | undefined,
): string | null {
  const server = safeIdPart(serverId);
  const agent = safeIdPart(agentId);
  if (server === null || agent === null) return null;
  return `paseo://h/${encodeURIComponent(server)}/agent/${encodeURIComponent(agent)}`;
}
