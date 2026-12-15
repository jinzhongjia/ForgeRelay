import { sha256Hex } from "../security/crypto";
import {
  STATIC_TEMPLATE_VARIABLES,
  extractVariables,
  validateTemplate,
} from "./template";

// Prompt partials (upstream `.reference/hub/src/config/prompt-partials.ts`
// + `prompt-partial-limits.ts`, ported). Deviations from upstream, per the
// ForgeRelay design: partials are stored in the hub database (a global
// library shared by every project) instead of the repository under
// `.paseo/workflows/`, and content is read live at dispatch time rather
// than pinned to a config commit. Paths here are therefore the plain
// relative include paths (`partials/pr-review.md`), with no root prefix.
//
// Pure helpers only: path validation, limits, hashing, and the static-only
// template validation applied when a partial is saved. No SQL, no clock.

export const MAX_PROMPT_PARTIAL_COUNT = 100;
export const MAX_PROMPT_PARTIAL_PATH_LENGTH = 512;
export const MAX_PROMPT_PARTIAL_CONTENT_BYTES = 1_000_000;
export const MAX_PROMPT_PARTIAL_TOTAL_BYTES = 5_000_000;

/** Upstream name for the combined-content cap. */
export const MAX_PROMPT_PARTIAL_BUNDLE_BYTES = MAX_PROMPT_PARTIAL_TOTAL_BYTES;

export class PromptPartialResolutionError extends Error {
  constructor(message: string) {
    super(`invalid prompt partial: ${message}`);
    this.name = "PromptPartialResolutionError";
  }
}

/**
 * Repeatedly percent-decode (upstream `decodePromptPartialPath`): decoding
 * stops at a fixed point, a NUL byte is rejected, and any `%XX` left over
 * after decoding is treated as an encoding trick. At most 8 rounds.
 */
function decodePromptPartialPath(value: string): string {
  let decoded = value;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      throw new PromptPartialResolutionError(`path contains invalid encoding: ${value}`);
    }
    if (next === decoded) break;
    decoded = next;
  }
  if (decoded.includes("\0")) {
    throw new PromptPartialResolutionError(`path contains a null byte: ${value}`);
  }
  if (/%[0-9a-f]{2}/iu.test(decoded)) {
    throw new PromptPartialResolutionError(`path contains encoded characters: ${value}`);
  }
  return decoded;
}

/**
 * Validate and normalize a relative partial path. Backslashes are treated
 * as separators (so `partials\docs\a.md` and `partials/docs/a.md` are the
 * same stored path), percent-encoding is decoded first, and absolute
 * paths, drive letters, and empty/`.`/`..` segments are rejected.
 * Returns the canonical relative path. Throws
 * {@link PromptPartialResolutionError} on any violation.
 */
export function validatePromptPartialPath(value: string): string {
  const decoded = decodePromptPartialPath(value);
  if (decoded.length === 0) throw new PromptPartialResolutionError("path is empty");
  if (/^(?:[a-zA-Z]:[\\/]|[\\/])/u.test(decoded)) {
    throw new PromptPartialResolutionError("path must be relative");
  }

  const segments = decoded.replaceAll("\\", "/").split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw new PromptPartialResolutionError(
      `path must not contain empty, '.' or '..' segments: ${value}`,
    );
  }
  const normalized = segments.join("/");
  if (normalized.length > MAX_PROMPT_PARTIAL_PATH_LENGTH) {
    throw new PromptPartialResolutionError(
      `path exceeds the ${MAX_PROMPT_PARTIAL_PATH_LENGTH}-character limit`,
    );
  }
  return normalized;
}

export function isValidPromptPartialPath(value: string): boolean {
  try {
    validatePromptPartialPath(value);
    return true;
  } catch {
    return false;
  }
}

/** UTF-8 byte length of partial content (the limits are byte-based). */
export function promptPartialByteLength(content: string): number {
  return new TextEncoder().encode(content).byteLength;
}

/** SHA-256 hex of the UTF-8 content, via WebCrypto (upstream `hashPromptPartialContent`). */
export async function hashPromptPartialContent(content: string): Promise<string> {
  return sha256Hex(content);
}

/** Static template variables a stored partial may use: all static names except `routing.*`. */
export const PARTIAL_STATIC_TEMPLATE_VARIABLES: readonly string[] =
  STATIC_TEMPLATE_VARIABLES.filter((name) => !name.startsWith("routing."));

/**
 * Validate the templates in partial content against the STATIC variables
 * only (no `routing.*`, no `inputs.*`): partials are global and shared by
 * every project, so they cannot rely on a trigger's inputs or routing.
 * Returns user-facing error messages (empty when valid). Never includes
 * the content itself.
 */
export function validatePartialContent(content: string): string[] {
  const errors: string[] = [];
  const variables = extractVariables(content);
  const forbidden = new Set<string>();
  for (const variable of variables) {
    if (variable.startsWith("inputs.")) {
      forbidden.add(variable);
      errors.push(
        `template variable ${variable} is not allowed in a prompt partial; partials are global and may use only static template variables`,
      );
    } else if (variable.startsWith("routing.")) {
      forbidden.add(variable);
      errors.push(
        `template variable ${variable} is not allowed in a prompt partial; partials are global and may use only static template variables`,
      );
    }
  }
  for (const issue of validateTemplate(content, [])) {
    // Drop the generic "unknown template variable" duplicates for the
    // variables already reported with the clearer message above.
    const alreadyReported = variables.some(
      (variable) => forbidden.has(variable) && issue.message.includes(variable),
    );
    if (!alreadyReported) errors.push(issue.message);
  }
  return errors;
}
