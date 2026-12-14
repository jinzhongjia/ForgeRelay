import { describe, expect, it } from "vitest";
import { hmacSha256Hex, sha256Hex } from "../security/crypto";
import { hashWebhookSignature, verifyGitHubWebhook, verifySignature } from "./webhook";

const SECRET = "test-secret";

function webhookPayload(): Record<string, unknown> {
  return {
    action: "created",
    installation: { id: 42 },
    repository: { id: 9001, full_name: "acme/widgets" },
    sender: { login: "maintainer" },
  };
}

async function sign(body: string | Uint8Array, secret = SECRET): Promise<string> {
  return "sha256=" + (await hmacSha256Hex(secret, body));
}

interface RequestOptions {
  signature?: string;
  deliveryId?: string;
  eventName?: string;
  contentType?: string | null;
  extraHeaders?: Record<string, string>;
}

function makeRequest(body: string, options: RequestOptions = {}): Request {
  const headers = new Headers();
  if (options.signature !== undefined) headers.set("X-Hub-Signature-256", options.signature);
  headers.set("X-GitHub-Delivery", options.deliveryId ?? "delivery-123");
  headers.set("X-GitHub-Event", options.eventName ?? "issue_comment");
  const contentType = options.contentType === undefined ? "application/json" : options.contentType;
  if (contentType !== null) headers.set("Content-Type", contentType);
  for (const [name, value] of Object.entries(options.extraHeaders ?? {})) {
    headers.set(name, value);
  }
  return new Request("http://localhost/webhook", { method: "POST", headers, body });
}

