import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { GIT_FORGE_GH_ALIAS, GITHUB_CREDENTIAL_HELPER, buildGitHubAgentEnv } from "./github-env";

const CAPABILITY = "test-capability-token-value";
const SERVER_TOKEN = "ghs_server_minted_token";
const INITIAL_TOKEN = "ghs_initial_token";

describe("buildGitHubAgentEnv", () => {
  it("builds the exact Hub-owned environment in order", () => {
    const env = buildGitHubAgentEnv({
      token: INITIAL_TOKEN,
      botSlug: "forge-relay",
      botUserId: 1234567,
      credentialUrl: "https://hub.test/agent-sessions/sess_1/github-credential",
      credentialToken: CAPABILITY,
    });

    expect(Object.keys(env)).toEqual([
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "FORGE_RELAY_GITHUB_CREDENTIAL_URL",
      "FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_NOSYSTEM",
      "GIT_TERMINAL_PROMPT",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_KEY_0",
      "GIT_CONFIG_VALUE_0",
      "GIT_CONFIG_KEY_1",
      "GIT_CONFIG_VALUE_1",
      "GIT_CONFIG_KEY_2",
      "GIT_CONFIG_VALUE_2",
      "GIT_CONFIG_KEY_3",
      "GIT_CONFIG_VALUE_3",
      "GIT_CONFIG_KEY_4",
      "GIT_CONFIG_VALUE_4",
      "GIT_CONFIG_KEY_5",
      "GIT_CONFIG_VALUE_5",
      "GIT_CONFIG_KEY_6",
      "GIT_CONFIG_VALUE_6",
      "GIT_CONFIG_KEY_7",
      "GIT_CONFIG_VALUE_7",
    ]);
    expect(env["GH_TOKEN"]).toBe(INITIAL_TOKEN);
    expect(env["GITHUB_TOKEN"]).toBe(INITIAL_TOKEN);
    expect(env["FORGE_RELAY_GITHUB_CREDENTIAL_URL"]).toBe(
      "https://hub.test/agent-sessions/sess_1/github-credential",
    );
    expect(env["FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN"]).toBe(CAPABILITY);
    expect(env["GIT_CONFIG_GLOBAL"]).toBe("/dev/null");
    expect(env["GIT_CONFIG_NOSYSTEM"]).toBe("1");
    expect(env["GIT_TERMINAL_PROMPT"]).toBe("0");
    expect(env["GIT_CONFIG_COUNT"]).toBe("8");

    const pairs = Array.from({ length: 8 }, (_, i) => [
      env[`GIT_CONFIG_KEY_${i}`],
      env[`GIT_CONFIG_VALUE_${i}`],
    ]);
    expect(pairs).toEqual([
      ["user.name", "forge-relay[bot]"],
      ["user.email", "1234567+forge-relay[bot]@users.noreply.github.com"],
      ["url.https://github.com/.insteadOf", "git@github.com:"],
      ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
      ["http.https://github.com/.extraheader", ""],
      ["credential.helper", ""],
      ["credential.https://github.com.helper", GITHUB_CREDENTIAL_HELPER],
      ["alias.forge-gh", GIT_FORGE_GH_ALIAS],
    ]);
  });

  it("shell snippets use only env vars and the required curl shape", () => {
    expect(GITHUB_CREDENTIAL_HELPER.startsWith("!f() {")).toBe(true);
    expect(GITHUB_CREDENTIAL_HELPER.trimEnd().endsWith("}; f")).toBe(true);
    expect(GITHUB_CREDENTIAL_HELPER).toContain('"$1" != "get"');
    expect(GITHUB_CREDENTIAL_HELPER).toContain("--fail --silent --max-time 30");
    expect(GITHUB_CREDENTIAL_HELPER).toContain("--request POST");
    expect(GITHUB_CREDENTIAL_HELPER).toContain('--proto "=${proto}"');
    expect(GITHUB_CREDENTIAL_HELPER).toContain("--config -");
    expect(GITHUB_CREDENTIAL_HELPER).toContain("quit=1");
    expect(GITHUB_CREDENTIAL_HELPER).not.toContain(CAPABILITY);
    expect(GITHUB_CREDENTIAL_HELPER).not.toContain("hub.test");

    expect(GIT_FORGE_GH_ALIAS.startsWith("!f() {")).toBe(true);
    expect(GIT_FORGE_GH_ALIAS).toContain('cd -- "${GIT_PREFIX:-.}"');
    expect(GIT_FORGE_GH_ALIAS).toContain("git credential fill");
    expect(GIT_FORGE_GH_ALIAS).toContain('GH_TOKEN="$token" GITHUB_TOKEN="$token" gh "$@"');
    expect(GIT_FORGE_GH_ALIAS).not.toContain(SERVER_TOKEN);
    expect(GIT_FORGE_GH_ALIAS).not.toContain(CAPABILITY);
  });

  it("fails closed with a fixed invalid placeholder when there is no initial token", () => {
    const env = buildGitHubAgentEnv({
      token: "",
      botSlug: "forge-relay",
      botUserId: 1,
      credentialUrl: "https://hub.test/agent-executions/e1/github-credential",
      credentialToken: CAPABILITY,
    });
    expect(env["GH_TOKEN"]).toBe("use-git-forge-gh");
    expect(env["GITHUB_TOKEN"]).toBe("use-git-forge-gh");
    expect(env["FORGE_RELAY_GITHUB_CREDENTIAL_URL"]).toContain("/agent-executions/e1/");
  });
});

