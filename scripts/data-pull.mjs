// Local debug-data pull (docs/auth-plan.md §6, docs/debug-data.md).
//
//   pnpm data:pull
//
// Reads a debug:read API key, pulls every allowlisted table page by page
// from GET /panel/api/debug/tables + /panel/api/debug/snapshot, and writes
//   <root>/<UTC timestamp>/snapshot.json
//   <root>/<UTC timestamp>/hub.sqlite
// where <root> defaults to <repo>/.debug-data (override FORGE_DEBUG_DATA_DIR,
// used by the e2e suite for isolation). Directories are 0700, files 0600,
// and only the 5 newest pulls are kept.
//
// Key sources, in order:
//   1. FORGE_DEBUG_API_KEY env var (explicit override — tests/CI, and it
//      keeps a stale Keychain entry from shadowing a test key),
//   2. macOS Keychain: security find-generic-password -s forge-relay
//      -a debug-api-key -w (execFile, no shell).
// The key is never printed or logged; every error message is passed
// through redact() with the key before it can reach a terminal.
//
// Base URL: FORGE_HUB_URL, default https://paseo-forge-relay.nvimer.org.
// https is required unless the host is 127.0.0.1 or localhost (local
// `wrangler dev`), so the key never crosses the wire in plaintext to a
// real host.
//
// hub.sqlite schema choice: run the real migrate() from
// src/db/schema.ts (imported via Node 26 type stripping; migrate only
// needs the small Sql adapter below over node:sqlite), rebuild each
// exported table with exactly the API-exported (allowlisted) columns
// (types taken from the real PRAGMA) and drop every table the API did
// not export, then insert the exported rows. So the local file mirrors the real
// schema for exported data, yet contains no excluded table and no
// excluded column at all — not even as empty credential structure.
// (A plain generated SQL schema would also satisfy the letter of §6, but
// deriving definitions from the migrated real schema keeps column types
// in lock-step with production as the schema evolves; the rebuild step
// is what strips non-allowlisted columns, including any added later.)

import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_BASE_URL = "https://paseo-forge-relay.nvimer.org";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUTPUT_ROOT = join(REPO_ROOT, ".debug-data");
const PAGE_LIMIT = 1000;
const KEEP_PULLS = 5;
const MAX_429_RETRIES = 4;
const MAX_PAGES_PER_TABLE = 10_000;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// The resolved key, kept only so error text can be redacted. Never printed.
let REDACT_SECRET = "";

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

function redact(text, secret = REDACT_SECRET) {
  const value = String(text);
  return secret ? value.split(secret).join("***") : value;
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

// --- Base URL ---------------------------------------------------------------

function resolveBaseUrl() {
  const raw = (process.env.FORGE_HUB_URL ?? "").trim() || DEFAULT_BASE_URL;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("FORGE_HUB_URL is not a valid URL");
  }
  const localHttp =
    url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  if (url.protocol !== "https:" && !localHttp) {
    throw new Error(
      "refusing to send the debug API key over plaintext http to a non-local host " +
        "(https is required unless the host is 127.0.0.1/localhost)",
    );
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
}

// --- API key ----------------------------------------------------------------

function keyFromKeychain() {
  return new Promise((resolvePromise) => {
    execFile(
      "security",
      ["find-generic-password", "-s", "forge-relay", "-a", "debug-api-key", "-w"],
      { shell: false, timeout: 15_000, maxBuffer: 4096 },
      (error, stdout) => {
        if (error) {
          resolvePromise(null);
          return;
        }
        const value = String(stdout).trim();
        resolvePromise(value === "" ? null : value);
      },
    );
  });
}

async function resolveApiKey() {
  const fromEnv = (process.env.FORGE_DEBUG_API_KEY ?? "").trim();
  if (fromEnv !== "") {
    REDACT_SECRET = fromEnv;
    return fromEnv;
  }
  if (process.platform === "darwin") {
    const fromKeychain = await keyFromKeychain();
    if (fromKeychain !== null) {
      REDACT_SECRET = fromKeychain;
      return fromKeychain;
    }
  }
  throw new Error(
    "no debug API key found: set FORGE_DEBUG_API_KEY or store one in the macOS " +
      "Keychain (see docs/debug-data.md)",
  );
}

// --- Debug export fetch (paged, 429-tolerant) --------------------------------

async function fetchJson(baseUrl, path) {
  for (let attempt = 0; ; attempt += 1) {
    let response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        headers: {
          authorization: `Bearer ${REDACT_SECRET}`,
          accept: "application/json",
        },
      });
    } catch (error) {
      throw new Error(
        `debug export request failed (${path}): ${redact(error instanceof Error ? error.message : String(error))}`,
      );
    }
    const text = await response.text();
    if (response.status === 429 && attempt < MAX_429_RETRIES) {
      // Debug export is limited to 60/min per key server-side; wait out
      // the window and retry the same page instead of failing the pull.
      const retryAfter = Number(response.headers.get("retry-after") ?? "");
      const waitSeconds =
        Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 120) : 2;
      await sleep(waitSeconds * 1000);
      continue;
    }
    if (!response.ok) {
      throw new Error(
        `debug export request failed (${path}): HTTP ${response.status} ${redact(text.slice(0, 300))}`,
      );
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`debug export returned invalid JSON (${path})`);
    }
  }
}

