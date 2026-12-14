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

export function deriveCompletionToken(secret: string, executionId: string): Promise<string> {
  return hmacSha256Bytes(secret, executionId).then((bytes) => base64urlEncode(bytes));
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
): Promise<boolean> {
  if (token === "") return false;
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

/** Alias matching the shape named in implementation plan §5. */
export const buildMcpServerConfig = buildExecutionCapabilityMcpServer;
