import type { RequestRecord } from "./analytics";

export function round(value: number, digits = 0): number {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/** Nearest-rank percentile; returns 0 for an empty sample. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const index = Math.min(sorted.length - 1, Math.max(0, rank));
  return sorted[index] ?? 0;
}

export interface RangeConfig {
  range: string;
  since: number;
  until: number;
  bucketMs: number;
}

const RANGES: Record<string, { windowMs: number; bucketMs: number }> = {
  "24h": { windowMs: 86_400_000, bucketMs: 3_600_000 },
  "7d": { windowMs: 7 * 86_400_000, bucketMs: 6 * 3_600_000 },
  "30d": { windowMs: 30 * 86_400_000, bucketMs: 86_400_000 },
  all: { windowMs: 365 * 86_400_000, bucketMs: 7 * 86_400_000 },
};

export function rangeConfig(
  range: string | undefined,
  now: number,
): RangeConfig {
  const name = range && Object.hasOwn(RANGES, range) ? range : "24h";
  const config = RANGES[name] ?? { windowMs: 86_400_000, bucketMs: 3_600_000 };
  return {
    range: name,
    since: now - config.windowMs,
    until: now,
    bucketMs: config.bucketMs,
  };
}

export interface StatsSummary {
  requests: number;
  errors: number;
  errorRate: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  avgTtftMs: number;
  p50TtftMs: number;
  p95TtftMs: number;
  avgTokensPerSec: number;
  requestBytes: number;
  responseBytes: number;
  audioSeconds: number;
}

export interface StatsPoint {
  t: number;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  avgMs: number;
  avgTtftMs: number | null;
}

export interface StatsGroup {
  key: string;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  avgMs: number;
  avgTtftMs: number | null;
}

export interface StatsRecent {
  ts: number;
  requestId: string;
  keyId: string | null;
  keyName: string | null;
  upstream: string;
  method: string;
  path: string;
  endpointKind: string;
  model: string | null;
  client: string | null;
  stream: boolean;
  status: number;
  errorType: string | null;
  stopReason: string | null;
  ms: number;
  ttftMs: number | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokensPerSec: number | null;
  requestBytes: number;
  responseBytes: number;
  audioSeconds: number | null;
  authKind: string;
}

export interface StatsResponse {
  range: string;
  since: number;
  until: number;
  bucketMs: number;
  generatedAt: number;
  summary: StatsSummary;
  series: StatsPoint[];
  models: StatsGroup[];
  keys: StatsGroup[];
  upstreams: StatsGroup[];
  endpoints: StatsGroup[];
  statuses: Array<{ status: number; count: number }>;
  recent: StatsRecent[];
}

export interface StatsOptions {
  range?: string;
  keyId?: string;
  model?: string;
  limit?: number;
}

export const SCHEMA = `CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  key_id TEXT,
  key_name TEXT,
  user_id TEXT,
  upstream TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  endpoint_kind TEXT NOT NULL,
  model TEXT,
  client TEXT,
  stream INTEGER NOT NULL DEFAULT 0,
  status INTEGER NOT NULL,
  error_type TEXT,
  stop_reason TEXT,
  ms INTEGER NOT NULL,
  ttft_ms INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  tokens_per_sec REAL,
  request_bytes INTEGER NOT NULL DEFAULT 0,
  response_bytes INTEGER NOT NULL DEFAULT 0,
  audio_seconds REAL,
  auth_kind TEXT NOT NULL DEFAULT 'api_key'
);
CREATE INDEX IF NOT EXISTS requests_ts ON requests (ts DESC);
CREATE INDEX IF NOT EXISTS requests_key ON requests (key_id, ts DESC);
CREATE INDEX IF NOT EXISTS requests_model ON requests (model, ts DESC);`;

export type SqlValue = string | number | null;
export type SqlExec = (
  sql: string,
  ...bindings: SqlValue[]
) => Record<string, unknown>[];

export function insertRecord(exec: SqlExec, record: RequestRecord): void {
  exec(
    `INSERT INTO requests (
      ts, request_id, key_id, key_name, user_id, upstream, method, path,
      endpoint_kind, model, client, stream, status, error_type, stop_reason,
      ms, ttft_ms, input_tokens, output_tokens, total_tokens, cached_tokens,
      tokens_per_sec, request_bytes, response_bytes, audio_seconds, auth_kind
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    record.ts,
    record.requestId,
    record.keyId,
    record.keyName,
    record.userId,
    record.upstream,
    record.method,
    record.path,
    record.endpointKind,
    record.model ?? null,
    record.client,
    record.stream ? 1 : 0,
    record.status,
    record.errorType,
    record.stopReason,
    record.ms,
    record.ttftMs,
    record.inputTokens,
    record.outputTokens,
    record.totalTokens,
    record.cachedTokens,
    record.tokensPerSec,
    record.requestBytes,
    record.responseBytes,
    record.audioSeconds,
    record.authKind,
  );
}

function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function optNum(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function rowToRecent(row: Record<string, unknown>): StatsRecent {
  return {
    ts: num(row.ts),
    requestId: String(row.request_id ?? ""),
    keyId: row.key_id === null ? null : String(row.key_id),
    keyName: row.key_name === null ? null : String(row.key_name),
    upstream: String(row.upstream ?? "unknown"),
    method: String(row.method ?? "GET"),
    path: String(row.path ?? "/"),
    endpointKind: String(row.endpoint_kind ?? "native"),
    model: row.model === null ? null : String(row.model),
    client: row.client === null ? null : String(row.client),
    stream: num(row.stream) === 1,
    status: num(row.status),
    errorType: row.error_type === null ? null : String(row.error_type),
    stopReason: row.stop_reason === null ? null : String(row.stop_reason),
    ms: num(row.ms),
    ttftMs: optNum(row.ttft_ms),
    inputTokens: num(row.input_tokens),
    outputTokens: num(row.output_tokens),
    totalTokens: num(row.total_tokens),
    tokensPerSec: optNum(row.tokens_per_sec),
    requestBytes: num(row.request_bytes),
    responseBytes: num(row.response_bytes),
    audioSeconds: optNum(row.audio_seconds),
    authKind: String(row.auth_kind ?? "api_key"),
  };
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function groupRows(
  rows: StatsRecent[],
  keyOf: (row: StatsRecent) => string | null,
): StatsGroup[] {
  const groups = new Map<
    string,
    {
      requests: number;
      errors: number;
      inputTokens: number;
      outputTokens: number;
      ms: number[];
      ttft: number[];
    }
  >();
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    let group = groups.get(key);
    if (!group) {
      group = {
        requests: 0,
        errors: 0,
        inputTokens: 0,
        outputTokens: 0,
        ms: [],
        ttft: [],
      };
      groups.set(key, group);
    }
    group.requests += 1;
    if (row.status >= 400) group.errors += 1;
    group.inputTokens += row.inputTokens;
    group.outputTokens += row.outputTokens;
    group.ms.push(row.ms);
    if (row.ttftMs !== null) group.ttft.push(row.ttftMs);
  }
  return [...groups.entries()]
    .map(([key, group]) => ({
      key,
      requests: group.requests,
      errors: group.errors,
      inputTokens: group.inputTokens,
      outputTokens: group.outputTokens,
      avgMs: round(average(group.ms), 2),
      avgTtftMs: group.ttft.length > 0 ? round(average(group.ttft), 2) : null,
    }))
    .sort((a, b) => b.requests - a.requests || a.key.localeCompare(b.key));
}

/** Aggregates request rows for the dashboard API. */
export function collectStats(
  exec: SqlExec,
  options: StatsOptions = {},
  now = Date.now(),
): StatsResponse {
  const config = rangeConfig(options.range, now);
  const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 50)));
  const where = ["ts >= ?", "ts <= ?"];
  const bindings: SqlValue[] = [config.since, config.until];
  if (options.keyId) {
    where.push("key_id = ?");
    bindings.push(options.keyId);
  }
  if (options.model) {
    where.push("model = ?");
    bindings.push(options.model);
  }
  const rawRows = exec(
    `SELECT * FROM requests WHERE ${where.join(" AND ")} ORDER BY ts DESC, id DESC`,
    ...bindings,
  );
  const rows = rawRows.map(rowToRecent);

  const errors = rows.filter((row) => row.status >= 400).length;
  const requests = rows.length;
  const msValues = rows.map((row) => row.ms);
  const ttftValues = rows
    .map((row) => row.ttftMs)
    .filter((value): value is number => value !== null);
  const tpsValues = rows
    .map((row) => row.tokensPerSec)
    .filter((value): value is number => value !== null && value > 0);
  const summary: StatsSummary = {
    requests,
    errors,
    errorRate: requests > 0 ? round(errors / requests, 4) : 0,
    inputTokens: rows.reduce((sum, row) => sum + row.inputTokens, 0),
    outputTokens: rows.reduce((sum, row) => sum + row.outputTokens, 0),
    totalTokens: rows.reduce((sum, row) => sum + row.totalTokens, 0),
    avgMs: round(average(msValues), 2),
    p50Ms: round(percentile(msValues, 50), 2),
    p95Ms: round(percentile(msValues, 95), 2),
    avgTtftMs: round(average(ttftValues), 2),
    p50TtftMs: round(percentile(ttftValues, 50), 2),
    p95TtftMs: round(percentile(ttftValues, 95), 2),
    avgTokensPerSec: round(average(tpsValues), 2),
    requestBytes: rows.reduce((sum, row) => sum + row.requestBytes, 0),
    responseBytes: rows.reduce((sum, row) => sum + row.responseBytes, 0),
    audioSeconds: round(
      rows.reduce((sum, row) => sum + (row.audioSeconds ?? 0), 0),
      2,
    ),
  };

  const buckets = new Map<
    number,
    {
      requests: number;
      errors: number;
      inputTokens: number;
      outputTokens: number;
      ms: number;
      ttftSum: number;
      ttftCount: number;
    }
  >();
  const bucketStart =
    Math.floor(config.since / config.bucketMs) * config.bucketMs;
  for (let t = bucketStart; t <= config.until; t += config.bucketMs) {
    buckets.set(t, {
      requests: 0,
      errors: 0,
      inputTokens: 0,
      outputTokens: 0,
      ms: 0,
      ttftSum: 0,
      ttftCount: 0,
    });
  }
  for (const row of rows) {
    const bucket = Math.floor(row.ts / config.bucketMs) * config.bucketMs;
    const entry = buckets.get(bucket);
    if (!entry) continue;
    entry.requests += 1;
    if (row.status >= 400) entry.errors += 1;
    entry.inputTokens += row.inputTokens;
    entry.outputTokens += row.outputTokens;
    entry.ms += row.ms;
    if (row.ttftMs !== null) {
      entry.ttftSum += row.ttftMs;
      entry.ttftCount += 1;
    }
  }
  const series: StatsPoint[] = [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, entry]) => ({
      t,
      requests: entry.requests,
      errors: entry.errors,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      avgMs: entry.requests > 0 ? round(entry.ms / entry.requests, 2) : 0,
      avgTtftMs:
        entry.ttftCount > 0 ? round(entry.ttftSum / entry.ttftCount, 2) : null,
    }));

  const statusCounts = new Map<number, number>();
  for (const row of rows) {
    statusCounts.set(row.status, (statusCounts.get(row.status) ?? 0) + 1);
  }
  const statuses = [...statusCounts.entries()]
    .map(([status, count]) => ({ status, count }))
    .sort((a, b) => b.count - a.count || a.status - b.status);

  return {
    range: config.range,
    since: config.since,
    until: config.until,
    bucketMs: config.bucketMs,
    generatedAt: now,
    summary,
    series,
    models: groupRows(rows, (row) => row.model || null),
    keys: groupRows(rows, (row) => row.keyName ?? "anonymous"),
    upstreams: groupRows(rows, (row) => row.upstream),
    endpoints: groupRows(rows, (row) => row.endpointKind),
    statuses,
    recent: rows.slice(0, limit),
  };
}