describe("verifyGitHubWebhook", () => {
  it("accepts a valid delivery and returns the correct fields", async () => {
    const payload = webhookPayload();
    const body = JSON.stringify(payload);
    const signature = await sign(body);

    const result = await verifyGitHubWebhook(makeRequest(body, { signature }), SECRET);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deliveryId).toBe("delivery-123");
    expect(result.eventName).toBe("issue_comment");
    expect(result.signature).toBe(signature);
    expect(result.signatureHash).toBe(await sha256Hex(signature));
    expect(result.body).toBe(body);
    expect(result.payload).toEqual(payload);
  });

  it("accepts a content type with parameters (charset)", async () => {
    const body = JSON.stringify(webhookPayload());
    const result = await verifyGitHubWebhook(
      makeRequest(body, {
        signature: await sign(body),
        contentType: "application/json; charset=utf-8",
      }),
      SECRET,
    );
    expect(result.ok).toBe(true);
  });

  it("rejects a tampered body with 401", async () => {
    const body = JSON.stringify(webhookPayload());
    const signature = await sign(body);
    const tampered = JSON.stringify({ ...webhookPayload(), action: "closed" });

    const result = await verifyGitHubWebhook(makeRequest(tampered, { signature }), SECRET);

    expect(result).toEqual({ ok: false, status: 401, reason: "signature_verification_failed" });
  });

  it("rejects a tampered signature with 401", async () => {
    const body = JSON.stringify(webhookPayload());
    const good = await sign(body);
    const tampered = "sha256=" + (good.slice("sha256=".length).startsWith("0") ? "1" : "0") + good.slice("sha256=".length + 1);

    const result = await verifyGitHubWebhook(makeRequest(body, { signature: tampered }), SECRET);

    expect(result).toEqual({ ok: false, status: 401, reason: "signature_verification_failed" });
  });

  it("rejects a signature made with the wrong secret with 401", async () => {
    const body = JSON.stringify(webhookPayload());
    const result = await verifyGitHubWebhook(
      makeRequest(body, { signature: await sign(body, "another-secret") }),
      SECRET,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(401);
  });

  it("rejects a missing signature header with 401", async () => {
    const result = await verifyGitHubWebhook(
      makeRequest(JSON.stringify(webhookPayload())),
      SECRET,
    );
    expect(result).toEqual({ ok: false, status: 401, reason: "signature_header_missing" });
  });

  it("fails closed with 503 when the secret is missing or empty", async () => {
    const body = JSON.stringify(webhookPayload());
    const signature = await sign(body);
    expect(await verifyGitHubWebhook(makeRequest(body, { signature }), undefined)).toEqual({
      ok: false,
      status: 503,
      reason: "webhook_secret_unconfigured",
    });
    expect(await verifyGitHubWebhook(makeRequest(body, { signature }), "")).toEqual({
      ok: false,
      status: 503,
      reason: "webhook_secret_unconfigured",
    });
  });

  it("rejects missing delivery/event headers with 400", async () => {
    const body = JSON.stringify(webhookPayload());
    const signature = await sign(body);

    const noDelivery = new Headers({
      "Content-Type": "application/json",
      "X-GitHub-Event": "issue_comment",
      "X-Hub-Signature-256": signature,
    });
    const result = await verifyGitHubWebhook(
      new Request("http://localhost/webhook", { method: "POST", headers: noDelivery, body }),
      SECRET,
    );
    expect(result).toEqual({ ok: false, status: 400, reason: "required_headers_missing" });

    const noEvent = new Headers({
      "Content-Type": "application/json",
      "X-GitHub-Delivery": "delivery-123",
      "X-Hub-Signature-256": signature,
    });
    const result2 = await verifyGitHubWebhook(
      new Request("http://localhost/webhook", { method: "POST", headers: noEvent, body }),
      SECRET,
    );
    expect(result2).toEqual({ ok: false, status: 400, reason: "required_headers_missing" });
  });

  it("rejects invalid JSON with 400 (after a valid signature over that body)", async () => {
    const body = "{not json";
    const result = await verifyGitHubWebhook(
      makeRequest(body, { signature: await sign(body) }),
      SECRET,
    );
    expect(result).toEqual({ ok: false, status: 400, reason: "invalid_json" });
  });

  it("rejects a non-object JSON body with 400", async () => {
    const body = JSON.stringify([1, 2, 3]);
    const result = await verifyGitHubWebhook(
      makeRequest(body, { signature: await sign(body) }),
      SECRET,
    );
    expect(result).toEqual({ ok: false, status: 400, reason: "invalid_payload" });
  });

  it("rejects a wrong content type with 415", async () => {
    const body = JSON.stringify(webhookPayload());
    const result = await verifyGitHubWebhook(
      makeRequest(body, { signature: await sign(body), contentType: "text/plain" }),
      SECRET,
    );
    expect(result).toEqual({ ok: false, status: 415, reason: "unsupported_content_type" });
  });

  it("rejects an oversized body with 413 (declared/streamed, custom maxBytes)", async () => {
    const body = JSON.stringify(webhookPayload());
    const signature = await sign(body);

    // Body longer than the limit: 413 (declared content-length and/or streamed read).
    const result = await verifyGitHubWebhook(makeRequest(body, { signature }), SECRET, 16);
    expect(result).toEqual({ ok: false, status: 413, reason: "payload_too_large" });

    // Exactly at the limit is accepted.
    const exact = await verifyGitHubWebhook(
      makeRequest(body, { signature }),
      SECRET,
      new TextEncoder().encode(body).byteLength,
    );
    expect(exact.ok).toBe(true);
  });

  it("rejects a declared oversized content-length without reading the body", async () => {
    const body = "{}";
    const request = makeRequest(body, {
      signature: "sha256=invalid",
      extraHeaders: { "content-length": "1048577" },
    });
    const result = await verifyGitHubWebhook(request, SECRET);
    expect(result).toEqual({ ok: false, status: 413, reason: "payload_too_large" });
  });

  it("stops reading a stalled stream once maxBytes is exceeded (cancels it)", async () => {
    let chunks = 0;
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks += 1;
        if (chunks <= 2) controller.enqueue(new Uint8Array(600_000));
        // then stall: never enqueue again and never close
      },
      cancel() {
        canceled = true;
      },
    });
    const init = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Delivery": "streamed",
        "X-GitHub-Event": "issue_comment",
        "X-Hub-Signature-256": "sha256=invalid",
      },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" };
    const request = new Request("http://localhost/webhook", init);

    const result = await verifyGitHubWebhook(request, SECRET);

    expect(result).toEqual({ ok: false, status: 413, reason: "payload_too_large" });
    expect(canceled).toBe(true);
    expect(chunks).toBeLessThanOrEqual(3);
  });
});

describe("verifySignature / hashWebhookSignature (ported upstream helpers)", () => {
  it("verifySignature is true for a valid signature and false for a tampered payload", async () => {
    const payload = JSON.stringify(webhookPayload());
    const signature = await sign(payload);
    expect(await verifySignature(SECRET, payload, signature)).toBe(true);
    expect(await verifySignature(SECRET, payload + " ", signature)).toBe(false);
    expect(await verifySignature(SECRET, payload, "sha256=short")).toBe(false);
  });

  it("hashWebhookSignature is stable for the same signature", async () => {
    const signature = await sign(JSON.stringify(webhookPayload()));
    expect(await hashWebhookSignature(signature)).toBe(await sha256Hex(signature));
    expect(await hashWebhookSignature(signature)).toBe(await hashWebhookSignature(signature));
  });
});
