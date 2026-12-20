import { DurableObject } from "cloudflare:workers";
import type { RequestRecord } from "./analytics";
import {
  AUTH_MIGRATIONS,
  SCHEMA as AUTH_SCHEMA,
  type SqlResult,
  type SqlValue,
} from "./db";
import type { Env } from "./env";
import {
  collectHosts,
  HOST_RETENTION_MS,
  HOSTS_SCHEMA,
  type HostSample,
  insertSample,
  MIN_SAMPLE_GAP_MS,
} from "./hosts";
import {
  collectPayload,
  collectRun,
  collectRuns,
  type RunsOptions,
} from "./runs";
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
import type { Span } from "./trace";
import {
  collectTrace,
  collectTraces,
  insertSpans,
  type TracesOptions,
} from "./traces";

export interface AdmitCheck {
  keyId: string;
  rpm?: number;
  budget?: { tokens?: number; requests?: number; since: number };
}

export type AdmitResult =
  | { ok: true }
  | { ok: false; code: string; message: string; retryAfter?: number };

const RETENTION_MS = 180 * 86_400_000;
const CACHE_TTL_MS = 15_000;
/**
 * Captured bodies may use this much of the database; past it the oldest
 * bodies are dropped first. Metadata rows are never evicted for space.
 */
const STORAGE_BUDGET_BYTES = 6 * 1024 ** 3;
const EVICT_BATCH = 500;

