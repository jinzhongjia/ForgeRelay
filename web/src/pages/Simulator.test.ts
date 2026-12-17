import { describe, expect, it } from "vitest";
import { translateForLocale } from "../i18n";
import type { MessageParams } from "../../../src/i18n/core/messages";
import { extractTriggers, simulatorReasonText } from "./Simulator";

const zhT = (key: Parameters<typeof translateForLocale>[1], params?: MessageParams) =>
  translateForLocale("zh-CN", key, params);
const enT = (key: Parameters<typeof translateForLocale>[1], params?: MessageParams) =>
  translateForLocale("en", key, params);

describe("simulator reason localization", () => {
  it("localizes structured event mismatch reasons and hides machine metadata from cards", () => {
    const result = {
      perTrigger: [
        {
          name: "review",
          matched: false,
          reason: "event type mismatch: trigger is on github.pull_request_created",
          reasonCode: "event_type_mismatch",
          reasonParams: { triggerOn: "github.pull_request_created" },
          invocation: null,
          routing: null,
        },
      ],
    };
    const cards = extractTriggers(
      result,
      (index) => `trigger ${index}`,
      (entry) => simulatorReasonText(entry, zhT),
    );
    expect(cards).toHaveLength(1);
    expect(cards?.[0]?.entries).toContainEqual([
      "reason",
      "事件类型不匹配：触发器监听 github.pull_request_created",
    ]);
    expect(
      cards?.[0]?.entries.some(([key]) => key === "reasonCode" || key === "reasonParams"),
    ).toBe(false);
  });

  it("localizes structured invocation rejections in both launch locales", () => {
    const entry = {
      reason: "invocation rejected: input device must be one of the declared choices",
      reasonCode: "invocation_rejected",
      invocation: {
        status: "rejected",
        rejection: {
          code: "invalid_choice",
          inputName: "device",
          value: "foo",
          choices: ["linux"],
        },
      },
    };
    expect(simulatorReasonText(entry, zhT)).toBe(
      "调用参数被拒绝：输入 device 必须是已声明的选项之一",
    );
    expect(simulatorReasonText(entry, enT)).toBe(
      "Invocation rejected: input device must be one of the declared choices",
    );
  });

  it("keeps unknown future reason text as the safe fallback", () => {
    const entry = { reason: "future diagnostic", reasonCode: "future_code" };
    expect(simulatorReasonText(entry, zhT)).toBe("future diagnostic");
  });
});
