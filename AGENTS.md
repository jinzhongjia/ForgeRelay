# ForgeRelay — agent working rules

ForgeRelay is a Cloudflare Workers port of Paseo Hub. Read these first:

- `paseo-hub-cloudflare-plan.md` — the design (Chinese). It is the source of truth for behavior.
- `docs/implementation-plan.md` — module layout, interfaces, and the task you were given.
- `.reference/hub/` — upstream Paseo Hub source (read-only reference, Node + Postgres). Port logic from it; do not import from it.
- `.reference/paseo-daemon/relationship-remote.ts` — the daemon side of the WebSocket connection.

## Stack

- TypeScript (strict), ES modules, pnpm. Node 26 for tooling and tests.
- Runtime code in `src/` runs on Cloudflare Workers. **No `node:*` imports in `src/`**, no Node globals (`Buffer`, `process`). Use WebCrypto (`crypto.subtle`, `crypto.getRandomValues`, `crypto.randomUUID`), `TextEncoder`, `fetch`.
- Allowed runtime deps: `zod`, `yaml`. Ask (in your final report) before adding anything else.
- Tests: `vitest` running in Node. Tests live next to code as `*.test.ts`. Use the Node SQLite adapter in `test/sql-node.ts` for anything touching storage.

## Rules

1. Stay inside the files/directories your task names. If you must touch something else, say so in your final report.
2. Do not edit `package.json`, `tsconfig.json`, `wrangler.jsonc`, or `vitest.config.ts` unless your task says so.
3. Do not run `git commit`, `git push`, or change branches. The orchestrator commits.
4. Before finishing, run `pnpm typecheck` and `pnpm test` and make them pass. Report the exact final output lines.
5. Keep functions small and pure where possible. Inject time (`now: () => number`), randomness, `fetch`, and storage; never read the clock or globals deep inside logic.
6. Store times as integer epoch milliseconds. Store booleans as 0/1. Store JSON as TEXT.
7. Never log or store secrets or raw credentials. Store only verifiers/hashes.
8. When upstream behavior and the design doc disagree, follow the design doc and note it in a comment.
9. Final report: list files created/changed, what is done, what is not done, and test results.
