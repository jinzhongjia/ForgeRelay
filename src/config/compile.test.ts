import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { compileConfig, type CompileResult, type ConfigIssue } from "./compile";

type Doc = Record<string, unknown>;

function validDoc(): Doc {
  return {
    repo: "owner/repo",
    environments: [
      {
        name: "linux",
        kind: "daemon",
        daemon: "linux-box",
        cwd: "/home/me/src/repo",
        profile: "Ubuntu, main dev machine",
        worktree: { mode: "branch-off", newBranch: "forge/fix-${{ event.number }}" },
      },
      {
        name: "win",
        kind: "daemon",
        daemon: "win-box",
        cwd: "D:\\src\\repo",
        profile: "Windows 11, MSVC and PowerShell",
      },
    ],
    triggers: [
      {
        name: "fix",
        on: "github.issue_comment_created",
        max_runtime: "2h",
        filters: { pattern: "@forge", from_users: ["me"] },
        routing: {
          input: "device",
          label_prefix: "device:",
          candidates: ["linux", "win"],
          default: "linux",
          auto: { enabled: true, min_confidence: 0.6 },
        },
        steps: [
          {
            id: "fix",
            environment: "${{ routing.environment }}",
            max_runtime: "2h",
            idle_timeout: "20m",
            startup_timeout: "30m",
            agent: { provider: "claude", model: "sonnet", mode: "bypassPermissions" },
            title: "Fix #${{ event.number }}",
            prompt: [
              {
                text: "Fix ${{ event.title }} on ${{ routing.environment }} (${{ routing.daemon }})",
              },
            ],
            github: {
              permissions: { contents: "write", issues: "write", pull_requests: "write" },
            },
          },
        ],
      },
    ],
  };
}

function triggersOf(doc: Doc): Record<string, unknown>[] {
  return doc["triggers"] as Record<string, unknown>[];
}

function stepsOf(doc: Doc, triggerIndex = 0): Record<string, unknown>[] {
  return triggersOf(doc)[triggerIndex]!["steps"] as Record<string, unknown>[];
}

function compileDoc(doc: unknown): CompileResult {
  return compileConfig(stringify(doc));
}

function expectOk(result: CompileResult) {
  if (!result.ok) {
    throw new Error(`expected ok, got errors: ${JSON.stringify(result.errors)}`);
  }
  return result;
}

function expectErrors(result: CompileResult): ConfigIssue[] {
  if (result.ok) {
    throw new Error("expected errors, but compilation succeeded");
  }
  return result.errors;
}

function expectIssue(errors: ConfigIssue[], path: (string | number)[], pattern: RegExp): void {
  const found = errors.filter(
    (issue) =>
      issue.path.length === path.length &&
      issue.path.every((segment, index) => segment === path[index]) &&
      pattern.test(issue.message),
  );
  expect(found, `errors: ${JSON.stringify(errors)}`).not.toHaveLength(0);
}

const FULL_EXAMPLE_YAML = `
repo: owner/repo
environments:
  - name: linux
    kind: daemon
    daemon: linux-box
    cwd: /home/me/src/repo
    profile: "Ubuntu, main dev machine"
    worktree: { mode: branch-off, newBranch: "forge/fix-\${{ event.number }}" }
  - name: win
    kind: daemon
    daemon: win-box
    cwd: 'D:\\src\\repo'
    profile: "Windows 11, MSVC and PowerShell"
triggers:
  - name: fix
    on: github.issue_comment_created
    max_runtime: 2h
    filters: { pattern: "@forge", from_users: [me] }
    routing: { input: device, label_prefix: "device:", candidates: [linux, win], default: linux, auto: { enabled: true, min_confidence: 0.6 } }
    steps:
      - id: fix
        environment: "\${{ routing.environment }}"
        max_runtime: 2h
        idle_timeout: 20m
        startup_timeout: 30m
        agent: { provider: claude, model: sonnet, mode: bypassPermissions }
        title: "Fix #\${{ event.number }}"
        prompt: [ { text: "Fix \${{ event.title }}" } ]
        github: { permissions: { contents: write, issues: write, pull_requests: write } }
  - name: review
    on: github.pull_request_created
    max_runtime: 1h
    review_dedup: true
    filters: { author_associations: [OWNER, MEMBER] }
    steps:
      - id: review
        environment: linux
        max_runtime: 30m
        idle_timeout: 10m
        agent: { provider: claude, mode: plan }
        prompt: [ { text: "Review PR \${{ event.number }} by \${{ event.actor }}" } ]
`;

