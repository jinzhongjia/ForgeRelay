import { ApiError } from "../api/client";
import type { SupportedLocale } from "../../../src/i18n/core/locales";
import { closeParenFor, openParenFor } from "../i18n/format";
import type { TranslationKey } from "../i18n";
import type { MessageParams } from "../../../src/i18n/core/messages";

// Small pure helpers shared by the auth pages. Nothing here sends or stores
// anything: the password hint is computed locally from the typed password
// only (panel-spa-plan §2), and error text always comes from the server
// envelope (generic credential messages, 429 retry hint from Retry-After).

/** Group a base32 secret into blocks of 4 for manual entry into an authenticator. */
export function formatBase32Secret(secret: string): string {
  const cleaned = secret.replace(/\s+/g, "").toUpperCase();
  const groups: string[] = [];
  for (let i = 0; i < cleaned.length; i += 4) groups.push(cleaned.slice(i, i + 4));
  return groups.join(" ");
}

/**
 * Live password-policy hint (12–256 chars, not the username). Computed
 * entirely client-side; the server remains authoritative (it additionally
 * rejects a built-in common-password list).
 */
export function passwordHint(
  password: string,
  username = "jinzhongjia",
  t: (key: TranslationKey, params?: MessageParams) => string,
): string {
  if (password === "") return "";
  if (password.length < 12) {
    return t("password.tooShort", { min: 12, count: password.length });
  }
  if (password.length > 256) return t("password.tooLong", { max: 256 });
  if (password.toLowerCase() === username.toLowerCase()) return t("password.sameAsUsername");
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) =>
    re.test(password),
  ).length;
  if (password.length >= 20 && classes >= 3) return t("password.strengthGood");
  if (classes >= 3) return t("password.lengthOkMixed");
  return t("password.lengthOkSuggest");
}

/** Client-side policy check used to enable/disable submit (server validates too). */
export function passwordPolicyProblem(
  password: string,
  username = "jinzhongjia",
  t: (key: TranslationKey, params?: MessageParams) => string,
): string | null {
  if (password.length < 12) return t("password.minLength", { min: 12 });
  if (password.length > 256) return t("password.maxLength", { max: 256 });
  if (password.toLowerCase() === username.toLowerCase()) return t("password.sameAsUsername");
  return null;
}

/** Strip everything but digits and cap at 6 (TOTP codes are exactly 6 digits). */
export function normalizeTotpCode(value: string): string {
  return value.replace(/\D/g, "").slice(0, 6);
}

/** Label for a Retry-After delay (seconds or minutes). */
export function retryDelayText(seconds: number, locale: SupportedLocale): string {
  const unit = seconds < 60 ? "second" : "minute";
  const value = seconds < 60 ? seconds : Math.ceil(seconds / 60);
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(value);
}

function passwordPolicyIssueMessage(
  details: unknown,
  t: (key: TranslationKey, params?: MessageParams) => string,
): string | null {
  if (details === null || typeof details !== "object" || !("issues" in details)) return null;
  const raw = (details as { issues?: unknown }).issues;
  if (!Array.isArray(raw)) return null;
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || !("code" in entry)) continue;
    switch ((entry as { code?: unknown }).code) {
      case "too_short":
        return t("password.minLength", { min: 12 });
      case "too_long":
        return t("password.maxLength", { max: 256 });
      case "same_as_username":
        return t("password.sameAsUsername");
      case "common_password":
        return t("password.common");
    }
  }
  return null;
}

/**
 * Human message for an auth-flow error: the server's (generic) message,
 * plus the retry delay for 429 rate-limit/lockout responses when the
 * server provided one via the Retry-After header.
 */
export function authErrorMessage(
  error: unknown,
  fallback: string,
  t: (key: TranslationKey, params?: MessageParams) => string,
  locale: SupportedLocale,
): string {
  if (error instanceof ApiError) {
    if (error.status === 429) {
      const base = t("error.rateLimited");
      return error.retryAfterSeconds !== undefined
        ? `${base}${openParenFor(locale)}${t("auth.retryAfter", { delay: retryDelayText(error.retryAfterSeconds, locale) })}${closeParenFor(locale)}`
        : base;
    }
    if (t !== undefined) {
      if (error.code === "invalid_credentials") return t("error.invalidCredentials");
      if (error.code === "invalid_totp") return t("error.invalidTotp");
      if (error.code === "network_error") return t("error.networkError");
      if (error.code === "validation_failed") {
        return passwordPolicyIssueMessage(error.details, t) ?? t("error.validationFailed");
      }
    }
    return error.message !== "" ? error.message : fallback;
  }
  if (error instanceof Error && error.message !== "") return error.message;
  return fallback;
}

/**
 * Download a text file via Blob + object URL, revoking the URL immediately
 * after the click. Used for the one-time recovery codes (.txt). Injectable
 * for tests; the defaults use the browser globals.
 */
export function downloadTextFile(
  filename: string,
  text: string,
  deps: {
    createObjectURL?: (blob: Blob) => string;
    revokeObjectURL?: (url: string) => void;
    clickAnchor?: (url: string, filename: string) => void;
  } = {},
): void {
  const createObjectURL = deps.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob));
  const revokeObjectURL = deps.revokeObjectURL ?? ((url: string) => URL.revokeObjectURL(url));
  const clickAnchor =
    deps.clickAnchor ??
    ((url: string, name: string) => {
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    });
  const url = createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  try {
    clickAnchor(url, filename);
  } finally {
    revokeObjectURL(url);
  }
}

/** Shorten a user-agent string for table display (full value stays in `title`). */
export function shortenUserAgent(userAgent: string | null, max = 48): string {
  if (userAgent === null || userAgent === "") return "—";
  if (userAgent.length <= max) return userAgent;
  return `${userAgent.slice(0, max - 1)}…`;
}
