// Agent environment for steps with a `github` block (issue #26 phase 2).
//
// Pure builder: every value is derived from the Hub-resolved initial
// token, the App bot identity, and the credential-endpoint URL/capability.
// The shell snippets reference ONLY the FORGE_RELAY_* environment
// variables — no secret ever appears inside a git-config value, so these
// strings are safe to store, log (they are not logged anyway) and test.
//
// Security shape:
//  - GIT_CONFIG_GLOBAL=/dev/null + GIT_CONFIG_NOSYSTEM=1 drop the device
//    owner's global/system git config; GIT_TERMINAL_PROMPT=0 stops
//    askpass fallbacks.
//  - The env-scoped git config clears every earlier credential helper
//    (`credential.helper` = "") — including a repo-local personal helper —
//    then installs exactly one helper for https://github.com that asks
//    the Hub for a fresh, scoped App token on demand and prints `quit=1`
//    on any failure so git never falls through to another helper.
//  - SSH remotes to github.com are rewritten to HTTPS (insteadOf) so the
//    helper (not the owner's SSH keys) provides authentication, and any
//    stale `http.extraheader` is cleared.
// This is NOT isolation: an agent running as the owner's OS user can
// clear these variables. It only steers well-behaved git/gh invocations.

/** Inline credential helper (`!f() { ...; }; f`), POSIX sh. */
export const GITHUB_CREDENTIAL_HELPER: string = [
  "!f() {",
  '  if [ "$1" != "get" ]; then exit 0; fi',
  '  if [ -z "${FORGE_RELAY_GITHUB_CREDENTIAL_URL:-}" ] || [ -z "${FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN:-}" ]; then',
  "    printf '%s\\n' 'forge-relay: GitHub credential URL/token not configured' >&2",
  "    printf '%s\\n' 'quit=1'",
  "    exit 0",
  "  fi",
  "  proto=${FORGE_RELAY_GITHUB_CREDENTIAL_URL%%://*}",
  '  response=$(printf \'header "Authorization: Bearer %s"\\n\' "$FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN" | curl --fail --silent --max-time 30 --request POST --proto "=${proto}" --proto-redir "=${proto}" --config - "$FORGE_RELAY_GITHUB_CREDENTIAL_URL")',
  "  if [ $? -ne 0 ]; then",
  "    printf '%s\\n' 'forge-relay: failed to obtain a GitHub credential from the Hub' >&2",
  "    printf '%s\\n' 'quit=1'",
  "    exit 0",
  "  fi",
  '  case "$response" in',
  "    *password=*) printf '%s\\n' \"$response\" ;;",
  "    *)",
  "      printf '%s\\n' 'forge-relay: Hub credential response had no password' >&2",
  "      printf '%s\\n' 'quit=1'",
  "      exit 0",
  "      ;;",
  "  esac",
  "}; f",
].join("\n");

/** `git forge-gh <args>` shell alias (`!f() { ...; }; f`), POSIX sh. */
export const GIT_FORGE_GH_ALIAS: string = [
  "!f() {",
  '  cd -- "${GIT_PREFIX:-.}" || exit 1',
  // NB: extract with sed, not a case loop inside $() — older POSIX
  // shells (macOS /bin/sh) mis-parse `case` parentheses inside command
  // substitution. A failed fill yields an empty token and we fail closed.
  "  token=$(printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill | sed -n 's/^password=//p')",
  '  if [ -z "$token" ]; then',
  "    printf '%s\\n' 'forge-relay: failed to obtain a GitHub token for gh' >&2",
  "    exit 1",
  "  fi",
  '  GH_TOKEN="$token" GITHUB_TOKEN="$token" gh "$@"',
  "}; f",
].join("\n");

/**
 * Fixed invalid token used for GH_TOKEN/GITHUB_TOKEN when no initial lease
 * token is available. Plain `gh` fails with an auth error instead of ever
 * falling back to the device owner's personal login.
 */
export const INVALID_GH_TOKEN_PLACEHOLDER = "use-git-forge-gh";

export interface BuildGitHubAgentEnvInput {
  /**
   * Initial scoped installation token (GH_TOKEN/GITHUB_TOKEN). When empty
   * both are set to {@link INVALID_GH_TOKEN_PLACEHOLDER} (fail closed).
   */
  token: string;
  /** GitHub App slug (bot login is `<slug>[bot]`). */
  botSlug: string;
  /** Numeric user id of `<slug>[bot]`. */
  botUserId: number;
  /** Full credential-endpoint URL (session URL when there is a session). */
  credentialUrl: string;
  /** HMAC-derived capability for that endpoint (never stored). */
  credentialToken: string;
}

/**
 * The full Hub-owned environment for a `github` step, in a fixed order:
 * initial tokens, credential-endpoint coordinates, git hardening, then
 * GIT_CONFIG_COUNT/KEY_n/VALUE_n pairs (bot identity, SSH→HTTPS rewrite,
 * cleared extraheader/helpers, the HTTP credential helper, `forge-gh`).
 * Hub values must be spread AFTER any authored/step env so they win.
 */
export function buildGitHubAgentEnv(input: BuildGitHubAgentEnvInput): Record<string, string> {
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["user.name", `${input.botSlug}[bot]`],
    ["user.email", `${input.botUserId}+${input.botSlug}[bot]@users.noreply.github.com`],
    ["url.https://github.com/.insteadOf", "git@github.com:"],
    ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
    ["http.https://github.com/.extraheader", ""],
    ["credential.helper", ""],
    ["credential.https://github.com.helper", GITHUB_CREDENTIAL_HELPER],
    ["alias.forge-gh", GIT_FORGE_GH_ALIAS],
  ];
  const env: Record<string, string> = {};
  const initialToken = input.token !== "" ? input.token : INVALID_GH_TOKEN_PLACEHOLDER;
  env["GH_TOKEN"] = initialToken;
  env["GITHUB_TOKEN"] = initialToken;
  env["FORGE_RELAY_GITHUB_CREDENTIAL_URL"] = input.credentialUrl;
  env["FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN"] = input.credentialToken;
  env["GIT_CONFIG_GLOBAL"] = "/dev/null";
  env["GIT_CONFIG_NOSYSTEM"] = "1";
  env["GIT_TERMINAL_PROMPT"] = "0";
  env["GIT_CONFIG_COUNT"] = String(pairs.length);
  pairs.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}