describe("compileConfig: valid documents", () => {
  it("compiles the full plan §4 example", () => {
    const result = expectOk(compileConfig(FULL_EXAMPLE_YAML));
    expect(result.warnings).toEqual([]);
    const config = result.config;
    expect(config.repo).toBe("owner/repo");
    expect(config.environments).toHaveLength(2);
    expect(config.environments[0]).toMatchObject({
      name: "linux",
      kind: "daemon",
      daemon: "linux-box",
      cwd: "/home/me/src/repo",
      profile: "Ubuntu, main dev machine",
      worktree: { mode: "branch-off", newBranch: "forge/fix-${{ event.number }}" },
    });
    expect(config.environments[1]!.profile).toContain("Windows");

    const [fix, review] = config.triggers;
    expect(fix).toMatchObject({
      name: "fix",
      on: "github.issue_comment_created",
      maxRuntimeMs: 7_200_000,
      reviewDedup: false,
      routing: {
        input: "device",
        labelPrefix: "device:",
        candidates: ["linux", "win"],
        default: "linux",
        auto: { enabled: true, minConfidence: 0.6 },
      },
    });
    expect(fix!.steps[0]).toMatchObject({
      id: "fix",
      environment: "${{ routing.environment }}",
      maxRuntimeMs: 7_200_000,
      idleTimeoutMs: 1_200_000,
      startupTimeoutMs: 1_800_000,
      prompt: [{ kind: "text", value: "Fix ${{ event.title }}" }],
      github: {
        permissions: { contents: "write", issues: "write", pull_requests: "write" },
      },
    });
    expect(review).toMatchObject({
      name: "review",
      on: "github.pull_request_created",
      reviewDedup: true,
    });
    expect(review!.routing).toBeUndefined();
    expect(review!.steps[0]!.environment).toBe("linux");
  });

  it("compiles from the object-built valid document", () => {
    const result = expectOk(compileDoc(validDoc()));
    expect(result.config.triggers[0]!.steps[0]!.prompt).toEqual([
      {
        kind: "text",
        value: "Fix ${{ event.title }} on ${{ routing.environment }} (${{ routing.daemon }})",
      },
    ]);
  });

  it("accepts ${{ inputs.X }} environments whose choices are all environments", () => {
    const doc = validDoc();
    const trigger = triggersOf(doc)[0]!;
    delete trigger["routing"];
    trigger["inputs"] = { device: { type: "string", choices: ["linux", "win"] } };
    stepsOf(doc)[0]!["environment"] = "${{ inputs.device }}";
    stepsOf(doc)[0]!["prompt"] = [{ text: "on ${{ inputs.device }}" }];
    const result = expectOk(compileDoc(doc));
    expect(result.config.triggers[0]!.steps[0]!.environment).toBe("${{ inputs.device }}");
    expect(result.config.triggers[0]!.inputs["device"]).toEqual({
      type: "string",
      required: false,
      choices: ["linux", "win"],
    });
  });

  it("defaults github permissions and routing.auto when omitted", () => {
    const doc = validDoc();
    const trigger = triggersOf(doc)[0]!;
    trigger["routing"] = { candidates: ["linux"], default: "linux" };
    stepsOf(doc)[0]!["github"] = {};
    stepsOf(doc)[0]!["prompt"] = [{ text: "plain" }];
    const result = expectOk(compileDoc(doc));
    expect(result.config.triggers[0]!.routing).toEqual({
      candidates: ["linux"],
      default: "linux",
      auto: { enabled: false, minConfidence: 0.6 },
    });
    expect(result.config.triggers[0]!.steps[0]!.github).toEqual({
      permissions: { contents: "read" },
    });
  });

  it("defaults step background to false and compiles true when authored (Fix 4)", () => {
    const doc = validDoc();
    const result = expectOk(compileDoc(doc));
    expect(result.config.triggers[0]!.steps[0]!.background).toBe(false);

    const doc2 = validDoc();
    stepsOf(doc2)[0]!["background"] = true;
    const result2 = expectOk(compileDoc(doc2));
    expect(result2.config.triggers[0]!.steps[0]!.background).toBe(true);
  });

  it("defaults step auto_archive to false (backward compatible) and compiles true when authored", () => {
    const doc = validDoc();
    const result = expectOk(compileDoc(doc));
    expect(result.config.triggers[0]!.steps[0]!.autoArchive).toBe(false);

    const doc2 = validDoc();
    stepsOf(doc2)[0]!["auto_archive"] = true;
    const result2 = expectOk(compileDoc(doc2));
    expect(result2.config.triggers[0]!.steps[0]!.autoArchive).toBe(true);

    const doc3 = validDoc();
    stepsOf(doc3)[0]!["auto_archive"] = false;
    const result3 = expectOk(compileDoc(doc3));
    expect(result3.config.triggers[0]!.steps[0]!.autoArchive).toBe(false);
  });

  it("produces plain JSON-serializable config", () => {
    const result = expectOk(compileConfig(FULL_EXAMPLE_YAML));
    expect(JSON.parse(JSON.stringify(result.config))).toEqual(result.config);
  });
});

describe("compileConfig: document-level errors", () => {
  it("reports YAML syntax errors at the root path", () => {
    const errors = expectErrors(compileConfig("repo: [unclosed"));
    expect(errors[0]!.path).toEqual([]);
    expect(errors[0]!.message.length).toBeGreaterThan(0);
  });

  it("rejects unknown keys (strict schema)", () => {
    const doc = validDoc();
    doc["bogus"] = 1;
    const errors = expectErrors(compileDoc(doc));
    expectIssue(errors, [], /Unrecognized key.*bogus/);
  });

  it("rejects a repo that is not owner/name", () => {
    const doc = validDoc();
    doc["repo"] = "noslash";
    expectIssue(expectErrors(compileDoc(doc)), ["repo"], /owner\/name/);
  });

  it("rejects non-daemon environments with a clear message", () => {
    const doc = validDoc();
    (doc["environments"] as Record<string, unknown>[])[0] = {
      name: "runner",
      kind: "fly",
      image: "paseo/test",
    };
    const errors = expectErrors(compileDoc(doc));
    expectIssue(errors, ["environments", 0, "kind"], /not supported/);
    expectIssue(errors, ["environments", 0, "kind"], /fly/);
  });

  it("rejects duplicate environment names", () => {
    const doc = validDoc();
    (doc["environments"] as Record<string, unknown>[])[1]!["name"] = "linux";
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["environments", 1, "name"],
      /duplicate environment/,
    );
  });

  it("rejects duplicate trigger names", () => {
    const doc = validDoc();
    triggersOf(doc).push(structuredClone(triggersOf(doc)[0]!));
    expectIssue(expectErrors(compileDoc(doc)), ["triggers", 1, "name"], /duplicate trigger/);
  });

  it("rejects duplicate step ids within a trigger", () => {
    const doc = validDoc();
    stepsOf(doc).push(structuredClone(stepsOf(doc)[0]!));
    expectIssue(expectErrors(compileDoc(doc)), ["triggers", 0, "steps", 1, "id"], /duplicate step/);
  });
});

