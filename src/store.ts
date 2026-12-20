import { DurableObject } from "cloudflare:workers";
import type { RequestRecord } from "./analytics";
import { SCHEMA as AUTH_SCHEMA, type SqlResult, type SqlValue } from "./db";
import type { Env } from "./env";
import {
  collectLogs,
  collectStats,
  insertRecord,
  type LogsOptions,
  type LogsResponse,
  SCHEMA,
  type SqlExec,
  type StatsOptions,
  type StatsResponse,
} from "./stats";

const RETENTION_MS = 180 * 86_400_000;
const CACHE_TTL_MS = 15_000;

/** Single SQLite-backed Durable Object holding users, passkeys, sessions, and tokens. */
export class AuthStore extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(AUTH_SCHEMA);
  }

  query(sql: string, params: SqlValue[]): SqlResult {
    const cursor = this.ctx.storage.sql.exec(sql, ...params);
    const rows = cursor.toArray() as SqlResult["rows"];
    return { rows, changes: cursor.rowsWritten };
  }
}

/** Single SQLite-backed Durable Object holding per-request metadata. */
export class StatsStore extends DurableObject<Env> {
  private cache = new Map<string, { at: number; value: StatsResponse }>();
  private lastPrune = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(SCHEMA);
  }

  private exec: SqlExec = (sql, ...bindings) => {
    const cursor = this.ctx.storage.sql.exec(sql, ...bindings);
    return cursor.toArray() as Record<string, unknown>[];
  };

  /** Deletes every recorded request; returns how many were removed. */
  reset(): number {
    const removed = this.ctx.storage.sql.exec(
      "DELETE FROM requests",
    ).rowsWritten;
    this.cache.clear();
    return removed;
  }

  async record(record: RequestRecord): Promise<void> {
    insertRecord(this.exec, record);
    this.cache.clear();
    const now = Date.now();
    if (now - this.lastPrune > 86_400_000) {
      this.lastPrune = now;
      this.ctx.storage.sql.exec(
        "DELETE FROM requests WHERE ts < ?",
        now - RETENTION_MS,
      );
    }
  }

  stats(options: StatsOptions = {}): StatsResponse {
    const now = Date.now();
    const key = JSON.stringify({
      range: options.range ?? "24h",
      keyId: options.keyId ?? null,
      model: options.model ?? null,
      limit: options.limit ?? 50,
      tzOffset: options.tzOffset ?? 0,
    });
    const hit = this.cache.get(key);
    if (hit && now - hit.at < CACHE_TTL_MS) return hit.value;
    const value = collectStats(this.exec, options, now);
    this.cache.set(key, { at: now, value });
    return value;
  }

  logs(options: LogsOptions = {}): LogsResponse {
    return collectLogs(this.exec, options);
  }
}

export function statsStore(env: Env) {
  return env.STATS.get(env.STATS.idFromName("global"));
}
