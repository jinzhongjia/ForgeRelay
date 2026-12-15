---
name: forgerelay-config
description: Read, validate and save ForgeRelay Hub project configs (GitHub triggers -> Paseo agents) through the Hub's agent API. Use when the user asks to add/change a ForgeRelay trigger, environment, or project config, or to set up ForgeRelay for a repository.
---

# ForgeRelay config via the agent API

Hub base URL: `$FORGERELAY_URL` (default `https://paseo-forge-relay.nvimer.org`).
Token file: `~/.config/forgerelay/token` (a `frk_...` Bearer token, mode 600). Never print the token.

## 1. Get a token (device authorization, only if the token file is missing or the API returns 401)

```bash
BASE=${FORGERELAY_URL:-https://paseo-forge-relay.nvimer.org}
curl -sS -X POST "$BASE/api/device/code" -H 'content-type: application/json' \
  -d '{"client_name":"Claude Code on <hostname>","scopes":["config:read","config:write"]}'
```

Show the user the `user_code` and `verification_uri` and ask them to open the page, type the code,
and approve it with their TOTP. Request only `["config:read"]` when you will not save anything.
Then poll every `interval` seconds (honour `slow_down` by adding 5 s) until success or the code expires:

```bash
curl -sS -X POST "$BASE/api/device/token" -H 'content-type: application/json' \
  -d '{"device_code":"<device_code>"}'
```

- `authorization_pending`: keep polling. `slow_down`: increase the interval by 5 s.
- `access_denied` / `expired_token`: stop and tell the user.
- On success, save `access_token` with `umask 077; mkdir -p ~/.config/forgerelay; printf %s "$TOKEN" > ~/.config/forgerelay/token`.

## 2. Use the API

```bash
AUTH="Authorization: Bearer $(cat ~/.config/forgerelay/token)"
curl -sS -H "$AUTH" "$BASE/api/v1/reference"          # YAML schema reference, events, starter YAML. Read this first.
curl -sS -H "$AUTH" "$BASE/api/v1/projects"           # existing projects
curl -sS -H "$AUTH" "$BASE/api/v1/projects/<id>/config"   # active YAML + version
curl -sS -H "$AUTH" "$BASE/api/v1/devices"            # enrolled daemons (use slug in environments[].daemon)
curl -sS -H "$AUTH" "$BASE/api/v1/devices/<slug>/projects"  # project paths on that daemon (use as cwd)
curl -sS -H "$AUTH" -H 'content-type: application/json' -X POST "$BASE/api/v1/config/validate" \
  --data-binary @<(jq -n --rawfile yaml config.yaml '{yaml:$yaml}')
curl -sS -H "$AUTH" -H 'content-type: application/json' -X POST "$BASE/api/v1/configs" \
  --data-binary @<(jq -n --rawfile yaml config.yaml --argjson v <activeVersion|null> --arg note "<why>" \
    '{yaml:$yaml, baseVersion:$v, note:$note}')
```

## Rules

- Saving activates the config immediately. Always: fetch the current YAML, edit it minimally, validate,
  show the user the diff, then save with `baseVersion` = the version you fetched. New project: `baseVersion: null`.
- On `409` someone changed the config meanwhile: refetch, re-apply the change, validate again.
- On `422` fix the reported errors; do not save with errors. Mention warnings to the user.
- Every trigger needs an allowlist (`filters.from_users` or `filters.author_associations`). Never widen it
  or add `bypassPermissions` / GitHub write permissions unless the user explicitly asked for it.
- `403 insufficient_scope` means the token lacks `config:write`; run the device flow again requesting it.
