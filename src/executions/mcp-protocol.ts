// Pure MCP protocol-era helpers (issue #4). The endpoint behavior is
// described in paseo-hub-cloudflare-plan.md §2.2 / docs/implementation-plan.md
// §5: legacy JSON-RPC versions coexist with the stateless 2026-07-28 era.
// Nothing here touches storage, time, or the network.

export const MCP_MODERN_PROTOCOL_VERSION = "2026-07-28";

/** Supported legacy MCP protocol versions, newest first. */
export const MCP_LEGACY_PROTOCOL_VERSIONS: readonly string[] = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

export const MCP_PROTOCOL_VERSION_FALLBACK = MCP_LEGACY_PROTOCOL_VERSIONS[0] as string;

/** Modern negotiators see the modern version plus every legacy version, newest first. */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  MCP_MODERN_PROTOCOL_VERSION,
  ...MCP_LEGACY_PROTOCOL_VERSIONS,
];

export const MCP_SERVER_INFO = { name: "forge-relay", version: "1.0.0" } as const;

export const MCP_MODERN_CACHE_TTL_MS = 300_000;
export const MCP_MODERN_CACHE_SCOPE = "private";

export const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
export const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
export const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

const MAX_REQUESTED_VERSION_CHARS = 64;

export type ProtocolEra = "legacy" | "modern";

export interface ModernRequest {
  kind: "request";
  id: string | number;
  method: string;
  params: Record<string, unknown>;
}

export type ModernValidation =
  | ModernRequest
  | { kind: "notification" }
  | {
      kind: "error";
      status: number;
      id: string | number | null;
      code: number;
      message: string;
      data?: Record<string, unknown>;
    };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Legacy initialize negotiation; never claims the modern 2026-07-28 version. */
export function negotiateLegacyProtocolVersion(requested: unknown): string {
  return typeof requested === "string" && MCP_LEGACY_PROTOCOL_VERSIONS.includes(requested)
    ? requested
    : MCP_PROTOCOL_VERSION_FALLBACK;
}

/**
 * Era selection after authentication and JSON parse:
 * initialize is always legacy; otherwise modern when `_meta` carries the
 * protocolVersion key or the MCP-Protocol-Version header is 2026-07-28.
 */
export function selectProtocolEra(protocolHeader: string | null, body: unknown): ProtocolEra {
  if (isRecord(body) && body.method === "initialize") return "legacy";
  if (isRecord(body)) {
    const params = isRecord(body.params) ? body.params : undefined;
    const meta = params !== undefined && isRecord(params._meta) ? params._meta : undefined;
    if (meta !== undefined && Object.prototype.hasOwnProperty.call(meta, META_PROTOCOL_VERSION)) {
      return "modern";
    }
  }
  return protocolHeader === MCP_MODERN_PROTOCOL_VERSION ? "modern" : "legacy";
}

function sameOrigin(originHeader: string, publicUrl: string): boolean {
  try {
    return new URL(originHeader).origin === new URL(publicUrl).origin;
  } catch {
    return false;
  }
}

/**
 * Decode an Mcp-Name header. Values encoded as `=?base64?…?=` are base64
 * UTF-8; malformed/invalid encoding returns undefined (treated as mismatch).
 */
export function decodeMcpNameHeader(raw: string): string | undefined {
  if (!raw.startsWith("=?base64?")) return raw;
  const match = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/u.exec(raw);
  if (match === null) return undefined;
  try {
    const binary = atob(match[1] as string);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return undefined;
  }
}

export interface ModernValidationInput {
  publicUrl: string;
  originHeader: string | null;
  protocolVersionHeader: string | null;
  methodHeader: string | null;
  nameHeader: string | null;
  body: unknown;
}

/** Validate a modern-era body/headers in the order fixed by issue #4. */
export function validateModernRequest(input: ModernValidationInput): ModernValidation {
  const { body } = input;
  if (!isRecord(body)) {
    return {
      kind: "error",
      status: 400,
      id: null,
      code: -32600,
      message: "Invalid Request: expected a JSON object",
    };
  }

  // Notifications (no id member) are accepted with no body.
  if (!Object.prototype.hasOwnProperty.call(body, "id")) return { kind: "notification" };

  // 1. Origin, when present, must be the public Hub origin.
  if (input.originHeader !== null && !sameOrigin(input.originHeader, input.publicUrl)) {
    return {
      kind: "error",
      status: 403,
      id: null,
      code: -32600,
      message: "Forbidden origin",
    };
  }

  const rawId = body.id;
  if (typeof rawId !== "string" && typeof rawId !== "number") {
    return {
      kind: "error",
      status: 400,
      id: null,
      code: -32600,
      message: "Invalid Request: id must be a string or number",
    };
  }
  const id = rawId;

  const params = isRecord(body.params) ? body.params : {};
  const meta = isRecord(params._meta) ? params._meta : {};
  const method = typeof body.method === "string" ? body.method : "";

  // 2. Header mirrors of request metadata.
  const protocolVersion = meta[META_PROTOCOL_VERSION];
  const headerMismatch =
    input.protocolVersionHeader === null ||
    typeof protocolVersion !== "string" ||
    input.protocolVersionHeader !== protocolVersion ||
    typeof body.method !== "string" ||
    input.methodHeader === null ||
    input.methodHeader !== method ||
    (method === "tools/call" &&
      (typeof params.name !== "string" ||
        input.nameHeader === null ||
        decodeMcpNameHeader(input.nameHeader) !== params.name));
  if (headerMismatch) {
    return {
      kind: "error",
      status: 400,
      id,
      code: -32020,
      message: "MCP protocol headers do not match the request",
    };
  }

  // 3. Version must be the modern one.
  const version = protocolVersion as string;
  if (version !== MCP_MODERN_PROTOCOL_VERSION) {
    return {
      kind: "error",
      status: 400,
      id,
      code: -32022,
      message: "Unsupported MCP protocol version",
      data: {
        supported: MCP_SUPPORTED_PROTOCOL_VERSIONS,
        requested: version.slice(0, MAX_REQUESTED_VERSION_CHARS),
      },
    };
  }

  // 4. clientCapabilities must be an object; clientInfo is optional/ignored.
  if (!isRecord(meta[META_CLIENT_CAPABILITIES])) {
    return {
      kind: "error",
      status: 400,
      id,
      code: -32602,
      message: "Invalid params: clientCapabilities must be an object",
    };
  }

  // 5. Only these three methods exist in the modern era.
  if (method !== "server/discover" && method !== "tools/list" && method !== "tools/call") {
    return {
      kind: "error",
      status: 404,
      id,
      code: -32601,
      message: `Method not found: ${method}`,
    };
  }

  return { kind: "request", id, method, params };
}

/** Every modern result carries resultType and serverInfo metadata. */
export function decorateModernResult(result: Record<string, unknown>): Record<string, unknown> {
  const existingMeta = isRecord(result._meta) ? result._meta : {};
  return {
    ...result,
    resultType: "complete",
    _meta: {
      ...existingMeta,
      [META_SERVER_INFO]: MCP_SERVER_INFO,
    },
  };
}