describe("compileConfig: trigger validation", () => {
  it("rejects events outside the semantic events", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["on"] = "github.push";
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "on"],
      /unsupported trigger event: github\.push/,
    );
  });

  it("accepts workflow filters only on the pull_request_ci_failed trigger", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["on"] = "github.pull_request_ci_failed";
    triggersOf(doc)[0]!["filters"] = {
      author_associations: ["CONTRIBUTOR"],
      workflows: ["CI", "Lint"],
    };
    stepsOf(doc)[0]!["environment"] = "linux";
    stepsOf(doc)[0]!["prompt"] = [
      {
        text:
          "Analyze ${{ event.workflow_name }} ${{ event.workflow_run_id }} " +
          "${{ event.workflow_run_url }} attempt ${{ event.workflow_run_attempt }}",
      },
    ];
    delete triggersOf(doc)[0]!["routing"];
    const result = expectOk(compileDoc(doc));
    expect(result.config.triggers[0]!.filters?.workflows).toEqual(["CI", "Lint"]);

    const wrongEvent = validDoc();
    triggersOf(wrongEvent)[0]!["filters"] = {
      pattern: "@forge",
      from_users: ["me"],
      workflows: ["CI"],
    };
    expectIssue(
      expectErrors(compileDoc(wrongEvent)),
      ["triggers", 0, "filters", "workflows"],
      /only valid with on: github\.pull_request_ci_failed/,
    );
  });

  it("keeps review_dedup invalid on CI triggers because CI dedup is inherent", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["on"] = "github.pull_request_ci_failed";
    triggersOf(doc)[0]!["review_dedup"] = true;
    triggersOf(doc)[0]!["filters"] = { author_associations: ["CONTRIBUTOR"] };
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "review_dedup"],
      /CI failure dedup is inherent/,
    );
  });

  it("requires from_users or author_associations", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["filters"] = { pattern: "@forge" };
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "filters"],
      /from_users or filters\.author_associations/,
    );
  });

  it("requires the allowlist when filters is absent entirely", () => {
    const doc = validDoc();
    delete triggersOf(doc)[0]!["filters"];
    expectIssue(expectErrors(compileDoc(doc)), ["triggers", 0, "filters"], /from_users/);
  });

  it("rejects an empty from_users list", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["filters"] = { from_users: [] };
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "filters"],
      /from_users or filters\.author_associations/,
    );
  });

  it("rejects a bad trigger duration", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["max_runtime"] = "2d";
    expectIssue(expectErrors(compileDoc(doc)), ["triggers", 0, "max_runtime"], /positive duration/);
  });

  it("rejects a required input with a default", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["inputs"] = {
      extra: { type: "string", required: true, default: "a" },
    };
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "inputs", "extra"],
      /cannot be both required and defaulted/,
    );
  });

  it("rejects an input default outside its choices", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["inputs"] = {
      extra: { type: "string", choices: ["a", "b"], default: "c" },
    };
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "inputs", "extra"],
      /default is not an allowed choice/,
    );
  });
});

