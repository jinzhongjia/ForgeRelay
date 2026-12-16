import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { ingest } from "./ingest";

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: "created",
    installation: { id: 42 },
    repository: { id: 123, full_name: "owner/repo" },
    sender: { login: "me", type: "User" },
    issue: { number: 7, title: "Bug", body: "body" },
    comment: { id: 99, body: "@forge fix", user: { login: "me" } },
    ...overrides,
  };
}

function count(ctx: TestContext, table: string): number {
  return ctx.sql.one<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`)?.c ?? 0;
}

describe("ingest", () => {
  it("claims the receipt and registers pending work in one step", () => {
    const ctx = makeTestContext();
    const result = ingest(ctx, {
      deliveryId: "delivery-1",
      eventName: "issue_comment",
      signatureHash: "sig-1",
      payload: payload(),
    });
    expect(result).toEqual({ status: "accepted" });
    expect(count(ctx, "receipts")).toBe(1);
    expect(count(ctx, "pending_work")).toBe(1);

    const receipt = ctx.sql.one<{
      status: string;
      installation_id: number;
      repository_id: number;
      repository_full_name: string;
      sender_login: string;
      action: string;
      received_at: number;
    }>(
      "SELECT status, installation_id, repository_id, repository_full_name, sender_login, action, received_at FROM receipts",
    );
    expect(receipt).toMatchObject({
      status: "received",
      installation_id: 42,
      repository_id: 123,
      repository_full_name: "owner/repo",
      sender_login: "me",
      action: "created",
      received_at: ctx.now(),
    });
  });

  it("the same delivery 20 times yields exactly one receipt", () => {
    const ctx = makeTestContext();
    const statuses: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      statuses.push(
        ingest(ctx, {
          deliveryId: "delivery-1",
          eventName: "issue_comment",
          signatureHash: "sig-1",
          payload: payload(),
        }).status,
      );
    }
    expect(statuses[0]).toBe("accepted");
    expect(statuses.slice(1).every((status) => status === "duplicate")).toBe(true);
    expect(count(ctx, "receipts")).toBe(1);
    expect(count(ctx, "pending_work")).toBe(1);
  });

  it("a signature-hash duplicate under a new delivery id is rejected", () => {
    const ctx = makeTestContext();
    expect(
      ingest(ctx, {
        deliveryId: "delivery-1",
        eventName: "issue_comment",
        signatureHash: "same-sig",
        payload: payload(),
      }).status,
    ).toBe("accepted");
    expect(
      ingest(ctx, {
        deliveryId: "delivery-2",
        eventName: "issue_comment",
        signatureHash: "same-sig",
        payload: payload(),
      }),
    ).toEqual({ status: "duplicate" });
    expect(count(ctx, "receipts")).toBe(1);
  });

  it("extracts fields defensively from sparse payloads", () => {
    const ctx = makeTestContext();
    const result = ingest(ctx, {
      deliveryId: "delivery-sparse",
      eventName: "push",
      signatureHash: "sig-sparse",
      payload: { ref: "refs/heads/main" },
    });
    expect(result.status).toBe("accepted");
    const receipt = ctx.sql.one<{
      installation_id: number | null;
      repository_full_name: string | null;
      sender_login: string | null;
      action: string | null;
    }>("SELECT installation_id, repository_full_name, sender_login, action FROM receipts");
    expect(receipt).toEqual({
      installation_id: null,
      repository_full_name: null,
      sender_login: null,
      action: null,
    });
  });
});
