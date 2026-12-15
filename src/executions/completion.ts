import {
  base64urlEncode,
  hmacSha256Bytes,
  sha256Bytes,
  timingSafeEqual,
} from "../security/crypto";

// Execution completion tokens (design §4.2, ported from upstream
// `.reference/hub/src/agent-executions/completion-token.ts`):
//   token = HMAC-SHA256(completionSecret, executionId), base64url
// Only sha256(token) (base64url) is stored in executions.completion_token_hash.

export async function deriveCompletionToken(
  secret: string,
  executionId: string,
): Promise<string> {
  // F2: an empty completion secret must never derive (or mint) tokens.
  if (!secret) {
    throw new Error("hub_secrets_unconfigured: completionSecret is empty");
  }
  const bytes = await hmacSha256Bytes(secret, executionId);
  return base64urlEncode(bytes);
}

/** Upstream name. */
export const deriveAgentExecutionCompletionToken = deriveCompletionToken;

export async function hashCompletionToken(token: string): Promise<string> {
  return base64urlEncode(await sha256Bytes(token));
}

/** Upstream name. */
export const hashAgentExecutionCompletionToken = hashCompletionToken;

export async function verifyCompletionToken(
  token: string,
  expectedHash: string,
  secret?: string,
): Promise<boolean> {
  if (token === "" || expectedHash === "") return false;
  // F2: when a caller supplies the completion secret, an empty one refuses
  // verification (fail closed) rather than accepting on a known-empty key.
  if (secret !== undefined && !secret) return false;
  const actual = await hashCompletionToken(token);
  return timingSafeEqual(actual, expectedHash);
}

/** Upstream name. */
export const verifyAgentExecutionCompletionToken = verifyCompletionToken;

export interface ExecutionMcpServerConfig {
  type: "http";
  url: string;
  headers: Record<string, string>;
}

export function buildExecutionCapabilityMcpServer(input: {
  executionId: string;
  completionToken: string;
  publicBaseUrl: string;
}): ExecutionMcpServerConfig {
  const base = input.publicBaseUrl.endsWith("/")
    ? input.publicBaseUrl.slice(0, -1)
    : input.publicBaseUrl;
  return {
    type: "http",
    url: `${base}/agent-executions/${encodeURIComponent(input.executionId)}/mcp`,
    headers: { Authorization: `Bearer ${input.completionToken}` },
  };
}

/** MCP server config for a conversation-continuity session endpoint. */
export function buildSessionCapabilityMcpServer(input: {
  sessionId: string;
  capabilityToken: string;
  publicBaseUrl: string;
}): ExecutionMcpServerConfig {
  const base = input.publicBaseUrl.endsWith("/")
    ? input.publicBaseUrl.slice(0, -1)
    : input.publicBaseUrl;
  return {
    type: "http",
    url: `${base}/agent-sessions/${encodeURIComponent(input.sessionId)}/mcp`,
    headers: { Authorization: `Bearer ${input.capabilityToken}` },
  };
}

/** Alias matching the shape named in implementation plan §5. */
export const buildMcpServerConfig = buildExecutionCapabilityMcpServer;