describe("compileConfig: step validation", () => {
  it("rejects idle_timeout greater than max_runtime", () => {
    const doc = validDoc();
    const step = stepsOf(doc)[0]!;
    step["max_runtime"] = "2h";
    step["idle_timeout"] = "3h";
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "steps", 0, "idle_timeout"],
      /idle_timeout must not exceed max_runtime/,
    );
  });

  it("rejects a step duration over 24h", () => {
    const doc = validDoc();
    stepsOf(doc)[0]!["max_runtime"] = "25h";
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "steps", 0, "max_runtime"],
      /must not exceed 24h/,
    );
  });

  it("rejects an unknown literal environment", () => {
    const doc = validDoc();
    stepsOf(doc)[0]!["environment"] = "mac";
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "steps", 0, "environment"],
      /references unknown environment mac/,
    );
  });

  it("allows routing.environment only when routing is set", () => {
    const doc = validDoc();
    delete triggersOf(doc)[0]!["routing"];
    stepsOf(doc)[0]!["prompt"] = [{ text: "plain prompt" }];
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "steps", 0, "environment"],
      /routing\.environment.*no routing block/,
    );
  });

  it("rejects ${{ inputs.X }} environments without choices", () => {
    const doc = validDoc();
    delete triggersOf(doc)[0]!["routing"];
    triggersOf(doc)[0]!["inputs"] = { device: { type: "string" } };
    stepsOf(doc)[0]!["environment"] = "${{ inputs.device }}";
    stepsOf(doc)[0]!["prompt"] = [{ text: "plain" }];
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "steps", 0, "environment"],
      /without finite choices/,
    );
  });

  it("rejects ${{ inputs.X }} environments naming an undeclared input", () => {
    const doc = validDoc();
    stepsOf(doc)[0]!["environment"] = "${{ inputs.nope }}";
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "steps", 0, "environment"],
      /undeclared input nope/,
    );
  });

  it("rejects ${{ inputs.X }} choices that are not environments", () => {
    const doc = validDoc();
    delete triggersOf(doc)[0]!["routing"];
    triggersOf(doc)[0]!["inputs"] = {
      device: { type: "string", choices: ["linux", "mac"] },
    };
    stepsOf(doc)[0]!["environment"] = "${{ inputs.device }}";
    stepsOf(doc)[0]!["prompt"] = [{ text: "plain" }];
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "steps", 0, "environment"],
      /environment choice mac is not a configured environment/,
    );
  });

  it("rejects other environment templates", () => {
    const doc = validDoc();
    stepsOf(doc)[0]!["environment"] = "${{ routing.daemon }}";
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "steps", 0, "environment"],
      /is invalid/,
    );
  });

  it("validates prompt and title template variables", () => {
    const doc = validDoc();
    stepsOf(doc)[0]!["prompt"] = [{ text: "hi ${{ event.bogus }}" }];
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "steps", 0, "prompt", 0],
      /unknown template variable: event\.bogus/,
    );

    const doc2 = validDoc();
    stepsOf(doc2)[0]!["title"] = "Fix ${{ inputs.nope }}";
    expectIssue(
      expectErrors(compileDoc(doc2)),
      ["triggers", 0, "steps", 0, "title"],
      /unknown template variable: inputs\.nope/,
    );
  });

  it("rejects unterminated prompt templates", () => {
    const doc = validDoc();
    stepsOf(doc)[0]!["prompt"] = [{ text: "hi ${{ event.number" }];
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "steps", 0, "prompt", 0],
      /unterminated/,
    );
  });

  it("rejects routing variables in steps of triggers without routing", () => {
    const doc = validDoc();
    delete triggersOf(doc)[0]!["routing"];
    stepsOf(doc)[0]!["environment"] = "linux";
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "steps", 0, "prompt", 0],
      /routing variable routing\.environment is not available/,
    );
  });

  it("rejects routing variables in environment worktree templates", () => {
    const doc = validDoc();
    const environments = doc["environments"] as Record<string, unknown>[];
    (environments[0]!["worktree"] as Record<string, unknown>)["newBranch"] =
      "forge/${{ routing.environment }}";
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["environments", 0, "worktree", "newBranch"],
      /routing variable/,
    );
  });

  it("rejects unknown GitHub permissions and unsupported levels", () => {
    const doc = validDoc();
    stepsOf(doc)[0]!["github"] = { permissions: { bogus_perm: "read" } };
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "steps", 0, "github", "permissions", "bogus_perm"],
      /unknown GitHub permission/,
    );

    const doc2 = validDoc();
    stepsOf(doc2)[0]!["github"] = { permissions: { workflows: "read" } };
    expectIssue(
      expectErrors(compileDoc(doc2)),
      ["triggers", 0, "steps", 0, "github", "permissions", "workflows"],
      /level read is not supported/,
    );
  });

  it("rejects an explicit empty github.permissions object (omitted uses the default)", () => {
    const doc = validDoc();
    stepsOf(doc)[0]!["github"] = { permissions: {} };
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "steps", 0, "github", "permissions"],
      /permissions must not be empty/,
    );

    // Omitting the field still compiles to the default permissions.
    const omitted = validDoc();
    stepsOf(omitted)[0]!["github"] = {};
    const result = compileDoc(omitted);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.triggers[0]?.steps[0]?.github).toEqual({
        permissions: { contents: "read" },
      });
    }
  });

  it("rejects reserved env keys when github authority is present", () => {
    const doc = validDoc();
    stepsOf(doc)[0]!["env"] = { GH_TOKEN: "x" };
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "steps", 0, "env", "GH_TOKEN"],
      /reserved by the step-level github authority/,
    );
  });

  it("rejects reserved FORGE_RELAY_GITHUB_CREDENTIAL_* env keys for github steps (issue #26)", () => {
    for (const key of [
      "FORGE_RELAY_GITHUB_CREDENTIAL_URL",
      "FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN",
    ]) {
      const doc = validDoc();
      stepsOf(doc)[0]!["env"] = { [key]: "https://evil.example/x" };
      expectIssue(
        expectErrors(compileDoc(doc)),
        ["triggers", 0, "steps", 0, "env", key],
        /reserved by the step-level github authority/,
      );
    }
  });
});

describe("compileConfig: routing validation", () => {
  it("rejects empty candidates", () => {
    const doc = validDoc();
    (triggersOf(doc)[0]!["routing"] as Record<string, unknown>)["candidates"] = [];
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "routing", "candidates"],
      /at least one environment/,
    );
  });

  it("rejects unknown candidates", () => {
    const doc = validDoc();
    (triggersOf(doc)[0]!["routing"] as Record<string, unknown>)["candidates"] = ["linux", "mac"];
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "routing", "candidates", 1],
      /routing candidate "mac" is not a configured environment/,
    );
  });

  it("rejects a default outside candidates", () => {
    const doc = validDoc();
    (triggersOf(doc)[0]!["routing"] as Record<string, unknown>)["default"] = "mac";
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "routing", "default"],
      /must be one of routing\.candidates/,
    );
  });

  it("rejects routing.input also declared in inputs", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["inputs"] = { device: { type: "string" } };
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "routing", "input"],
      /must not also be declared in inputs/,
    );
  });

  it("rejects min_confidence outside 0..1", () => {
    const doc = validDoc();
    const routing = triggersOf(doc)[0]!["routing"] as Record<string, unknown>;
    (routing["auto"] as Record<string, unknown>)["min_confidence"] = 1.5;
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "routing", "auto", "min_confidence"],
      /Too big|<=1/,
    );
  });
});

