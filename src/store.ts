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
  migrate,
  type Price,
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
  private priceCache: Record<string, Price> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(SCHEMA);
    migrate(this.exec);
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

  getPrices(): Record<string, Price> {
    if (this.priceCache) return this.priceCache;
    const prices: Record<string, Price> = {};
    for (const row of this.exec("SELECT * FROM prices")) {
      prices[String(row.model)] = {
        input: Number(row.input),
        cached: Number(row.cached),
        output: Number(row.output),
      };
    }
    this.priceCache = prices;
    return prices;
  }

  /** Replaces the whole price table. */
  setPrices(prices: Record<string, Price>): Record<string, Price> {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM prices");
      for (const [model, p] of Object.entries(prices)) {
        this.ctx.storage.sql.exec(
          "INSERT INTO prices (model, input, cached, output) VALUES (?, ?, ?, ?)",
          model,
          p.input,
          p.cached,
          p.output,
        );
      }
    });
    this.priceCache = null;
    this.cache.clear();
    return this.getPrices();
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
    const value = collectStats(
      this.exec,
      { ...options, prices: this.getPrices() },
      now,
    );
    this.cache.set(key, { at: now, value });
    return value;
  }

  logs(options: LogsOptions = {}): LogsResponse {
    return collectLogs(this.exec, { ...options, prices: this.getPrices() });
  }
}

export function statsStore(env: Env) {
  return env.STATS.get(env.STATS.idFromName("global"));
}