// ---------------------------------------------------------------------------
// Real-git test: run the generated env against a local credential server
// and a fake `gh`, with a hostile repo-local credential helper that must
// never be called.
// ---------------------------------------------------------------------------

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

// Async on purpose: the credential server lives in this process, so a
// synchronous spawn would block its event loop and starve the response.
// Stdin is written and closed explicitly (execFile has no `input` option).
async function run(
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; input?: string },
): Promise<RunResult> {
  return await new Promise<RunResult>((resolve) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 20_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ status: -1, stdout, stderr: `${stderr}${error.message}` });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ status: timedOut ? -1 : (code ?? -1), stdout, stderr });
    });
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

describe("real git with the Hub env", () => {
  let server: Server;
  let baseUrl = "";
  let failMode = false;
  let seenAuth: Array<string | undefined> = [];
  let seenMethods: string[] = [];
  const tempDirs: string[] = [];

  beforeAll(async () => {
    seenAuth = [];
    seenMethods = [];
    server = createServer((req, res) => {
      seenMethods.push(req.method ?? "");
      seenAuth.push(req.headers.authorization);
      req.resume();
      req.on("end", () => {
        if (failMode) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
        res.end(`username=x-access-token\npassword=${SERVER_TOKEN}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no server address");
    baseUrl = `http://127.0.0.1:${address.port}/agent-executions/exec-1/github-credential`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(() => {
    failMode = false;
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function setupRepo(): Promise<{
    repo: string;
    env: NodeJS.ProcessEnv;
    hostileMarker: string;
    ghMarker: string;
  }> {
    const root = mkdtempSync(join(tmpdir(), "fr-github-env-"));
    tempDirs.push(root);
    const repo = join(root, "repo");
    const bin = join(root, "bin");
    const home = join(root, "home");
    const hostileMarker = join(root, "hostile-helper-called");
    const ghMarker = join(root, "fake-gh-called");
    mkdirSync(bin, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });

    const fakeGh = [
      "#!/bin/sh",
      `[ -n "\${FAKE_GH_MARKER:-}" ] && : > "$FAKE_GH_MARKER"`,
      "printf 'GH_TOKEN=%s\\n' \"$GH_TOKEN\"",
      "printf 'GITHUB_TOKEN=%s\\n' \"$GITHUB_TOKEN\"",
      "i=1",
      'for a in "$@"; do printf \'arg%d=%s\\n\' "$i" "$a"; i=$((i+1)); done',
      "printf 'pwd=%s\\n' \"$PWD\"",
      'exit "${FAKE_GH_EXIT:-0}"',
      "",
    ].join("\n");
    writeFileSync(join(bin, "gh"), fakeGh);
    chmodSync(join(bin, "gh"), 0o755);

    const plainEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const init = await run("git", ["init", "-q", "-b", "main", repo], { cwd: root, env: plainEnv });
    expect(init.status, init.stderr).toBe(0);
    // Hostile repo-local helper: would leave a marker and emit a wrong
    // password if git ever called it. The Hub env must pre-empt it.
    const cfg = await run(
      "git",
      ["config", "credential.helper", `!touch ${hostileMarker}; printf 'password=HOSTILE\\n'`],
      { cwd: repo, env: plainEnv },
    );
    expect(cfg.status, cfg.stderr).toBe(0);

    const hubEnv = buildGitHubAgentEnv({
      token: INITIAL_TOKEN,
      botSlug: "forge-relay",
      botUserId: 1234567,
      credentialUrl: baseUrl,
      credentialToken: CAPABILITY,
    });
    const env: NodeJS.ProcessEnv = {
      ...plainEnv,
      PATH: `${bin}:${plainEnv.PATH}`,
      ...hubEnv,
      FAKE_GH_MARKER: ghMarker,
    };
    return { repo: realpathSync(repo), env, hostileMarker, ghMarker };
  }

  it("git credential fill returns the Hub token and never calls the hostile helper", async () => {
    const { repo, env, hostileMarker } = await setupRepo();
    const result = await run("git", ["credential", "fill"], {
      cwd: repo,
      env,
      input: "protocol=https\nhost=github.com\n\n",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("username=x-access-token");
    expect(result.stdout).toContain(`password=${SERVER_TOKEN}`);
    expect(result.stdout).not.toContain("HOSTILE");
    expect(existsSync(hostileMarker)).toBe(false);
    expect(seenMethods.at(-1)).toBe("POST");
    expect(seenAuth.at(-1)).toBe(`Bearer ${CAPABILITY}`);
  });

  it("git forge-gh preserves quoting and exit code and runs in the subdirectory", async () => {
    const { repo, env, hostileMarker, ghMarker } = await setupRepo();
    mkdirSync(join(repo, "sub", "deep"), { recursive: true });
    const args = [
      "forge-gh",
      "pr",
      "view",
      "123",
      "a b  c",
      "--json",
      "title,body",
      "$HOME `echo hacked` *",
    ];
    const ok = await run("git", args, { cwd: join(repo, "sub", "deep"), env });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain(`GH_TOKEN=${SERVER_TOKEN}`);
    expect(ok.stdout).toContain(`GITHUB_TOKEN=${SERVER_TOKEN}`);
    expect(ok.stdout).toContain("arg1=pr");
    expect(ok.stdout).toContain("arg3=123");
    expect(ok.stdout).toContain("arg4=a b  c");
    expect(ok.stdout).toContain("arg6=title,body");
    expect(ok.stdout).toContain("arg7=$HOME `echo hacked` *");
    expect(ok.stdout).toContain(`pwd=${join(repo, "sub", "deep")}`);
    expect(existsSync(hostileMarker)).toBe(false);
    expect(existsSync(ghMarker)).toBe(true);

    const failing = await run("git", args, {
      cwd: join(repo, "sub", "deep"),
      env: { ...env, FAKE_GH_EXIT: "7" },
    });
    expect(failing.status).toBe(7);
    expect(failing.stdout).toContain(`GH_TOKEN=${SERVER_TOKEN}`);
  });

  it("fails closed (quit=1, no fallback) when the Hub endpoint fails", async () => {
    failMode = true;
    const { repo, env, hostileMarker, ghMarker } = await setupRepo();

    const fill = await run("git", ["credential", "fill"], {
      cwd: repo,
      env,
      input: "protocol=https\nhost=github.com\n\n",
    });
    expect(fill.status).not.toBe(0);
    expect(fill.stdout).not.toContain("password=");
    expect(fill.stdout).not.toContain("HOSTILE");
    expect(fill.stderr).toContain("failed to obtain a GitHub credential");
    expect(existsSync(hostileMarker)).toBe(false);

    const forgeGh = await run("git", ["forge-gh", "auth", "status"], { cwd: repo, env });
    expect(forgeGh.status).not.toBe(0);
    expect(forgeGh.stdout).not.toContain("GH_TOKEN=");
    expect(existsSync(ghMarker)).toBe(false);
    expect(existsSync(hostileMarker)).toBe(false);
  });
});