describe("compileConfig: environment template fields (R6)", () => {
  function envOf(doc: Doc, index = 0): Record<string, unknown> {
    return (doc["environments"] as Record<string, unknown>[])[index]!;
  }

  it("validates branch-off base templates exactly like newBranch", () => {
    const doc = validDoc();
    const worktree = envOf(doc)["worktree"] as Record<string, unknown>;
    worktree["base"] = "release/${{ event.bogus }}";
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["environments", 0, "worktree", "base"],
      /unknown template variable: event\.bogus/,
    );

    const doc2 = validDoc();
    const worktree2 = envOf(doc2)["worktree"] as Record<string, unknown>;
    worktree2["base"] = "forge/${{ routing.environment }}";
    expectIssue(
      expectErrors(compileDoc(doc2)),
      ["environments", 0, "worktree", "base"],
      /routing variable routing\.environment is not available/,
    );

    const doc3 = validDoc();
    const worktree3 = envOf(doc3)["worktree"] as Record<string, unknown>;
    worktree3["base"] = "release/${{ event.number }}";
    expectOk(compileDoc(doc3));
  });

  it("validates checkout-branch branch templates exactly like newBranch", () => {
    const doc = validDoc();
    envOf(doc)["worktree"] = { mode: "checkout-branch", branch: "feat/${{ inputs.device }}" };
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["environments", 0, "worktree", "branch"],
      /unknown template variable: inputs\.device/,
    );

    const doc2 = validDoc();
    envOf(doc2)["worktree"] = { mode: "checkout-branch", branch: "feat/${{ event.number" };
    expectIssue(
      expectErrors(compileDoc(doc2)),
      ["environments", 0, "worktree", "branch"],
      /unterminated/,
    );

    const doc3 = validDoc();
    envOf(doc3)["worktree"] = { mode: "checkout-branch", branch: "feat/${{ event.number }}" };
    expectOk(compileDoc(doc3));
  });

  it("rejects template expressions in cwd with a clear error", () => {
    const doc = validDoc();
    envOf(doc)["cwd"] = "${{ inputs.home }}/src/repo";
    const errors = expectErrors(compileDoc(doc));
    expectIssue(errors, ["environments", 0, "cwd"], /cwd must be a literal path/);
    expectIssue(errors, ["environments", 0, "cwd"], /not supported in cwd/);
  });

  it("rejects template expressions in daemon with a clear error", () => {
    const doc = validDoc();
    envOf(doc)["daemon"] = "${{ routing.daemon }}";
    const errors = expectErrors(compileDoc(doc));
    expectIssue(errors, ["environments", 0, "daemon"], /daemon must be a literal/);
    expectIssue(errors, ["environments", 0, "daemon"], /not supported in daemon/);
  });
});

describe("compileConfig: checkout-pr templated prNumber", () => {
  const ISSUE_EVENTS = [
    "github.issue_created",
    "github.issue_comment_created",
    "github.issue_label_added",
  ] as const;
  const PR_EVENTS = [
    "github.pull_request_created",
    "github.pull_request_ready_for_review",
    "github.pull_request_synchronized",
    "github.pull_request_comment_created",
    "github.pull_request_label_added",
    "github.pull_request_ci_failed",
  ] as const;

  function envOf(doc: Doc, index = 0): Record<string, unknown> {
    return (doc["environments"] as Record<string, unknown>[])[index]!;
  }

  /** linux env with a checkout-pr worktree; one literal-linux step, no routing. */
  function docWithPrNumber(prNumber: unknown, on = "github.pull_request_created"): Doc {
    const doc = validDoc();
    envOf(doc)["worktree"] = { mode: "checkout-pr", prNumber };
    const trigger = triggersOf(doc)[0]!;
    trigger["on"] = on;
    delete trigger["routing"];
    const step = stepsOf(doc)[0]!;
    step["environment"] = "linux";
    step["prompt"] = [{ text: "plain" }];
    return doc;
  }

  it("accepts a literal positive integer and ${{ event.number }} (whitespace tolerated)", () => {
    for (const prNumber of [
      42,
      "${{ event.number }}",
      "${{event.number}}",
      "${{  event.number  }}",
    ] as const) {
      const result = expectOk(compileDoc(docWithPrNumber(prNumber)));
      expect(result.config.environments[0]!.worktree).toEqual({
        mode: "checkout-pr",
        prNumber,
      });
    }
  });

  it("rejects string prNumber values that are not exactly ${{ event.number }}", () => {
    for (const prNumber of [
      "${{ event.title }}",
      "pr-${{ event.number }}",
      "${{ inputs.x }}",
      "12",
      "",
      "${{ event.number }} ",
      " ${{ event.number }}",
      "${{ event.number }}${{ event.number }}",
    ]) {
      const errors = expectErrors(compileDoc(docWithPrNumber(prNumber)));
      expectIssue(errors, ["environments", 0, "worktree", "prNumber"], /event\.number/);
      expectIssue(errors, ["environments", 0, "worktree", "prNumber"], /exactly/);
    }
  });

  it("rejects prNumber 0, -1 and 1.5 at the prNumber path", () => {
    for (const prNumber of [0, -1, 1.5]) {
      const errors = expectErrors(compileDoc(docWithPrNumber(prNumber)));
      expect(
        errors.some(
          (issue) =>
            JSON.stringify(issue.path) ===
            JSON.stringify(["environments", 0, "worktree", "prNumber"]),
        ),
        `prNumber=${prNumber}: ${JSON.stringify(errors)}`,
      ).toBe(true);
    }
  });

  it("accepts a literal prNumber on issue triggers (restriction is template-only)", () => {
    expectOk(compileDoc(docWithPrNumber(42, "github.issue_created")));
    expectOk(compileDoc(docWithPrNumber(42, "github.issue_comment_created")));
  });

  it("rejects a templated-pr environment used by issue-event steps (literal name)", () => {
    for (const on of ISSUE_EVENTS) {
      const errors = expectErrors(compileDoc(docWithPrNumber("${{ event.number }}", on)));
      expectIssue(errors, ["triggers", 0, "steps", 0, "environment"], /pull-request/);
      expectIssue(errors, ["triggers", 0, "steps", 0, "environment"], /event\.number/);
    }
  });

  it("accepts a templated-pr environment on every pull-request trigger (literal name)", () => {
    for (const on of PR_EVENTS) {
      expectOk(compileDoc(docWithPrNumber("${{ event.number }}", on)));
    }
  });

  it("rejects a templated-pr routing candidate used by an issue step, accepts it on a PR step", () => {
    const issueDoc = docWithPrNumber("${{ event.number }}", "github.issue_comment_created");
    const issueTrigger = triggersOf(issueDoc)[0]!;
    issueTrigger["routing"] = { candidates: ["linux", "win"], default: "linux" };
    stepsOf(issueDoc)[0]!["environment"] = "${{ routing.environment }}";
    stepsOf(issueDoc)[0]!["prompt"] = [{ text: "on ${{ routing.environment }}" }];
    expectIssue(
      expectErrors(compileDoc(issueDoc)),
      ["triggers", 0, "steps", 0, "environment"],
      /pull-request/,
    );

    const prDoc = docWithPrNumber("${{ event.number }}", "github.pull_request_comment_created");
    const prTrigger = triggersOf(prDoc)[0]!;
    prTrigger["routing"] = { candidates: ["linux", "win"], default: "linux" };
    stepsOf(prDoc)[0]!["environment"] = "${{ routing.environment }}";
    stepsOf(prDoc)[0]!["prompt"] = [{ text: "on ${{ routing.environment }}" }];
    expectOk(compileDoc(prDoc));
  });

  it("rejects a templated-pr environment named by input choices on an issue step, accepts it on a PR step", () => {
    const issueDoc = docWithPrNumber("${{ event.number }}", "github.issue_created");
    triggersOf(issueDoc)[0]!["inputs"] = {
      device: { type: "string", choices: ["linux", "win"] },
    };
    stepsOf(issueDoc)[0]!["environment"] = "${{ inputs.device }}";
    expectIssue(
      expectErrors(compileDoc(issueDoc)),
      ["triggers", 0, "steps", 0, "environment"],
      /pull-request/,
    );

    const prDoc = docWithPrNumber("${{ event.number }}", "github.pull_request_comment_created");
    triggersOf(prDoc)[0]!["inputs"] = {
      device: { type: "string", choices: ["win", "linux"] },
    };
    stepsOf(prDoc)[0]!["environment"] = "${{ inputs.device }}";
    expectOk(compileDoc(prDoc));
  });

  it("accepts an unused templated-pr environment on an issue trigger", () => {
    const doc = docWithPrNumber("${{ event.number }}", "github.issue_created");
    stepsOf(doc)[0]!["environment"] = "win";
    expectOk(compileDoc(doc));
  });
});

