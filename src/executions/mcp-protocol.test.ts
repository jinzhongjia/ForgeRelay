import { describe, expect, it } from "vitest";
import {
  MCP_LEGACY_PROTOCOL_VERSIONS,
  MCP_MODERN_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION_FALLBACK,
  MCP_SERVER_INFO,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  decorateModernResult,
  decodeMcpNameHeader,
  negotiateLegacyProtocolVersion,
  selectProtocolEra,
  validateModernRequest,
  type ModernValidationInput,
} from "./mcp-protocol";

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPS = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER = "io.modelcontextprotocol/serverInfo";

function modernBody(
  method: string,
  options: {
    id?: unknown;
    omitId?: boolean;
    params?: Record<string, unknown>;
    meta?: Record<string, unknown>;
    omitMetaVersion?: boolean;
  } = {},
): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    ...(options.omitMetaVersion === true ? {} : { [META_VERSION]: MCP_MODERN_PROTOCOL_VERSION }),
    [META_CAPS]: {},
    ...options.meta,
  };
  return {
    jsonrpc: "2.0",
    ...(options.omitId === true ? {} : { id: "id" in options ? options.id : 1 }),
    method,
    params: { _meta: meta, ...options.params },
  };
}

function input(overrides: Partial<ModernValidationInput> = {}): ModernValidationInput {
  return {
    publicUrl: "https://hub.test",
    originHeader: null,
    protocolVersionHeader: MCP_MODERN_PROTOCOL_VERSION,
    methodHeader: "tools/list",
    nameHeader: null,
    body: modernBody("tools/list"),
    ...overrides,
  };
}

describe("MCP legacy version negotiation", () => {
  it("supports every legacy version newest first and falls back to 2025-11-25", () => {
    expect(MCP_LEGACY_PROTOCOL_VERSIONS).toEqual([
      "2025-11-25",
      "2025-06-18",
      "2025-03-26",
      "2024-11-05",
    ]);
    expect(MCP_PROTOCOL_VERSION_FALLBACK).toBe("2025-11-25");
    expect(MCP_SUPPORTED_PROTOCOL_VERSIONS).toEqual([
      "2026-07-28",
      "2025-11-25",
      "2025-06-18",
      "2025-03-26",
      "2024-11-05",
    ]);
    for (const version of MCP_LEGACY_PROTOCOL_VERSIONS) {
      expect(negotiateLegacyProtocolVersion(version)).toBe(version);
    }
    for (const requested of [undefined, null, 42, "2026-07-28", "2099-01-01", ""]) {
      expect(negotiateLegacyProtocolVersion(requested)).toBe("2025-11-25");
    }
  });
});

describe("MCP era selection", () => {
  it("initialize is always legacy even with modern signals", () => {
    expect(
      selectProtocolEra(MCP_MODERN_PROTOCOL_VERSION, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { _meta: { [META_VERSION]: MCP_MODERN_PROTOCOL_VERSION } },
      }),
    ).toBe("legacy");
  });

  it("selects modern on _meta protocolVersion presence or the modern header", () => {
    expect(
      selectProtocolEra(null, {
        method: "tools/list",
        params: { _meta: { [META_VERSION]: "2025-11-25" } },
      }),
    ).toBe("modern");
    expect(selectProtocolEra(MCP_MODERN_PROTOCOL_VERSION, { method: "tools/list" })).toBe("modern");
    expect(selectProtocolEra(null, { method: "server/discover" })).toBe("legacy");
    expect(selectProtocolEra("2099-01-01", { method: "tools/list" })).toBe("legacy");
    expect(selectProtocolEra(MCP_MODERN_PROTOCOL_VERSION, [])).toBe("modern");
    expect(selectProtocolEra(null, [])).toBe("legacy");
  });
});

describe("Mcp-Name decoding", () => {
  it("accepts raw names and RFC-2047-style base64 UTF-8 words", () => {
    expect(decodeMcpNameHeader("reply")).toBe("reply");
    expect(decodeMcpNameHeader("=?base64?cmVwbHk=?=")).toBe("reply");
    const unicode = "工具";
    expect(
      decodeMcpNameHeader(`=?base64?${Buffer.from(unicode, "utf8").toString("base64")}?=`),
    ).toBe(unicode);
  });

  it("rejects malformed base64 and invalid UTF-8", () => {
    expect(decodeMcpNameHeader("=?base64?%%%?=")).toBeUndefined();
    expect(decodeMcpNameHeader("=?base64?YWJj")).toBeUndefined();
    expect(decodeMcpNameHeader("=?base64?/w==?=")).toBeUndefined();
  });
});

