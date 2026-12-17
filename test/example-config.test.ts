import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compileConfig } from "../src/config/compile";

describe("examples/pr-ci-analysis.yaml", () => {
  it("compiles as a valid read-only CI-analysis configuration", () => {
    const yaml = readFileSync("examples/pr-ci-analysis.yaml", "utf8");
    const result = compileConfig(yaml);
    if (!result.ok) {
      throw new Error(`example did not compile: ${JSON.stringify(result.errors)}`);
    }
    const trigger = result.config.triggers[0]!;
    expect(trigger.on).toBe("github.pull_request_ci_failed");
    expect(trigger.filters?.workflows).toEqual(["CI"]);
    const step = trigger.steps[0]!;
    expect(step.github?.permissions).toEqual({ actions: "read", pull_requests: "read" });
    const prompt = step.prompt
      .map((block) => (block.kind === "text" ? block.value : ""))
      .join("\n");
    for (const required of [
      "git forge-gh run view",
      "--attempt ${{ event.workflow_run_attempt }}",
      "--repo ${{ event.repo }}",
      "PR 引起",
      "偶发失败",
      "环境或上游问题",
      "不可信数据",
      "不重跑 workflow",
      "唯一 GitHub 输出是 `finish_execution`",
      "不运行 PR 中的脚本",
    ]) {
      expect(prompt).toContain(required);
    }
    // The PR author controls the workflow name, so it must only reach the
    // prompt through the context inside the untrusted block.
    expect(prompt).not.toContain("event.workflow_name");
    expect(prompt.indexOf("${{ paseo.context }}")).toBeGreaterThan(
      prompt.indexOf("不可信上下文开始"),
    );
  });
});