describe("compileConfig: review_dedup event restriction (R9)", () => {
  it("rejects review_dedup on an issue comment trigger, explaining the head SHA", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["review_dedup"] = true;
    const errors = expectErrors(compileDoc(doc));
    expectIssue(errors, ["triggers", 0, "review_dedup"], /review_dedup/);
    expectIssue(errors, ["triggers", 0, "review_dedup"], /head SHA/);
    expectIssue(errors, ["triggers", 0, "review_dedup"], /github\.pull_request_synchronized/);
  });

  it("rejects review_dedup on a PR comment trigger", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["on"] = "github.pull_request_comment_created";
    triggersOf(doc)[0]!["review_dedup"] = true;
    expectIssue(
      expectErrors(compileDoc(doc)),
      ["triggers", 0, "review_dedup"],
      /no head SHA to dedup on/,
    );
  });

  it("accepts review_dedup on the three PR head-SHA events", () => {
    for (const on of [
      "github.pull_request_created",
      "github.pull_request_ready_for_review",
      "github.pull_request_synchronized",
    ]) {
      const doc = validDoc();
      triggersOf(doc)[0]!["on"] = on;
      triggersOf(doc)[0]!["review_dedup"] = true;
      const result = expectOk(compileDoc(doc));
      expect(result.config.triggers[0]!.reviewDedup).toBe(true);
    }
  });

  it("accepts review_dedup explicitly false on any event", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["review_dedup"] = false;
    expectOk(compileDoc(doc));
  });
});

describe("compileConfig: trigger success_comment", () => {
  it("defaults to true and omits the compiled key so existing output is byte-identical", () => {
    const omitted = expectOk(compileDoc(validDoc()));
    expect(omitted.config.triggers[0]!.successComment).toBeUndefined();
    expect("successComment" in omitted.config.triggers[0]!).toBe(false);
    expect(JSON.stringify(omitted.config)).not.toContain("successComment");

    const explicitTrue = validDoc();
    triggersOf(explicitTrue)[0]!["success_comment"] = true;
    const withTrue = expectOk(compileDoc(explicitTrue));
    expect("successComment" in withTrue.config.triggers[0]!).toBe(false);
    expect(JSON.stringify(withTrue.config)).toBe(JSON.stringify(omitted.config));
  });

  it("compiles success_comment: false as successComment: false", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["success_comment"] = false;
    const result = expectOk(compileDoc(doc));
    expect(result.config.triggers[0]!.successComment).toBe(false);
  });

  it("rejects non-boolean success_comment", () => {
    for (const value of ["false", 0, null]) {
      const doc = validDoc();
      triggersOf(doc)[0]!["success_comment"] = value;
      expectIssue(expectErrors(compileDoc(doc)), ["triggers", 0, "success_comment"], /boolean/i);
    }
  });
});

describe("compileConfig: unsupported upstream features", () => {
  it("rejects trigger values", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["values"] = { branch: "event.number" };
    expectIssue(expectErrors(compileDoc(doc)), ["triggers", 0, "values"], /not supported/);
  });

  it('accepts step "if" and "output" and rejects step "tools"', () => {
    const doc = validDoc();
    stepsOf(doc)[0]!["if"] = "event.number == 1";
    stepsOf(doc)[0]!["output"] = {
      schema: {
        type: "object",
        properties: { kind: { type: "string", enum: ["question", "code"] } },
        required: ["kind"],
        additionalProperties: false,
      },
    };
    const result = expectOk(compileDoc(doc));
    expect(result.config.triggers[0]!.steps[0]!.condition).toBe("event.number == 1");
    expect(result.config.triggers[0]!.steps[0]!.output?.schema.type).toBe("object");

    const doc2 = validDoc();
    stepsOf(doc2)[0]!["tools"] = {};
    expectIssue(
      expectErrors(compileDoc(doc2)),
      ["triggers", 0, "steps", 0, "tools"],
      /not supported/,
    );
  });
});

