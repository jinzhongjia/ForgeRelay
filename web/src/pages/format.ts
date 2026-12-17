import { createEffect, createSignal } from "solid-js";
import type { Resource } from "solid-js";
import { ApiError } from "../api/client";
import type { TranslationKey } from "../i18n";
import { truncateMiddle } from "../ui/IdText";

/** Normalize a router search/params value (string | string[]) to a string. */
export function paramText(value: unknown): string {
  if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : "";
  return typeof value === "string" ? value : "";
}

/** URL-encode one path segment. */
export function seg(value: string | number): string {
  return encodeURIComponent(String(value));
}

/** "owner/repo#123" repository reference, or the bare repo name. */
export function repoRef(fullName: string, itemNumber: number | null): string {
  return itemNumber !== null ? `${fullName}#${itemNumber}` : fullName;
}

/** Short middle-truncated id for table link text. */
export function shortId(value: string): string {
  return truncateMiddle(value, 8, 6);
}

const ERROR_TRANSLATION_KEYS: Readonly<Record<string, TranslationKey>> = {
  config_generation_failed: "error.configGenerationFailed",
  conflict: "error.conflict",
  csrf_failed: "error.csrfFailed",
  invalid_credentials: "error.invalidCredentials",
  invalid_cursor: "error.invalidCursor",
  invalid_json: "error.invalidJson",
  invalid_totp: "error.invalidTotp",
  invalid_user_code: "error.invalidUserCode",
  method_not_allowed: "error.methodNotAllowed",
  network_error: "error.networkError",
  not_found: "error.notFound",
  partial_in_use: "error.partialInUse",
  payload_too_large: "error.payloadTooLarge",
  rate_limited: "error.rateLimited",
  slug_conflict: "error.slugConflict",
  unauthorized: "error.unauthorized",
  validation_failed: "error.validationFailed",
};

const UNKNOWN_RESOURCE_ERROR_MESSAGE = "Unknown error";

export type TranslateFn = (
  key: TranslationKey,
  params?: Record<string, string | number | boolean | null>,
) => string;

/** Human message for a caught load/mutation error, using stable API error codes when a translator is supplied. */
export function errorMessage(error: unknown, fallback: string, translate: TranslateFn): string {
  if (error instanceof ApiError) {
    const key = ERROR_TRANSLATION_KEYS[error.code];
    if (key !== undefined && translate !== undefined) return translate(key);
    if (error.code === "network_error" && translate !== undefined)
      return translate("error.networkError");
    return error.message;
  }
  if (error instanceof Error) {
    if (error.message === UNKNOWN_RESOURCE_ERROR_MESSAGE) return translate("error.unknown");
    return error.message;
  }
  return fallback;
}

/**
 * "Data last loaded at" timestamp for PageHeader's updated-at label.
 * Call `markUpdated` after every successful load (initial load counts);
 * pass `updatedAt()` to PageHeader.
 */
export function createLastUpdated() {
  const [updatedAt, setUpdatedAt] = createSignal<number | null>(null);
  return {
    updatedAt,
    markUpdated: () => setUpdatedAt(Date.now()),
  };
}

/**
 * Mark the page updated whenever a resource reaches the ready state
 * (initial load, refetch and `mutate` all land there). Accessing the
 * resource only in the ready branch avoids re-entering an errored
 * resource, whose accessor would throw.
 */
export function trackResourceUpdated<T>(resource: Resource<T>, markUpdated: () => void): void {
  createEffect(() => {
    if (resource.state === "ready") {
      resource();
      markUpdated();
    }
  });
}

/** Whether a resource currently holds readable data (ready/refreshing). */
export function hasResourceData<T>(resource: Resource<T>): boolean {
  return resource.state === "ready" || resource.state === "refreshing";
}

/**
 * Refetch a resource with no readable data (pending/errored) and turn
 * its captured load error back into a throw (`refetch()` itself resolves
 * instead of rejecting). A successful refetch clears the errored state,
 * which a plain `mutate` cannot do. Responses are never legitimately
 * `undefined`, so an undefined result means the load failed.
 */
export async function refetchOrThrow<T>(
  resource: Resource<T>,
  refetch: () => T | Promise<T> | undefined | null,
): Promise<T> {
  const result = await refetch();
  if (result === undefined) {
    throw resource.error ?? new Error(UNKNOWN_RESOURCE_ERROR_MESSAGE);
  }
  return result as T;
}

/** Set document.title for the current page ("Devices · ForgeRelay"); pass an accessor for localized titles. */
export function usePageTitle(title: string | (() => string)): void {
  createEffect(() => {
    const value = typeof title === "function" ? title() : title;
    document.title = `${value} · ForgeRelay`;
  });
}

/**
 * Allow only https: URLs built from API data, for external links.
 * Returns null for anything else so callers can render plain text.
 */
export function safeHttpsUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw === "") return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Pretty JSON for an unknown value (payloads, inputs, audit details). */
export function stringifyUnknown(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Compact one-line rendering for table cells. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? "—";
  } catch {
    return "—";
  }
}

/** Config issue path as dotted text, with a localized document-root label. */
export function issuePathText(path: readonly (string | number)[], rootLabel: string): string {
  if (path.length === 0) return rootLabel;
  return path.map((segment) => String(segment)).join(".");
}