async function pullAllTables(baseUrl) {
  const tablesResponse = await fetchJson(baseUrl, "/panel/api/debug/tables");
  if (!Array.isArray(tablesResponse?.tables)) {
    throw new Error("debug export returned an unexpected /tables shape");
  }
  const exported = [];
  for (const info of tablesResponse.tables) {
    if (
      typeof info?.name !== "string" ||
      !IDENT_RE.test(info.name) ||
      !Array.isArray(info.columns)
    ) {
      throw new Error("debug export returned a table with an invalid name or columns");
    }
    const columns = info.columns.filter(
      (column) => typeof column === "string" && IDENT_RE.test(column),
    );
    if (columns.length !== info.columns.length) {
      throw new Error(`debug export returned invalid column names for ${info.name}`);
    }
    const rows = [];
    let pageColumns = columns;
    let cursor = null;
    for (let page = 0; page < MAX_PAGES_PER_TABLE; page += 1) {
      const query = cursor
        ? `?table=${encodeURIComponent(info.name)}&limit=${PAGE_LIMIT}&cursor=${encodeURIComponent(cursor)}`
        : `?table=${encodeURIComponent(info.name)}&limit=${PAGE_LIMIT}`;
      const snapshot = await fetchJson(baseUrl, `/panel/api/debug/snapshot${query}`);
      if (
        snapshot?.table !== info.name ||
        !Array.isArray(snapshot.rows) ||
        !Array.isArray(snapshot.columns)
      ) {
        throw new Error(`debug export returned an unexpected snapshot for ${info.name}`);
      }
      pageColumns = snapshot.columns;
      rows.push(...snapshot.rows);
      cursor =
        typeof snapshot.nextCursor === "string" && snapshot.nextCursor !== ""
          ? snapshot.nextCursor
          : null;
      if (cursor === null) break;
      if (page === MAX_PAGES_PER_TABLE - 1) {
        throw new Error(`debug export pagination for ${info.name} did not terminate`);
      }
    }
    exported.push({ name: info.name, columns: pageColumns, rows });
  }
  return {
    schemaVersion: tablesResponse.schemaVersion ?? null,
    tables: exported,
  };
}

// --- hub.sqlite ---------------------------------------------------------------

function createSqlAdapter(db) {
  let depth = 0;
  return {
    all(query, ...bindings) {
      return db.prepare(query).all(...bindings);
    },
    one(query, ...bindings) {
      return db.prepare(query).get(...bindings);
    },
    run(query, ...bindings) {
      const result = db.prepare(query).run(...bindings);
      return { changes: Number(result.changes) };
    },
    script(sqlText) {
      db.exec(sqlText);
    },
    transaction(fn) {
      if (depth === 0) {
        db.exec("BEGIN");
        depth += 1;
        try {
          const value = fn();
          db.exec("COMMIT");
          return value;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        } finally {
          depth -= 1;
        }
      }
      const savepoint = `sp_${depth}`;
      db.exec(`SAVEPOINT ${savepoint}`);
      depth += 1;
      try {
        const value = fn();
        db.exec(`RELEASE ${savepoint}`);
        return value;
      } catch (error) {
        db.exec(`ROLLBACK TO ${savepoint}`);
        db.exec(`RELEASE ${savepoint}`);
        throw error;
      } finally {
        depth -= 1;
      }
    },
  };
}

function normalizeValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" || typeof value === "string") return value;
  return JSON.stringify(value);
}