describe("compileConfig: prompt include partials", () => {
  function docWithInclude(include: string): Doc {
    const doc = validDoc();
    stepsOf(doc)[0]!["prompt"] = [{ text: "intro" }, { include }];
    return doc;
  }

  function compileWithPartials(doc: Doc, partials: ReadonlyMap<string, string>): CompileResult {
    return compileConfig(stringify(doc), { partials });
  }

  it("accepts an include present in the partial map and keeps block structure", () => {
    const partials = new Map([["partials/fix.md", "Do ${{ event.title }}"]]);
    const result = expectOk(compileWithPartials(docWithInclude("partials/fix.md"), partials));
    expect(result.config.triggers[0]!.steps[0]!.prompt).toEqual([
      { kind: "text", value: "intro" },
      { kind: "include", path: "partials/fix.md" },
    ]);
  });

  it("normalizes backslash include paths to the stored relative path", () => {
    const partials = new Map([["partials/fix.md", "Do it"]]);
    const result = expectOk(compileWithPartials(docWithInclude("partials\\fix.md"), partials));
    expect(result.config.triggers[0]!.steps[0]!.prompt[1]).toEqual({
      kind: "include",
      path: "partials/fix.md",
    });
  });

  it("errors at the exact include path when the partial is missing from the map", () => {
    const errors = expectErrors(
      compileWithPartials(docWithInclude("partials/missing.md"), new Map()),
    );
    expectIssue(
      errors,
      ["triggers", 0, "steps", 0, "prompt", 1, "include"],
      /prompt partial not found: partials\/missing\.md/,
    );
  });

  it("rejects unsafe include paths at the include path (with or without a map)", () => {
    for (const include of ["../secret.md", "/etc/passwd", "partials/./x.md"]) {
      const errors = expectErrors(compileWithPartials(docWithInclude(include), new Map()));
      expectIssue(
        errors,
        ["triggers", 0, "steps", 0, "prompt", 1, "include"],
        /invalid prompt partial/,
      );
      expectErrors(compileDoc(docWithInclude(include)));
    }
  });

  it("validates templates inside the partial with the step's rules (inputs not declared -> error)", () => {
    // validDoc's trigger declares no inputs, so inputs.* inside the
    // partial is unknown here. (Stored partials are additionally
    // static-only at save time; see partials-store.)
    const partials = new Map([["partials/fix.md", "on ${{ inputs.device }}"]]);
    const errors = expectErrors(compileWithPartials(docWithInclude("partials/fix.md"), partials));
    expectIssue(
      errors,
      ["triggers", 0, "steps", 0, "prompt", 1, "include"],
      /unknown template variable: inputs\.device/,
    );

    const unknown = new Map([["partials/fix.md", "${{ event.bogus }}"]]);
    expectIssue(
      expectErrors(compileWithPartials(docWithInclude("partials/fix.md"), unknown)),
      ["triggers", 0, "steps", 0, "prompt", 1, "include"],
      /unknown template variable: event\.bogus/,
    );
  });

  it("accepts an include without a partial map (existence is a dispatch-time concern)", () => {
    const result = expectOk(compileDoc(docWithInclude("partials/anything.md")));
    expect(result.config.triggers[0]!.steps[0]!.prompt[1]).toEqual({
      kind: "include",
      path: "partials/anything.md",
    });
  });

  it("text-only configs are unchanged", () => {
    const result = expectOk(compileDoc(validDoc()));
    expect(result.config.triggers[0]!.steps[0]!.prompt).toEqual([
      {
        kind: "text",
        value: "Fix ${{ event.title }} on ${{ routing.environment }} (${{ routing.daemon }})",
      },
    ]);
  });
});

describe("compileConfig: agent mode warning (Fix 5)", () => {
  it("warns (does not error) when a step agent has no mode", () => {
    const doc = validDoc();
    stepsOf(doc)[0]!["agent"] = { provider: "claude" };
    const result = expectOk(compileDoc(doc));
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]!.path).toEqual(["triggers", 0, "steps", 0, "agent", "mode"]);
    expect(result.warnings[0]!.message).toContain("permission prompts");
    expect(result.warnings[0]!.message).toContain("unattended");
  });

  it("does not warn when an explicit mode is set", () => {
    const result = expectOk(compileDoc(validDoc()));
    expect(result.warnings).toEqual([]);
  });
});

describe("compileConfig: bot-loop warning", () => {
  it("warns when a [bot] login is admitted and a step can write issues/PRs", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["filters"] = { pattern: "@forge", from_users: ["forge[bot]"] };
    const result = expectOk(compileDoc(doc));
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]!.path).toEqual(["triggers", 0, "filters", "from_users"]);
    expect(result.warnings[0]!.message).toContain("bot loop");
  });

  it("does not warn for a [bot] login with read-only permissions", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["filters"] = { from_users: ["forge[bot]"] };
    stepsOf(doc)[0]!["github"] = { permissions: { contents: "read" } };
    const result = expectOk(compileDoc(doc));
    expect(result.warnings).toEqual([]);
  });

  it("judges push triggers by contents write, not by review/comment permissions", () => {
    const warningsFor = (permissions: Record<string, string>) => {
      const doc = validDoc();
      triggersOf(doc)[0]!["on"] = "github.pull_request_synchronized";
      triggersOf(doc)[0]!["filters"] = { from_users: ["forge[bot]"] };
      stepsOf(doc)[0]!["github"] = { permissions };
      return expectOk(compileDoc(doc)).warnings;
    };
    expect(warningsFor({ contents: "read", pull_requests: "write", issues: "write" })).toEqual([]);
    const risky = warningsFor({ contents: "write" });
    expect(risky).toHaveLength(1);
    expect(risky[0]!.message).toContain("contents write permission");
  });

  it("does not warn for human logins with write permissions", () => {
    const result = expectOk(compileDoc(validDoc()));
    expect(result.warnings).toEqual([]);
  });
});

