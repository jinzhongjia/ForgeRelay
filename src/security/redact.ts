// Best-effort credential masking for free text that comes from outside the
// Hub and is shown to a user — e.g. a daemon provider's error message
// ("Invalid API key: sk-ant-…"). It is defence in depth, not a guarantee:
// only the formats below are recognised. Every pattern is linear (no nested
// quantifiers) so hostile input cannot cause catastrophic backtracking.

export const REDACTED = "***";

type Replacement = string | ((match: string) => string);

function maskLongRun(run: string): string {
  return /[A-Za-z]/u.test(run) && /[0-9]/u.test(run) ? REDACTED : run;
}

const PATTERNS: readonly [RegExp, Replacement][] = [
  // PEM private keys (whole block).
  [/-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END[A-Z ]*PRIVATE KEY-----|$)/gu, REDACTED],
  // URL userinfo: scheme://user:pass@host -> scheme://***@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]*@/giu, `$1${REDACTED}@`],
  // HTTP auth schemes.
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gu, `$1 ${REDACTED}`],
  // JWTs.
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/gu, REDACTED],
  // Vendor-prefixed tokens.
  [/\bsk-[A-Za-z0-9_-]{8,}/gu, REDACTED], // OpenAI / Anthropic (sk-, sk-ant-, sk-proj-)
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/gu, REDACTED], // GitHub classic tokens
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/gu, REDACTED], // GitHub fine-grained PAT
  [/\bglpat-[A-Za-z0-9_-]{16,}/gu, REDACTED], // GitLab
  [/\bxox[abposr]-[A-Za-z0-9-]{8,}/gu, REDACTED], // Slack
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, REDACTED], // AWS access key id
  [/\bAIza[0-9A-Za-z_-]{30,}/gu, REDACTED], // Google API key
  [/\bhf_[A-Za-z0-9]{16,}/gu, REDACTED], // Hugging Face
  [/\bnpm_[A-Za-z0-9]{16,}/gu, REDACTED], // npm
  // key=value / key: value for credential-looking keys (keep the key).
  [
    /\b((?:api[_-]?key|access[_-]?key|secret(?:[_-]?key)?|client[_-]?secret|token|auth[_-]?token|access[_-]?token|refresh[_-]?token|password|passwd|pwd)["']?\s*[:=]\s*["']?)[^\s"',;&]+/giu,
    `$1${REDACTED}`,
  ],
  // Long opaque runs (>= 32 chars, letters AND digits): generic API keys,
  // hex secrets. '/', '.' and '-' are excluded so paths and dashed model
  // names (claude-sonnet-4-5-20250929) survive.
  [/[A-Za-z0-9_+=]{32,}/gu, maskLongRun],
];

/** Replace recognisable credentials in `text` with {@link REDACTED}. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) {
    out =
      typeof replacement === "string"
        ? out.replace(pattern, replacement)
        : out.replace(pattern, (match) => replacement(match));
  }
  return out;
}
