import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { makeTestContext, type TestContext } from "../../../test/helpers";
import { listProjects, saveConfig } from "../../config/store";
import type { PanelPageContext } from "../services";
import { handleConfigPost } from "./config";

// R11: stored YAML must never break out of the <pre> in the version-conflict
// view or out of the editor <textarea>, even when it contains markup that
// looks like the closing tag.

function yamlWithPrompt(promptText: string): string {
  return stringify({
    repo: "owner/repo",
    environments: [
      { name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" },
    ],
    triggers: [
      {
        name: "fix",
        on: "github.issue_comment_created",
        max_runtime: "2h",
        filters: { pattern: "@forge", from_users: ["me"] },
        steps: [
          {
            id: "fix",
            environment: "linux",
            max_runtime: "1h",
            idle_timeout: "10m",
            agent: { provider: "claude" },
            prompt: [{ text: promptText }],
          },
        ],
      },
    ],
  });
}

function pageContext(
  ctx: TestContext,
  fields: Record<string, string>,
): PanelPageContext {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return {
    ctx,
    // Config handlers read SQL/form only; no service is consulted on the
    // save/conflict path.
    services: {} as PanelPageContext["services"],
    env: {},
    email: "me@example.com",
    secretFlags: { webhookSecretSet: true, pepperSet: true, completionSecretSet: true },
    url: new URL("https://hub.test/panel/config"),
    form,
  };
}

describe("config page: stored YAML escaping (R11)", () => {
  it("escapes </pre><script> in the conflict view and </textarea> in the editor", async () => {
    const ctx = makeTestContext();
    const saved = saveConfig(ctx, {
      yaml: yamlWithPrompt("current </pre><script>alert(1)</script>"),
      author: "me@example.com",
      note: null,
      baseVersion: null,
    });
    if (!saved.ok) throw new Error(`seed save failed: ${JSON.stringify(saved)}`);
    const project = listProjects(ctx.sql)[0]!;
    expect(project.activeVersion).toBe(1);

    // Stale base_version (0) -> conflict render: the current (stored) YAML is
    // shown in a <pre>, the submitted YAML stays in the editor <textarea>.
    const result = handleConfigPost(
      pageContext(ctx, {
        yaml: yamlWithPrompt("submitted </textarea><script>alert(2)</script>"),
        note: "",
        action: "save",
        base_version: "0",
      }),
      project.id,
    );
    const body = await result.response.text();

    // Conflict <pre>: stored YAML is escaped, never raw markup.
    expect(body).not.toContain("</pre><script>alert(1)</script>");
    expect(body).not.toContain("<script>alert(1)</script>");
    expect(body).toContain("&lt;/pre&gt;&lt;script&gt;alert(1)&lt;/script&gt;");

    // Editor <textarea>: submitted YAML cannot close the textarea early.
    expect(body).not.toContain("</textarea><script>alert(2)</script>");
    expect(body).not.toContain("<script>alert(2)</script>");
    expect(body).toContain("&lt;/textarea&gt;&lt;script&gt;alert(2)&lt;/script&gt;");
  });
});