async function buildSqlite(path, exportedTables) {
  let migrate;
  try {
    ({ migrate } = await import("../src/db/schema.ts"));
  } catch (error) {
    throw new Error(
      `failed to load src/db/schema.ts (Node 26 type stripping is required): ${redact(
        error instanceof Error ? error.message : String(error),
      )}`,
    );
  }
  const db = new DatabaseSync(path);
  try {
    const sql = createSqlAdapter(db);
    migrate(sql);

    // Capture the real schema's column types for the exported tables
    // first. The exported tables are then rebuilt with exactly the
    // API-allowlisted columns (definitions from that real schema) BEFORE
    // any rows are inserted — inserting allowlisted columns into the
    // full production schema would trip NOT NULL constraints on excluded
    // columns (daemons.credential_verifier, executions.completion_token_hash,
    // pending_rpcs.payload, ...), and this order never needs placeholders.
    const schemaInfoByTable = new Map();
    for (const table of exportedTables) {
      const info = sql.all(`PRAGMA table_info(${table.name})`);
      schemaInfoByTable.set(table.name, new Map(info.map((row) => [row.name, row])));
    }

    // Drop every table the API did not export (accounts, sessions, api
    // keys, enrollment/pairing/lease material, ... — present only because
    // migrate() created the full production schema).
    const exportedNames = new Set(exportedTables.map((table) => table.name));
    const allTables = sql
      .all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .map((row) => row.name)
      .filter((name) => IDENT_RE.test(name));
    for (const name of allTables) {
      if (!exportedNames.has(name)) sql.run(`DROP TABLE IF EXISTS ${quoteIdent(name)}`);
    }

    // Rebuild each exported table (still empty) with exactly the exported
    // columns, so no excluded column (credential_verifier,
    // completion_token_hash, ...) exists in the local file either.
    for (const table of exportedTables) {
      const infoByName = schemaInfoByTable.get(table.name) ?? new Map();
      const kept = table.columns.filter((column) => infoByName.has(column));
      if (kept.length === 0) continue;
      const definitions = kept
        .map((column) => {
          const type = infoByName.get(column)?.type;
          return type ? `${quoteIdent(column)} ${type}` : quoteIdent(column);
        })
        .join(", ");
      const tempName = `__pull_${table.name}`;
      sql.run(`DROP TABLE IF EXISTS ${quoteIdent(tempName)}`);
      sql.run(`CREATE TABLE ${quoteIdent(tempName)} (${definitions})`);
      sql.run(`DROP TABLE ${quoteIdent(table.name)}`);
      sql.run(`ALTER TABLE ${quoteIdent(tempName)} RENAME TO ${quoteIdent(table.name)}`);
    }

    // Insert only the API-allowlisted columns/rows into the rebuilt tables.
    sql.transaction(() => {
      for (const table of exportedTables) {
        if (table.rows.length === 0) continue;
        const infoByName = schemaInfoByTable.get(table.name) ?? new Map();
        const columns = table.columns.filter((column) => infoByName.has(column));
        if (columns.length === 0) continue;
        const columnList = columns.map(quoteIdent).join(", ");
        const placeholders = columns.map(() => "?").join(", ");
        const insert = db.prepare(
          `INSERT OR REPLACE INTO ${quoteIdent(table.name)} (${columnList}) VALUES (${placeholders})`,
        );
        for (const row of table.rows) {
          insert.run(...columns.map((column) => normalizeValue(row?.[column] ?? null)));
        }
      }
    });

    sql.script("VACUUM;");
  } finally {
    db.close();
  }
  chmodSync(path, 0o600);
}

// --- Output dirs / retention --------------------------------------------------

function ensureDir0700(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function prunePulls(root) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const stale of dirs.slice(KEEP_PULLS)) {
    rmSync(join(root, stale), { recursive: true, force: true });
  }
}

function timestampName(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
}

// --- Main ---------------------------------------------------------------------

async function main() {
  const apiKey = await resolveApiKey();
  void apiKey; // held only in REDACT_SECRET / request headers, never printed
  const baseUrl = resolveBaseUrl();
  const { schemaVersion, tables } = await pullAllTables(baseUrl);

  const outputRoot = process.env.FORGE_DEBUG_DATA_DIR
    ? resolve(process.env.FORGE_DEBUG_DATA_DIR)
    : DEFAULT_OUTPUT_ROOT;
  const pullDir = join(outputRoot, timestampName());
  ensureDir0700(outputRoot);
  ensureDir0700(pullDir);

  const snapshot = {
    pulledAt: new Date().toISOString(),
    hubUrl: baseUrl,
    schemaVersion,
    tables: tables.map((table) => ({
      name: table.name,
      columns: table.columns,
      rows: table.rows,
    })),
  };
  const snapshotPath = join(pullDir, "snapshot.json");
  const sqlitePath = join(pullDir, "hub.sqlite");
  try {
    writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
    chmodSync(snapshotPath, 0o600);
    await buildSqlite(sqlitePath, tables);
  } catch (error) {
    // A failed pull leaves no half-written pull dir behind.
    rmSync(pullDir, { recursive: true, force: true });
    throw error;
  }

  prunePulls(outputRoot);

  const totalRows = tables.reduce((sum, table) => sum + table.rows.length, 0);
  console.log(`Debug pull written to ${pullDir}`);
  console.log(`Schema version: ${schemaVersion ?? "unknown"}`);
  for (const table of tables) {
    console.log(`  ${table.name}: ${table.rows.length} rows`);
  }
  console.log(`Total rows: ${totalRows}`);
  console.log(`Files: ${snapshotPath}`);
  console.log(`Files: ${sqlitePath}`);
}

try {
  await main();
} catch (error) {
  console.error(redact(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