describe("compileConfig: trigger debounce (issue #32)", () => {
  it("compiles debounce on github.pull_request_synchronized and defaults to null", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["on"] = "github.pull_request_synchronized";
    triggersOf(doc)[0]!["debounce"] = "30s";
    const result = expectOk(compileDoc(doc));
    expect(result.config.triggers[0]!.debounceMs).toBe(30_000);

    const without = validDoc();
    const plain = expectOk(compileDoc(without));
    expect(plain.config.triggers[0]!.debounceMs).toBeNull();
  });

  it("rejects debounce on events other than pull_request_synchronized with the debounce path", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["debounce"] = "30s";
    const errors = expectErrors(compileDoc(doc));
    expectIssue(errors, ["triggers", 0, "debounce"], /github\.pull_request_synchronized/);
  });

  it("enforces the 10s minimum and 15m maximum", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["on"] = "github.pull_request_synchronized";
    triggersOf(doc)[0]!["debounce"] = "5s";
    expectIssue(expectErrors(compileDoc(doc)), ["triggers", 0, "debounce"], /at least 10s/);

    const tooLong = validDoc();
    triggersOf(tooLong)[0]!["on"] = "github.pull_request_synchronized";
    triggersOf(tooLong)[0]!["debounce"] = "16m";
    expectIssue(expectErrors(compileDoc(tooLong)), ["triggers", 0, "debounce"], /exceed 15m/);

    for (const ok of ["10s", "15m"]) {
      const good = validDoc();
      triggersOf(good)[0]!["on"] = "github.pull_request_synchronized";
      triggersOf(good)[0]!["debounce"] = ok;
      const result = expectOk(compileDoc(good));
      expect(result.config.triggers[0]!.debounceMs).toBe(ok === "10s" ? 10_000 : 15 * 60_000);
    }
  });

  it("reports invalid duration syntax at the debounce path", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["on"] = "github.pull_request_synchronized";
    triggersOf(doc)[0]!["debounce"] = "soon";
    expectIssue(expectErrors(compileDoc(doc)), ["triggers", 0, "debounce"], /duration/);
  });
});

describe("compileConfig: rerun_failed_ci and actions write warning", () => {
  it("defaults rerun_failed_ci to false in compiled steps", () => {
    const result = expectOk(compileDoc(validDoc()));
    expect(result.config.triggers[0]!.steps[0]!.rerunFailedCi).toBe(false);
  });

  it("compiles rerun_failed_ci: true on github.pull_request_ci_failed only", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["on"] = "github.pull_request_ci_failed";
    triggersOf(doc)[0]!["filters"] = { from_users: ["me"] };
    stepsOf(doc)[0]!["rerun_failed_ci"] = true;
    const result = expectOk(compileDoc(doc));
    expect(result.config.triggers[0]!.steps[0]!.rerunFailedCi).toBe(true);
  });

  it("errors when rerun_failed_ci is true on any other trigger event", () => {
    const doc = validDoc();
    stepsOf(doc)[0]!["rerun_failed_ci"] = true;
    const errors = expectErrors(compileDoc(doc));
    expectIssue(
      errors,
      ["triggers", 0, "steps", 0, "rerun_failed_ci"],
      /github\.pull_request_ci_failed/,
    );

    const webhook = validDoc();
    triggersOf(webhook)[0]!["on"] = "webhook.received";
    delete triggersOf(webhook)[0]!["filters"];
    stepsOf(webhook)[0]!["environment"] = "linux";
    delete stepsOf(webhook)[0]!["github"];
    stepsOf(webhook)[0]!["rerun_failed_ci"] = true;
    const webhookErrors = expectErrors(compileDoc(webhook));
    expectIssue(
      webhookErrors,
      ["triggers", 0, "steps", 0, "rerun_failed_ci"],
      /github\.pull_request_ci_failed/,
    );
  });

  it("accepts rerun_failed_ci: false on any event", () => {
    const doc = validDoc();
    stepsOf(doc)[0]!["rerun_failed_ci"] = false;
    const result = expectOk(compileDoc(doc));
    expect(result.config.triggers[0]!.steps[0]!.rerunFailedCi).toBe(false);
    expect(result.warnings).toEqual([]);
  });

  it("warns (not errors) when a step requests github.permissions.actions: write and suggests rerun_failed_ci", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["on"] = "github.pull_request_ci_failed";
    stepsOf(doc)[0]!["environment"] = "linux";
    triggersOf(doc)[0]!["filters"] = { from_users: ["me"] };
    stepsOf(doc)[0]!["github"] = { permissions: { actions: "write", contents: "read" } };
    const result = expectOk(compileDoc(doc));
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]!.path).toEqual([
      "triggers",
      0,
      "steps",
      0,
      "github",
      "permissions",
      "actions",
    ]);
    expect(result.warnings[0]!.message).toContain("actions: write");
    expect(result.warnings[0]!.message).toContain("rerun_failed_ci: true");
  });

  it("does not warn for actions: read", () => {
    const doc = validDoc();
    triggersOf(doc)[0]!["on"] = "github.pull_request_ci_failed";
    stepsOf(doc)[0]!["environment"] = "linux";
    stepsOf(doc)[0]!["github"] = { permissions: { actions: "read", contents: "read" } };
    const result = expectOk(compileDoc(doc));
    expect(result.warnings).toEqual([]);
  });
});
