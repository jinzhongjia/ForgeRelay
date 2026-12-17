import { translateMessage, type MessageParams } from "../core/messages";
import { DEFAULT_LOCALE, type SupportedLocale } from "../core/locales";
import type { InvocationRejection } from "../../github/invocation";
import { githubEn, type GitHubMessageKey } from "./en";
import { githubZhCN } from "./zh-CN";

const catalogs: Record<SupportedLocale, Record<GitHubMessageKey, string>> = {
  en: githubEn,
  "zh-CN": githubZhCN,
};

export function translateGitHubMessage(
  locale: SupportedLocale,
  key: GitHubMessageKey,
  params: MessageParams = {},
): string {
  return translateMessage(catalogs, DEFAULT_LOCALE, locale, key, params);
}

export function formatGitHubInvocationRejection(
  rejection: InvocationRejection,
  locale: SupportedLocale,
): string {
  switch (rejection.code) {
    case "invalid_choice":
      return translateGitHubMessage(locale, "github.invocation.invalidChoice", {
        inputName: rejection.inputName,
      });
    case "invalid_type":
      return translateGitHubMessage(locale, "github.invocation.invalidType", {
        inputName: rejection.inputName,
        expectedType: rejection.expectedType,
      });
    case "duplicate_input":
      return translateGitHubMessage(locale, "github.invocation.duplicateInput", {
        inputName: rejection.inputName,
      });
    case "missing_required":
      return translateGitHubMessage(locale, "github.invocation.missingRequired", {
        inputName: rejection.inputName,
      });
    case "invalid_default_type":
      return translateGitHubMessage(locale, "github.invocation.invalidDefaultType", {
        inputName: rejection.inputName,
        expectedType: rejection.expectedType,
      });
    case "invalid_default_choice":
      return translateGitHubMessage(locale, "github.invocation.invalidDefaultChoice", {
        inputName: rejection.inputName,
      });
  }
}

export function formatStartupTimeoutNotice(
  locale: SupportedLocale,
  device: string | undefined,
  reason: string | undefined,
): string {
  const devicePart =
    device === undefined
      ? ""
      : translateGitHubMessage(locale, "github.run.startupTimeout.devicePart", { device });
  const reasonPart =
    reason === undefined || reason.length === 0
      ? ""
      : translateGitHubMessage(locale, "github.run.startupTimeout.reasonPart", { reason });
  return translateGitHubMessage(locale, "github.run.startupTimeout", { devicePart, reasonPart });
}