/** Single SQLite-backed Durable Object holding users, passkeys, sessions, and tokens. */
export class AuthStore extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(AUTH_SCHEMA);
    for (const [table, column, type] of AUTH_MIGRATIONS) {
      const columns = ctx.storage.sql
        .exec(`PRAGMA table_info(${table})`)
        .toArray()
        .map((row) => String(row.name));
      if (!columns.includes(column)) {
        ctx.storage.sql.exec(
          `ALTER TABLE ${table} ADD COLUMN ${column} ${type}`,
        );
      }
    }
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
  private inserts = 0;
  private rateWindows = new Map<string, number[]>();
  private hostLast = new Map<string, number>();
  private lastHostPrune = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(SCHEMA);
    ctx.storage.sql.exec(HOSTS_SCHEMA);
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
    this.ctx.storage.sql.exec("DELETE FROM payloads");
    this.ctx.storage.sql.exec("DELETE FROM spans");
    this.cache.clear();
    return removed;
  }

  async record(record: RequestRecord): Promise<void> {
    insertRecord(this.exec, record);
    this.cache.clear();
    if (++this.inserts % 50 === 0) this.evictPayloads();
    const now = Date.now();
    if (now - this.lastPrune > 86_400_000) {
      this.lastPrune = now;
      this.ctx.storage.sql.exec(
        "DELETE FROM requests WHERE ts < ?",
        now - RETENTION_MS,
      );
      this.ctx.storage.sql.exec(
        "DELETE FROM payloads WHERE ts < ?",
        now - RETENTION_MS,
      );
      this.ctx.storage.sql.exec(
        "DELETE FROM spans WHERE start < ?",
        now - RETENTION_MS,
      );
    }
  }

  /**
   * Drops the oldest captured bodies and spans until the database is under
   * budget, so client spans cannot push out prompts on their own.
   */
  private evictPayloads(): void {
    const sql = this.ctx.storage.sql;
    for (
      let round = 0;
      round < 20 && sql.databaseSize > STORAGE_BUDGET_BYTES;
      round++
    ) {
      const removed =
        sql.exec(
          "DELETE FROM payloads WHERE request_id IN (SELECT request_id FROM payloads ORDER BY ts LIMIT ?)",
          EVICT_BATCH,
        ).rowsWritten +
        sql.exec(
          "DELETE FROM spans WHERE rowid IN (SELECT rowid FROM spans ORDER BY start LIMIT ?)",
          EVICT_BATCH * 4,
        ).rowsWritten;
      if (removed === 0) break;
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

  /**
   * Tokens and requests a key (and any key it minted) used since a time.
   * Refused requests (upstream "-") are logged but never count.
   */
  usage(
    items: Array<{ keyId: string; since: number }>,
  ): Record<string, { tokens: number; requests: number }> {
    const result: Record<string, { tokens: number; requests: number }> = {};
    for (const { keyId, since } of items) {
      const [row] = this.exec(
        `SELECT COALESCE(SUM(t), 0) AS t, COALESCE(SUM(n), 0) AS n FROM (
           SELECT SUM(total_tokens) AS t, COUNT(*) AS n FROM requests WHERE key_id = ? AND ts >= ? AND upstream != '-'
           UNION ALL
           SELECT SUM(total_tokens), COUNT(*) FROM requests WHERE parent_key_id = ? AND ts >= ? AND upstream != '-'
         )`,
        keyId,
        since,
        keyId,
        since,
      );
      result[keyId] = {
        tokens: Number(row?.t ?? 0),
        requests: Number(row?.n ?? 0),
      };
    }
    return result;
  }

  /**
   * Admits one request against every budget and rate limit that applies to
   * it. Budgets count finished requests, so a burst can overshoot slightly.
   */
  admit(checks: AdmitCheck[]): AdmitResult {
    const now = Date.now();
    for (const check of checks) {
      if (!check.budget) continue;
      const used = this.usage([
        { keyId: check.keyId, since: check.budget.since },
      ])[check.keyId] ?? { tokens: 0, requests: 0 };
      if (
        check.budget.tokens !== undefined &&
        used.tokens >= check.budget.tokens
      ) {
        return {
          ok: false,
          code: "token_budget_exceeded",
          message: `Token budget used: ${used.tokens} of ${check.budget.tokens}`,
        };
      }
      if (
        check.budget.requests !== undefined &&
        used.requests >= check.budget.requests
      ) {
        return {
          ok: false,
          code: "request_budget_exceeded",
          message: `Request budget used: ${used.requests} of ${check.budget.requests}`,
        };
      }
    }
    const windows: number[][] = [];
    for (const check of checks) {
      if (!check.rpm) continue;
      const recent = (this.rateWindows.get(check.keyId) ?? []).filter(
        (t) => now - t < 60_000,
      );
      this.rateWindows.set(check.keyId, recent);
      if (recent.length >= check.rpm) {
        const oldest = recent[0] ?? now;
        return {
          ok: false,
          code: "rate_limited",
          message: `Rate limit: ${check.rpm} requests per minute`,
          retryAfter: Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000)),
        };
      }
      windows.push(recent);
    }
    for (const window of windows) window.push(now);
    return { ok: true };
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

  runs(options: RunsOptions = {}) {
    return collectRuns(this.exec, options);
  }

  run(runId: string) {
    return collectRun(this.exec, runId);
  }

  payload(requestId: string) {
    const payload = collectPayload(this.exec, requestId);
    if (!payload) return null;
    return { ...payload, trace: collectTrace(this.exec, requestId) };
  }

  traces(options: TracesOptions = {}) {
    return collectTraces(this.exec, options);
  }

  trace(id: string) {
    return collectTrace(this.exec, id);
  }

  /** One `gw agent` report; false when it came too soon after the last. */
  ingestHostSample(sample: HostSample): boolean {
    const last = this.hostLast.get(sample.host) ?? 0;
    if (sample.ts - last < MIN_SAMPLE_GAP_MS) return false;
    this.hostLast.set(sample.host, sample.ts);
    insertSample(this.exec, sample);
    if (sample.ts - this.lastHostPrune > 86_400_000) {
      this.lastHostPrune = sample.ts;
      this.exec(
        "DELETE FROM host_samples WHERE ts < ?",
        sample.ts - HOST_RETENTION_MS,
      );
    }
    return true;
  }

  hosts(options: { range?: string; host?: string } = {}) {
    return collectHosts(this.exec, options);
  }

  /** Spans a client sent over OTLP. */
  ingestSpans(spans: Span[]): number {
    this.ctx.storage.transactionSync(() => insertSpans(this.exec, spans));
    this.evictPayloads();
    return spans.length;
  }
}

export function statsStore(env: Env) {
  return env.STATS.get(env.STATS.idFromName("global"));
}