describe("modern request validation order", () => {
  it("accepts a valid request and ignores clientInfo", () => {
    const body = modernBody("tools/call", {
      params: { name: "reply", arguments: { body: "x" } },
      meta: { "io.modelcontextprotocol/clientInfo": { name: "agent", version: "1" } },
    });
    const result = validateModernRequest(
      input({ body, methodHeader: "tools/call", nameHeader: "reply" }),
    );
    expect(result).toMatchObject({ kind: "request", id: 1, method: "tools/call" });
  });

  it("returns notifications for objects without an id", () => {
    const result = validateModernRequest(
      input({ body: modernBody("notifications/progress", { omitId: true }) }),
    );
    expect(result).toEqual({ kind: "notification" });
  });

  it("checks Origin before headers, headers before version, version before capabilities, capabilities before method", () => {
    // Bad Origin wins over missing/bad headers.
    expect(
      validateModernRequest(
        input({
          originHeader: "https://evil.test",
          protocolVersionHeader: null,
          methodHeader: null,
          body: modernBody("tools/list", { meta: { [META_VERSION]: "2025-11-25" } }),
        }),
      ),
    ).toMatchObject({ kind: "error", status: 403, id: null });

    // Header mismatch wins over unsupported version.
    expect(
      validateModernRequest(
        input({
          protocolVersionHeader: null,
          body: modernBody("tools/list", { meta: { [META_VERSION]: "2025-11-25" } }),
        }),
      ),
    ).toMatchObject({ kind: "error", status: 400, code: -32020 });

    // Unsupported version wins over missing clientCapabilities and unknown method.
    const unsupported = validateModernRequest(
      input({
        protocolVersionHeader: "2025-11-25",
        methodHeader: "ping",
        body: {
          jsonrpc: "2.0",
          id: 9,
          method: "ping",
          params: { _meta: { [META_VERSION]: "2025-11-25" } },
        },
      }),
    );
    expect(unsupported).toMatchObject({
      kind: "error",
      status: 400,
      id: 9,
      code: -32022,
      data: {
        supported: MCP_SUPPORTED_PROTOCOL_VERSIONS,
        requested: "2025-11-25",
      },
    });

    // clientCapabilities wins over unknown method.
    expect(
      validateModernRequest(
        input({
          methodHeader: "ping",
          body: {
            jsonrpc: "2.0",
            id: 3,
            method: "ping",
            params: { _meta: { [META_VERSION]: MCP_MODERN_PROTOCOL_VERSION } },
          },
        }),
      ),
    ).toMatchObject({ kind: "error", status: 400, code: -32602 });

    // Ping is method-not-found once the rest is valid.
    expect(
      validateModernRequest(input({ methodHeader: "ping", body: modernBody("ping") })),
    ).toMatchObject({ kind: "error", status: 404, code: -32601 });
  });

  it("validates ids, batches and tools/call Mcp-Name", () => {
    expect(
      validateModernRequest(input({ body: modernBody("tools/list", { id: true }) })),
    ).toMatchObject({ kind: "error", status: 400, code: -32600 });
    expect(
      validateModernRequest(input({ body: modernBody("tools/list", { id: null }) })),
    ).toMatchObject({ kind: "error", status: 400, code: -32600 });
    expect(validateModernRequest(input({ body: [] }))).toMatchObject({
      kind: "error",
      status: 400,
      code: -32600,
    });
    const body = modernBody("tools/call", { params: { name: "reply", arguments: {} } });
    expect(
      validateModernRequest(input({ body, methodHeader: "tools/call", nameHeader: null })),
    ).toMatchObject({ kind: "error", status: 400, code: -32020 });
    expect(
      validateModernRequest(
        input({ body, methodHeader: "tools/call", nameHeader: "=?base64?%%%?=" }),
      ),
    ).toMatchObject({ kind: "error", status: 400, code: -32020 });
    expect(
      validateModernRequest(
        input({
          body,
          methodHeader: "tools/call",
          nameHeader: `=?base64?${Buffer.from("reply").toString("base64")}?=`,
        }),
      ),
    ).toMatchObject({ kind: "request" });
  });

  it("caps the requested version in -32022 data at 64 characters", () => {
    const requested = "v".repeat(100);
    const result = validateModernRequest(
      input({
        protocolVersionHeader: requested,
        body: modernBody("tools/list", { meta: { [META_VERSION]: requested } }),
      }),
    );
    expect(result).toMatchObject({ kind: "error", code: -32022 });
    if (result.kind !== "error") throw new Error("expected error");
    expect(result.data?.["requested"]).toBe("v".repeat(64));
  });
});

describe("modern result decoration", () => {
  it("adds resultType and serverInfo without dropping existing _meta", () => {
    expect(decorateModernResult({ tools: [], _meta: { extra: 1 } })).toEqual({
      tools: [],
      resultType: "complete",
      _meta: { extra: 1, [META_SERVER]: MCP_SERVER_INFO },
    });
  });
});
