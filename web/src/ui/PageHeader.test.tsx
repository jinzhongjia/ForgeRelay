import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageHeader } from "./PageHeader";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PageHeader refresh button", () => {
  it("renders no refresh button without onRefresh", () => {
    render(() => <PageHeader title="设备" actions={<span>已有操作</span>} />);
    expect(screen.queryByRole("button", { name: /刷新/ })).toBeNull();
    expect(screen.getByText("已有操作")).not.toBeNull();
  });

  it("renders 刷新 first in the actions, with the reload tooltip", () => {
    render(
      () => (
        <PageHeader
          title="设备"
          onRefresh={() => undefined}
          actions={<button type="button">配对新设备</button>}
        />
      ),
    );
    const refresh = screen.getByRole("button", { name: /刷新/ }) as HTMLButtonElement;
    expect(refresh.title).toBe("重新加载本页数据");
    expect(refresh.disabled).toBe(false);
    const buttons = screen.getAllByRole("button");
    expect(buttons[0]).toBe(refresh);
    expect(screen.getByRole("button", { name: "配对新设备" })).not.toBeNull();
  });

  it("disables the button and sets aria-busy while the refresh promise is pending, then re-enables", async () => {
    let resolveRefresh: (value: unknown) => void = () => undefined;
    const onRefresh = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    render(() => <PageHeader title="设备" onRefresh={onRefresh} />);

    const refresh = screen.getByRole("button", { name: /刷新/ }) as HTMLButtonElement;
    fireEvent.click(refresh);

    await waitFor(() => {
      expect(refresh.disabled).toBe(true);
      expect(refresh.getAttribute("aria-busy")).toBe("true");
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    const icon = refresh.querySelector("svg");
    expect(icon?.getAttribute("class") ?? "").toContain("refresh-icon-spin");

    resolveRefresh(undefined);

    await waitFor(() => {
      expect(refresh.disabled).toBe(false);
      expect(refresh.getAttribute("aria-busy")).not.toBe("true");
    });
    expect(refresh.querySelector("svg")?.getAttribute("class") ?? "").not.toContain(
      "refresh-icon-spin",
    );
    // A successful manual refresh stamps the 更新于 label.
    await waitFor(() => {
      expect(document.body.textContent).toContain("更新于");
    });
  });
});
