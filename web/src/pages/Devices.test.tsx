import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PairingDialog, RevokeDialog } from "./Devices";
import type { DeviceSummary } from "../../../src/panel/api/types";

const PAIRING_KEY = "pk-one-time-secret";
const PAIRING_COMMAND = `paseo hub connect --api-key ${PAIRING_KEY}`;

function fakeResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const baseDevice: DeviceSummary = {
  id: "device-1",
  slug: "linux-box",
  name: "Linux Box",
  hostname: "box.local",
  platform: "linux",
  version: "1.2.3",
  permissions: ["hub.execute"],
  canExecute: true,
  status: "active",
  generation: 1,
  maxConcurrent: 2,
  connected: true,
  lastSeenAt: Date.now(),
  createdAt: Date.now(),
  runningCount: 0,
  queuedCount: 0,
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/panel/api/devices/pairing-keys" && init?.method === "POST") {
      return fakeResponse(200, {
        key: PAIRING_KEY,
        expiresAt: Date.now() + 600_000,
        command: PAIRING_COMMAND,
      });
    }
    if (url === "/panel/api/devices/device-1/revoke" && init?.method === "POST") {
      return fakeResponse(200, { ok: true, deviceId: "device-1", slug: "linux-box" });
    }
    return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PairingDialog", () => {
  it("shows the one-time command once and clears it on close", async () => {
    const onClose = vi.fn();
    render(() => <PairingDialog open={true} onClose={onClose} />);

    fireEvent.click(screen.getByRole("button", { name: /生成配对码/ }));

    await waitFor(() => {
      expect(document.body.textContent).toContain(PAIRING_COMMAND);
    });
    expect(screen.queryByText(/剩余时间/)).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(PAIRING_COMMAND)).toBeNull();
    expect(document.body.textContent).not.toContain(PAIRING_KEY);
    expect(document.body.textContent).not.toContain(PAIRING_COMMAND);
  });
});

describe("RevokeDialog", () => {
  it("keeps the confirm button disabled until the typed slug matches exactly", async () => {
    const onClose = vi.fn();
    const onDone = vi.fn();
    render(
      () => (
        <RevokeDialog device={baseDevice} open={true} onClose={onClose} onDone={onDone} />
      ),
    );

    const confirm = screen.getByRole("button", { name: "确认吊销" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);

    const input = screen.getByLabelText(/输入设备 slug/) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "wrong-slug" } });
    await waitFor(() => {
      expect(input.value).toBe("wrong-slug");
    });
    expect(confirm.disabled).toBe(true);

    fireEvent.input(input, { target: { value: "linux-box" } });
    await waitFor(() => {
      expect(confirm.disabled).toBe(false);
    });

    fireEvent.click(confirm);
    await waitFor(() => {
      expect(onDone).toHaveBeenCalledTimes(1);
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    expect(fetchMock).toHaveBeenCalledWith(
      "/panel/api/devices/device-1/revoke",
      expect.objectContaining({ method: "POST" }),
    );
    const init = (fetchMock.mock.calls as Array<[string, RequestInit]>)[0]![1];
    expect(JSON.parse(String(init.body))).toEqual({ confirmSlug: "linux-box" });
    expect((init.headers as Record<string, string>)["x-forge-csrf"]).toBe("1");
  });
});
