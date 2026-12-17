import type { Sql } from "../db/sql";
import type { GitHubClient } from "../github/types";
import type { DeviceClassifier } from "../ai/types";
import type { Dispatcher } from "../daemons/types";

// HubContext (implementation plan §2). Everything time-, randomness-,
// storage- and IO-shaped is injected here so core logic stays pure and
// testable without a Durable Object.

export interface HubSecrets {
  webhookSecret: string; // GitHub webhook secret
  pepper: string; // daemon credential verifier pepper
  completionSecret: string; // completion token HMAC key
  appId: string; // GitHub App id
  appPrivateKeyPem: string; // GitHub App private key (PKCS#8 PEM)
}

export interface SocketTransport {
  send(daemonId: string, frame: string): boolean; // false if not connected
  close(daemonId: string, code: number, reason: string): void;
  connected(daemonId: string): { generation: number } | undefined;
}

export interface HubContext {
  sql: Sql;
  now(): number;
  uuid(): string;
  randomBytes(n: number): Uint8Array;
  secrets: HubSecrets;
  publicUrl: string; // e.g. https://hub.example.com (no trailing slash)
  github: GitHubClient; // src/github/client.ts
  classifier: DeviceClassifier; // src/ai/classifier.ts
  sockets: SocketTransport;
  dispatcher: Dispatcher; // src/daemons/dispatcher.ts
  log(level: "info" | "warn" | "error", event: string, fields?: Record<string, unknown>): void;
  /** Injected fetch for Hub-owned GitHub reads (scheduled change checks); defaults to global fetch. */
  fetch?: typeof fetch;
  /** Optional DO hook to re-arm the alarm after claiming a schedule lease (before an await). */
  armAlarm?: () => Promise<void> | void;
}
