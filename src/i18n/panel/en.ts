// English is the source-of-truth catalog for server-generated panel content
// (system diagnostics and the starter YAML comments). Keep keys stable.
export const panelEn = {
  "panel.common.set": "Set",
  "panel.common.notSet": "Not set",

  "panel.check.webhookSecret.label": "Webhook secret is configured",
  "panel.check.webhookSecret.missing": "Not set: webhooks will be rejected",
  "panel.check.pepper.label": "Pepper is configured",
  "panel.check.pepper.missing": "Not set: device credential verification is unavailable",
  "panel.check.completion.label": "Completion secret is configured",
  "panel.check.completion.missing": "Not set: execution completion callbacks are unavailable",
  "panel.check.appId.label": "GitHub App ID is configured",
  "panel.check.appPrivateKey.label": "GitHub App private key is configured",
  "panel.check.appPrivateKey.missing": "Not set: write the PKCS#8 PEM using stdin (see README)",
  "panel.check.appPrivateKey.pkcs1":
    "Invalid format: detected PKCS#1 (BEGIN RSA PRIVATE KEY); convert it to PKCS#8 (BEGIN PRIVATE KEY) first",
  "panel.check.appPrivateKey.missingPemLines":
    "Invalid format: missing BEGIN/END PRIVATE KEY lines; paste the complete PKCS#8 PEM",
  "panel.check.appPrivateKey.valid": "Set (valid PKCS#8 format)",
  "panel.check.publicUrl.label": "PUBLIC_URL is bound to the real domain and matches this request",
  "panel.check.publicUrl.placeholder":
    "PUBLIC_URL is still a placeholder: bind a custom domain first, then set PUBLIC_URL to exactly that domain (protocol + hostname, no trailing slash) and redeploy",
  "panel.check.publicUrl.match": "Set and matches the origin of this panel request",
  "panel.check.publicUrl.mismatch":
    "Does not match the origin of this panel request (PUBLIC_URL origin {expectedOrigin}, current request {requestOrigin})",
  "panel.check.githubSync.label": "GitHub sync status",
  "panel.check.githubSync.never": 'Not synced yet: click "Sync now" on the GitHub page',
  "panel.check.githubSync.result":
    "{status} ({installations} installations, {repositories} repositories), last synced {time}{errorPart}",
  "panel.check.githubSync.succeeded": "Succeeded",
  "panel.check.githubSync.failed": "Failed",
  "panel.check.githubSync.errorPart": ", error: {message}",
  "panel.check.account.label": "Account is configured and TOTP is enabled",
  "panel.check.account.missing":
    "Not set: complete first-time setup (SETUP_TOKEN required; see README)",
  "panel.check.setupToken.label": "SETUP_TOKEN was deleted after setup",
  "panel.check.setupToken.deleteAfterSetup": "Delete the SETUP_TOKEN secret after setup",
  "panel.check.setupToken.deleted": "Deleted",
  "panel.check.setupToken.pendingSetup":
    "First-time setup is not complete: SETUP_TOKEN is used for initial setup",
  "panel.check.setupToken.missingBeforeSetup":
    "First-time setup is not complete and SETUP_TOKEN is not configured",
  "panel.check.allowlist.label":
    "Every trigger in every active config declares a non-empty sender allowlist",
  "panel.check.allowlist.noConfigs": "No active configs yet",
  "panel.check.allowlist.pass": {
    one: "Checked {count} active config; all passed",
    other: "Checked {count} active configs; all passed",
  },
  "panel.check.allowlist.missing": "Missing allowlist: {list}",
  "panel.check.allowlist.problem": "{repo} / trigger {trigger}",
  "panel.check.botLoop.label": "No bot loop risk warnings",
  "panel.check.botLoop.none": "No bot loop warnings found",
  "panel.check.botLoop.warning":
    "Trigger {trigger} admits bots and steps can write {permissions}, which may create a loop",

  "panel.starter.daemonComment":
    "Device slug copied from the Devices page after pairing; the repository must already be cloned on that device at the absolute cwd path",
  "panel.starter.modeComment1":
    "Unattended runs need an explicit mode, otherwise the agent may stop at a permission confirmation;",
  "panel.starter.modeComment2":
    "bypassPermissions is high risk (tool calls are no longer confirmed individually); use it only in a personal environment",
} as const;

export type PanelMessageKey = keyof typeof panelEn;
