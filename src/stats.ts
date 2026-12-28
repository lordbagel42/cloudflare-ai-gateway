import type { Capture, RequestRecord, StoredAudio } from "./analytics";
import type { SqlExec, SqlValue } from "./pg";
import { insertSpans } from "./traces";

export function round(value: number, digits = 0): number {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export interface RangeConfig {
  range: string;
  since: number;
  until: number;
  bucketMs: number;
}

const RANGES: Record<string, { windowMs: number; bucketMs: number }> = {
  "1h": { windowMs: 3_600_000, bucketMs: 60_000 },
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
  successRate: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens: number;
  /** Share of input tokens served from the prompt cache (0–1). */
  cacheRate: number;
  avgInputTokens: number;
  avgOutputTokens: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  avgTtftMs: number;
  p50TtftMs: number;
  p95TtftMs: number;
  p99TtftMs: number;
  avgTokensPerSec: number;
  p50TokensPerSec: number;
  requestBytes: number;
  responseBytes: number;
  audioSeconds: number;
  /** Share of requests that streamed their response (0–1). */
  streamRate: number;
  /** Summed request duration: how long the model hosts spent serving. */
  busyMs: number;
  peakConcurrency: number;
  uniqueModels: number;
  uniqueKeys: number;
  maxMs: number;
  toolCalls: number;
  /** Requests whose response called at least one tool. */
  toolRequests: number;
  avgMessages: number;
  maxMessages: number;
  reasoningTokens: number;
  /** Share of chat requests that reasoned (0–1). */
  thinkingRate: number;
  costUsd: number;
}

export interface StatsPoint {
  t: number;
  requests: number;
  errors: number;
  s2xx: number;
  s4xx: number;
  s5xx: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  avgTtftMs: number | null;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  p50TokensPerSec: number | null;
  requestBytes: number;
  responseBytes: number;
  audioSeconds: number;
  streamed: number;
  busyMs: number;
  peakConcurrency: number;
  toolCalls: number;
  costUsd: number;
}

export interface StatsGroup {
  key: string;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  avgTtftMs: number | null;
  p50TtftMs: number | null;
  avgTokensPerSec: number | null;
  busyMs: number;
  lastTs: number;
  toolCalls: number;
  costUsd: number;
}

/** Per-bucket values for the top keys of one dimension, plus "other". */
export interface StatsStack {
  keys: string[];
  requests: number[][];
  tokens: number[][];
  busyMs: number[][];
  cost: number[][];
}

export interface ToolStat {
  name: string;
  calls: number;
  requests: number;
}

export interface HistogramBin {
  lo: number;
  hi: number | null;
  count: number;
}

export interface ScatterPoint {
  inputTokens: number;
  outputTokens: number;
  ms: number;
  ttftMs: number | null;
  tokensPerSec: number | null;
  model: string | null;
  status: number;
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
  cachedTokens: number;
  tokensPerSec: number | null;
  requestBytes: number;
  responseBytes: number;
  audioSeconds: number | null;
  authKind: string;
  parentKeyId: string | null;
  effort: string | null;
  thinking: string | null;
  messages: number | null;
  toolCalls: number;
  toolNames: string | null;
  reasoningTokens: number | null;
  /** Cost equivalent at the configured per-model prices. */
  costUsd: number;
  runId: string | null;
  turn: number | null;
  /** A captured body was cut short. */
  truncated: boolean;
  traceId: string | null;
  /** Audio bodies stored in R2, downloadable from /api/logs/{id}/audio/{part}. */
  audio: StoredAudio[];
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
  clients: StatsGroup[];
  paths: StatsGroup[];
  stopReasons: StatsGroup[];
  errorTypes: StatsGroup[];
  authKinds: StatsGroup[];
  statuses: Array<{ status: number; count: number }>;
  stacks: {
    model: StatsStack;
    upstream: StatsStack;
    key: StatsStack;
    endpoint: StatsStack;
  };
  histograms: {
    latency: HistogramBin[];
    ttft: HistogramBin[];
    tokensPerSec: HistogramBin[];
    inputTokens: HistogramBin[];
    outputTokens: HistogramBin[];
  };
  /** Requests by local weekday (0 = Sunday) and hour, using tzOffset. */
  heatmap: number[][];
  scatter: ScatterPoint[];
  recent: StatsRecent[];
  tools: ToolStat[];
  efforts: StatsGroup[];
  thinking: StatsGroup[];
  /** Per-model prices behind costUsd, USD per million tokens. */
  prices: Record<string, Price>;
}

export interface StatsOptions {
  range?: string;
  keyId?: string;
  model?: string;
  limit?: number;
  /** Minutes behind UTC, as returned by Date.prototype.getTimezoneOffset. */
  tzOffset?: number;
}

export interface LogsOptions {
  range?: string;
  q?: string;
  status?: string;
  model?: string;
  upstream?: string;
  key?: string;
  endpoint?: string;
  stream?: string;
  minMs?: number;
  limit?: number;
}

export interface LogsResponse {
  range: string;
  since: number;
  until: number;
  bucketMs: number;
  total: number;
  series: Array<{
    t: number;
    requests: number;
    errors: number;
    inputTokens: number;
    outputTokens: number;
  }>;
  facets: {
    models: string[];
    upstreams: string[];
    keys: string[];
    endpoints: string[];
  };
  rows: StatsRecent[];
}

export const SCHEMA = `CREATE TABLE IF NOT EXISTS requests (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  ts BIGINT NOT NULL,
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
  tokens_per_sec DOUBLE PRECISION,
  request_bytes BIGINT NOT NULL DEFAULT 0,
  response_bytes BIGINT NOT NULL DEFAULT 0,
  audio_seconds DOUBLE PRECISION,
  auth_kind TEXT NOT NULL DEFAULT 'api_key',
  parent_key_id TEXT,
  effort TEXT,
  thinking TEXT,
  messages INTEGER,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  tool_names TEXT,
  reasoning_tokens INTEGER,
  run_id TEXT,
  run_key TEXT,
  session TEXT,
  parent_session TEXT,
  run_name TEXT,
  title TEXT,
  turn INTEGER,
  truncated INTEGER NOT NULL DEFAULT 0,
  trace_id TEXT,
  -- JSON list of audio stored in R2: [{ part, key, contentType, bytes }]
  audio TEXT
);
CREATE INDEX IF NOT EXISTS requests_ts ON requests (ts DESC);
CREATE INDEX IF NOT EXISTS requests_request ON requests (request_id);
CREATE INDEX IF NOT EXISTS requests_key ON requests (key_id, ts DESC);
CREATE INDEX IF NOT EXISTS requests_parent ON requests (parent_key_id, ts DESC);
CREATE INDEX IF NOT EXISTS requests_model ON requests (model, ts DESC);
CREATE INDEX IF NOT EXISTS requests_run ON requests (run_id, ts);
CREATE INDEX IF NOT EXISTS requests_run_key ON requests (run_key, ts DESC);
CREATE INDEX IF NOT EXISTS requests_session ON requests (session);
CREATE INDEX IF NOT EXISTS requests_parent_session ON requests (parent_session);
CREATE INDEX IF NOT EXISTS requests_trace ON requests (trace_id);
CREATE TABLE IF NOT EXISTS prices (
  model TEXT PRIMARY KEY,
  input DOUBLE PRECISION NOT NULL,
  cached DOUBLE PRECISION NOT NULL,
  output DOUBLE PRECISION NOT NULL
);
CREATE TABLE IF NOT EXISTS spans (
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  parent_span_id TEXT,
  request_id TEXT,
  service TEXT NOT NULL,
  name TEXT NOT NULL,
  start BIGINT NOT NULL,
  end_ts BIGINT NOT NULL,
  status TEXT NOT NULL,
  status_message TEXT,
  attributes TEXT,
  events TEXT,
  PRIMARY KEY (trace_id, span_id)
);
CREATE INDEX IF NOT EXISTS spans_start ON spans (start DESC);
CREATE INDEX IF NOT EXISTS spans_request ON spans (request_id);
CREATE TABLE IF NOT EXISTS rate_hits (
  key_id TEXT NOT NULL,
  ts BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_hits_key ON rate_hits (key_id, ts);
CREATE TABLE IF NOT EXISTS hidden_threads (
  key_hash TEXT PRIMARY KEY,
  ts BIGINT NOT NULL
);`;

/** USD per million tokens; cached input is billed at its own rate. */
export interface Price {
  input: number;
  cached: number;
  output: number;
}

/** A run with no session ID ends after this long without a request. */
export const RUN_IDLE_MS = 30 * 60_000;

/**
 * Picks the run a request belongs to. A client session ID always continues
 * its run. A conversation hash continues the run only while the conversation
 * keeps growing and has not been idle for RUN_IDLE_MS, so rerunning the same
 * prompt starts a new run. A step whose record arrives late (it started
 * before the latest one) still joins the run.
 */
async function assignRun(
  exec: SqlExec,
  record: RequestRecord,
): Promise<string | null> {
  const run = record.run;
  if (!run) return null;
  const [last] = await exec(
    "SELECT run_id, ts, ms, messages FROM requests WHERE run_key = ? ORDER BY ts DESC, id DESC LIMIT 1",
    run.key,
  );
  if (last?.run_id) {
    const startedBeforeLast =
      record.ts - record.ms < num(last.ts) - num(last.ms);
    const continues =
      run.session !== null ||
      (record.ts - num(last.ts) < RUN_IDLE_MS &&
        ((record.messages ?? 0) > num(last.messages) || startedBeforeLast));
    if (continues) return String(last.run_id);
  }
  return `run_${record.requestId.replace(/^req_/, "")}`;
}

/** Captured parts, kept together as one R2 object per request. */
const BODY_PARTS = ["request_headers", "request", "response"] as const;
export type BodyPart = (typeof BODY_PARTS)[number];
/** One captured part of a request, or null when none was kept. */
export type BodyReader = (
  requestId: string,
  part: BodyPart,
) => Promise<string | null>;

export const bodyKey = (requestId: string) => `bodies/${requestId}`;

/**
 * Writes a request's captured headers and bodies to R2 as one object. Bodies
 * can be megabytes, too big for the database; the bucket expires them after
 * 180 days, the same as request metadata.
 */
export async function storeBodies(
  bucket: R2Bucket,
  requestId: string,
  capture: Pick<Capture, "requestHeaders" | "requestBody" | "responseBody">,
): Promise<void> {
  const parts = [
    capture.requestHeaders ?? "",
    capture.requestBody ?? "",
    capture.responseBody ?? "",
  ];
  if (!parts.some(Boolean)) return;
  await bucket.put(bodyKey(requestId), parts.join(""), {
    httpMetadata: { contentType: "text/plain; charset=utf-8" },
    customMetadata: { lengths: parts.map((part) => part.length).join(",") },
  });
}

/** Reads captured parts back, fetching each request's object once. */
export function bodyReader(bucket: R2Bucket | undefined): BodyReader {
  const objects = new Map<string, Promise<string[] | null>>();
  const load = async (requestId: string) => {
    const object = await bucket?.get(bodyKey(requestId));
    if (!object) return null;
    const text = await object.text();
    let start = 0;
    return (object.customMetadata?.lengths ?? "").split(",").map((length) => {
      const part = text.slice(start, start + Number(length));
      start += Number(length);
      return part;
    });
  };
  return async (requestId, part) => {
    let parts = objects.get(requestId);
    if (!parts) {
      parts = load(requestId);
      objects.set(requestId, parts);
    }
    return (await parts)?.[BODY_PARTS.indexOf(part)] || null;
  };
}

/** Every requests column but the generated id, in insert order. */
export const REQUEST_COLUMNS = `ts, request_id, key_id, key_name, user_id,
  upstream, method, path, endpoint_kind, model, client, stream, status,
  error_type, stop_reason, ms, ttft_ms, input_tokens, output_tokens,
  total_tokens, cached_tokens, tokens_per_sec, request_bytes, response_bytes,
  audio_seconds, auth_kind, parent_key_id, effort, thinking, messages,
  tool_calls, tool_names, reasoning_tokens, run_id, run_key, session,
  parent_session, run_name, title, turn, truncated, trace_id, audio`;

export async function insertRecord(
  exec: SqlExec,
  record: RequestRecord,
): Promise<void> {
  const runId = await assignRun(exec, record);
  await exec(
    `INSERT INTO requests (${REQUEST_COLUMNS}) VALUES (${new Array(43).fill("?").join(", ")})`,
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
    record.parentKeyId ?? null,
    record.effort ?? null,
    record.thinking ?? null,
    record.messages ?? null,
    record.toolCalls ?? 0,
    record.toolNames ?? null,
    record.reasoningTokens ?? null,
    runId,
    record.run?.key ?? null,
    record.run?.session ?? null,
    record.run?.parentSession ?? null,
    record.run?.name ?? null,
    record.run?.title ?? null,
    record.run?.turn ?? null,
    record.capture?.truncated ? 1 : 0,
    record.traceId ?? null,
    record.audio?.length ? JSON.stringify(record.audio) : null,
  );
  if (record.spans?.length) await insertSpans(exec, record.spans);
}

export function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function optNum(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function rowToRecent(row: Record<string, unknown>): StatsRecent {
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
    cachedTokens: num(row.cached_tokens),
    tokensPerSec: optNum(row.tokens_per_sec),
    requestBytes: num(row.request_bytes),
    responseBytes: num(row.response_bytes),
    audioSeconds: optNum(row.audio_seconds),
    authKind: String(row.auth_kind ?? "api_key"),
    parentKeyId: row.parent_key_id == null ? null : String(row.parent_key_id),
    effort: row.effort == null ? null : String(row.effort),
    thinking: row.thinking == null ? null : String(row.thinking),
    messages: optNum(row.messages),
    toolCalls: num(row.tool_calls),
    toolNames: row.tool_names == null ? null : String(row.tool_names),
    reasoningTokens: optNum(row.reasoning_tokens),
    costUsd: num(row.cost),
    runId: row.run_id ? String(row.run_id) : null,
    turn: optNum(row.turn),
    truncated: num(row.truncated) === 1,
    traceId: typeof row.trace_id === "string" ? row.trace_id : null,
    audio: parseAudio(row.audio),
  };
}

function parseAudio(value: unknown): StoredAudio[] {
  if (typeof value !== "string" || !value) return [];
  try {
    const list = JSON.parse(value) as StoredAudio[];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

const STACK_TOP = 6;

const EDGES = {
  latency: [0, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000],
  ttft: [0, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000],
  tokensPerSec: [0, 10, 25, 50, 75, 100, 150, 200, 300],
  inputTokens: [1, 100, 500, 1_000, 5_000, 10_000, 25_000, 50_000, 100_000],
  outputTokens: [1, 10, 50, 100, 250, 500, 1_000, 2_500, 5_000],
};

/** Matching requests with their cost at the configured prices. */
export function pricedRequests(where: string): string {
  return `SELECT q.*,
      COALESCE(((q.input_tokens - LEAST(q.cached_tokens, q.input_tokens)) * p.input
        + LEAST(q.cached_tokens, q.input_tokens) * p.cached
        + q.output_tokens * p.output) / 1000000.0, 0) AS cost
    FROM requests q LEFT JOIN prices p ON p.model = q.model
    WHERE ${where}`;
}

/** Per-group aggregates over `r`; percentiles are nearest-rank. */
const AGG = `COUNT(*) AS requests,
  COUNT(*) FILTER (WHERE err) AS errors,
  SUM(input_tokens) AS "inputTokens",
  SUM(output_tokens) AS "outputTokens",
  SUM(cached_tokens) AS "cachedTokens",
  AVG(ms) AS "avgMs",
  percentile_disc(0.5) WITHIN GROUP (ORDER BY ms) AS "p50Ms",
  percentile_disc(0.95) WITHIN GROUP (ORDER BY ms) AS "p95Ms",
  AVG(ttft_ms) AS "avgTtftMs",
  percentile_disc(0.5) WITHIN GROUP (ORDER BY ttft_ms) AS "p50TtftMs",
  percentile_disc(0.95) WITHIN GROUP (ORDER BY ttft_ms) AS "p95TtftMs",
  AVG(tps) AS "avgTokensPerSec",
  percentile_disc(0.5) WITHIN GROUP (ORDER BY tps) AS "p50TokensPerSec",
  SUM(ms) AS "busyMs",
  MAX(ts) AS "lastTs",
  SUM(tool_calls) AS "toolCalls",
  SUM(cost) AS "costUsd"`;

/** The dimensions the usage charts stack by. */
const STACK_DIMS = `(VALUES
  ('model', COALESCE(NULLIF(model, ''), '(none)')),
  ('upstream', upstream),
  ('key', COALESCE(key_name, 'anonymous')),
  ('endpoint', endpoint_kind)) AS d(dim, k)`;

/** The breakdown tables; rows with no value for a dimension are left out. */
const GROUP_DIMS = `(VALUES
  ('models', NULLIF(model, '')),
  ('keys', COALESCE(key_name, 'anonymous')),
  ('upstreams', upstream),
  ('endpoints', endpoint_kind),
  ('clients', COALESCE(client, 'unknown')),
  ('paths', method || ' ' || path),
  ('stopReasons', stop_reason),
  ('errorTypes', CASE WHEN err THEN COALESCE(error_type,
    CASE WHEN status = 0 THEN 'network' ELSE 'http_' || status END) END),
  ('authKinds', auth_kind),
  ('efforts', effort),
  ('thinking', thinking)) AS d(dim, k)`;

type Row = Record<string, unknown>;

const rows = (value: unknown) => (Array.isArray(value) ? (value as Row[]) : []);
const opt = (value: unknown, digits: number) =>
  value === null || value === undefined ? null : round(num(value), digits);

function toGroup(row: Row): StatsGroup {
  return {
    key: String(row.k),
    requests: num(row.requests),
    errors: num(row.errors),
    inputTokens: num(row.inputTokens),
    outputTokens: num(row.outputTokens),
    cachedTokens: num(row.cachedTokens),
    avgMs: round(num(row.avgMs), 2),
    p50Ms: round(num(row.p50Ms), 2),
    p95Ms: round(num(row.p95Ms), 2),
    avgTtftMs: opt(row.avgTtftMs, 2),
    p50TtftMs: opt(row.p50TtftMs, 2),
    avgTokensPerSec: opt(row.avgTokensPerSec, 2),
    busyMs: Math.round(num(row.busyMs)),
    lastTs: num(row.lastTs),
    toolCalls: num(row.toolCalls),
    costUsd: round(num(row.costUsd), 6),
  };
}

const byRequests = (a: { requests: number; key: string }, b: typeof a) =>
  b.requests - a.requests || a.key.localeCompare(b.key);

/** Aggregates matching requests for the dashboard API in one query. */
export async function collectStats(
  exec: SqlExec,
  options: StatsOptions = {},
  now = Date.now(),
): Promise<StatsResponse> {
  const config = rangeConfig(options.range, now);
  const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 50)));
  const tzOffset = Number.isFinite(options.tzOffset)
    ? Math.max(-840, Math.min(840, Math.round(options.tzOffset ?? 0)))
    : 0;
  const where = ["q.ts >= ?", "q.ts <= ?"];
  const bindings: SqlValue[] = [config.since, config.until];
  if (options.keyId) {
    where.push("q.key_id = ?");
    bindings.push(options.keyId);
  }
  if (options.model) {
    where.push("q.model = ?");
    bindings.push(options.model);
  }
  // Integers computed here, so they are written into the query directly.
  const bms = config.bucketMs;
  const start = Math.floor(config.since / bms) * bms;
  const count = Math.floor((config.until - start) / bms) + 1;
  const tzMs = tzOffset * 60_000;
  const bucketOf = (expr: string) =>
    `GREATEST(0, FLOOR(((${expr}) - ${start})::float8 / ${bms}))::bigint`;
  const histogram = (name: keyof typeof EDGES, expr: string, when: string) =>
    `SELECT '${name}' AS h, width_bucket((${expr})::float8, ARRAY[${EDGES[name].join(", ")}]::float8[]) AS i, COUNT(*) AS n
       FROM r WHERE ${when} GROUP BY 2`;

  const [result] = await exec(
    `WITH r AS MATERIALIZED (
       SELECT x.*, (x.ts - ${start}) / ${bms} AS b,
         (x.status >= 400 OR x.status = 0) AS err,
         CASE WHEN x.tokens_per_sec > 0 THEN x.tokens_per_sec END AS tps
       FROM (${pricedRequests(where.join(" AND "))}) x
     ),
     -- Each bucket gets the part of a request's [ts - ms, ts] span inside it.
     split AS (
       SELECT r.model, r.upstream, r.key_name, r.endpoint_kind, g AS b,
         LEAST(r.ts, ${start} + (g + 1) * ${bms}) - GREATEST(r.ts - r.ms, ${start} + g * ${bms}) AS part
       FROM r CROSS JOIN LATERAL generate_series(${bucketOf("r.ts - r.ms")},
         LEAST(${count - 1}, (r.ts - ${start}) / ${bms})) AS g
     ),
     -- Requests in flight: +1 at each start, -1 at each end, ends first on ties.
     lv AS (
       SELECT t, SUM(d) OVER w AS level, ROW_NUMBER() OVER w AS seq
       FROM (SELECT ts - GREATEST(0, ms) AS t, 1 AS d FROM r
             UNION ALL SELECT ts, -1 FROM r) ev
       WINDOW w AS (ORDER BY t, d ROWS UNBOUNDED PRECEDING)
     ),
     gd AS (
       SELECT r.*, d.dim, d.k FROM r CROSS JOIN LATERAL ${GROUP_DIMS}
       WHERE d.k IS NOT NULL AND d.k <> ''
     ),
     tool_pairs AS (
       SELECT pair, CASE WHEN strpos(pair, ':') > 0
         THEN length(pair) - strpos(reverse(pair), ':') + 1 ELSE 0 END AS pos
       FROM r CROSS JOIN LATERAL regexp_split_to_table(r.tool_names, ',') AS pair
       WHERE r.tool_names <> ''
     )
     SELECT
       (SELECT row_to_json(s) FROM (
         SELECT ${AGG},
           SUM(total_tokens) AS "totalTokens",
           COUNT(*) FILTER (WHERE status < 400 AND status <> 0) AS ok,
           percentile_disc(0.99) WITHIN GROUP (ORDER BY ms) AS "p99Ms",
           percentile_disc(0.99) WITHIN GROUP (ORDER BY ttft_ms) AS "p99TtftMs",
           SUM(request_bytes) AS "requestBytes",
           SUM(response_bytes) AS "responseBytes",
           SUM(audio_seconds) AS "audioSeconds",
           COUNT(*) FILTER (WHERE stream = 1) AS streamed,
           COUNT(DISTINCT NULLIF(model, '')) AS "uniqueModels",
           COUNT(DISTINCT NULLIF(key_id, '')) AS "uniqueKeys",
           MAX(ms) AS "maxMs",
           COUNT(*) FILTER (WHERE tool_calls > 0) AS "toolRequests",
           AVG(messages) AS "avgMessages",
           MAX(messages) AS "maxMessages",
           SUM(reasoning_tokens) AS "reasoningTokens",
           COUNT(*) FILTER (WHERE thinking = 'on') AS "thinkingOn",
           COUNT(thinking) AS "thinkingSet"
         FROM r) s) AS summary,
       (SELECT json_agg(s) FROM (
         SELECT b, ${AGG},
           COUNT(*) FILTER (WHERE status < 400 AND status <> 0) AS s2xx,
           COUNT(*) FILTER (WHERE status >= 400 AND status < 500) AS s4xx,
           COUNT(*) FILTER (WHERE status >= 500 OR status = 0) AS s5xx,
           SUM(request_bytes) AS "requestBytes",
           SUM(response_bytes) AS "responseBytes",
           SUM(audio_seconds) AS "audioSeconds",
           COUNT(*) FILTER (WHERE stream = 1) AS streamed
         FROM r GROUP BY b) s) AS series,
       (SELECT json_agg(s) FROM (
         SELECT b, SUM(part) AS busy FROM split WHERE part > 0 GROUP BY b) s) AS busy,
       (SELECT json_agg(s) FROM (
         SELECT ${bucketOf("t")} AS b, MAX(level) AS peak,
           (ARRAY_AGG(level ORDER BY seq DESC))[1] AS last
         FROM lv GROUP BY 1) s) AS peaks,
       (SELECT json_agg(s) FROM (
         SELECT dim, k, ${AGG} FROM gd GROUP BY dim, k) s) AS groups,
       (SELECT json_agg(s) FROM (
         SELECT d.dim, d.k, r.b, COUNT(*) AS requests,
           SUM(r.input_tokens + r.output_tokens) AS tokens, SUM(r.cost) AS cost
         FROM r CROSS JOIN LATERAL ${STACK_DIMS} GROUP BY 1, 2, 3) s) AS stacks,
       (SELECT json_agg(s) FROM (
         SELECT d.dim, d.k, split.b, SUM(part) AS busy
         FROM split CROSS JOIN LATERAL ${STACK_DIMS}
         WHERE part > 0 GROUP BY 1, 2, 3) s) AS stack_busy,
       (SELECT json_agg(s) FROM (
         ${histogram("latency", "ms", "TRUE")}
         UNION ALL ${histogram("ttft", "ttft_ms", "ttft_ms IS NOT NULL")}
         UNION ALL ${histogram("tokensPerSec", "tps", "tps IS NOT NULL")}
         UNION ALL ${histogram("inputTokens", "input_tokens", "total_tokens > 0 AND input_tokens > 0")}
         UNION ALL ${histogram("outputTokens", "output_tokens", "total_tokens > 0 AND output_tokens > 0")}
       ) s) AS histograms,
       (SELECT json_agg(s) FROM (
         SELECT ((ts - (${tzMs})) / 86400000 + 4) % 7 AS day,
           ((ts - (${tzMs})) % 86400000) / 3600000 AS hour, COUNT(*) AS n
         FROM r GROUP BY 1, 2) s) AS heatmap,
       (SELECT json_agg(s ORDER BY s.i) FROM (
         SELECT * FROM (
           SELECT input_tokens AS "inputTokens", output_tokens AS "outputTokens",
             ms, ttft_ms AS "ttftMs", tokens_per_sec AS "tokensPerSec", model, status,
             ROW_NUMBER() OVER (ORDER BY ts DESC, id DESC) - 1 AS i,
             COUNT(*) OVER () AS n
           FROM r WHERE total_tokens > 0) t
         WHERE i % GREATEST(1, CEIL(n / 600.0))::bigint = 0) s) AS scatter,
       (SELECT json_agg(s ORDER BY s.ts DESC, s.id DESC) FROM (
         SELECT * FROM r ORDER BY ts DESC, id DESC LIMIT ${limit}) s) AS recent,
       (SELECT json_agg(s) FROM (
         SELECT CASE WHEN pos > 1 THEN left(pair, pos - 1) ELSE pair END AS name,
           SUM(CASE WHEN pos > 1 AND substr(pair, pos + 1) ~ '^\\s*[0-9]+\\s*$'
             THEN COALESCE(NULLIF(trim(substr(pair, pos + 1))::numeric, 0), 1)
             ELSE 1 END) AS calls,
           COUNT(*) AS requests
         FROM tool_pairs GROUP BY 1) s) AS tools,
       (SELECT json_agg(s) FROM (
         SELECT status, COUNT(*) AS count FROM r GROUP BY status) s) AS statuses,
       (SELECT json_object_agg(model, json_build_object(
         'input', input, 'cached', cached, 'output', output)) FROM prices) AS prices`,
    ...bindings,
  );
  const data = result ?? {};
  const total = (data.summary ?? {}) as Row;

  const busy = new Map(
    rows(data.busy).map((row) => [num(row.b), num(row.busy)]),
  );
  const peakRows = new Map(rows(data.peaks).map((row) => [num(row.b), row]));
  const peaks: number[] = [];
  let level = 0;
  for (let index = 0; index < count; index++) {
    const row = peakRows.get(index);
    peaks.push(row ? Math.max(level, num(row.peak)) : level);
    if (row) level = num(row.last);
  }

  const requests = num(total.requests);
  const inputTokens = num(total.inputTokens);
  const thinkingSet = num(total.thinkingSet);
  const summary: StatsSummary = {
    requests,
    errors: num(total.errors),
    errorRate: requests > 0 ? round(num(total.errors) / requests, 4) : 0,
    successRate: requests > 0 ? round(num(total.ok) / requests, 4) : 0,
    inputTokens,
    outputTokens: num(total.outputTokens),
    totalTokens: num(total.totalTokens),
    cachedTokens: num(total.cachedTokens),
    cacheRate:
      inputTokens > 0
        ? round(Math.min(1, num(total.cachedTokens) / inputTokens), 4)
        : 0,
    avgInputTokens: requests > 0 ? round(inputTokens / requests, 1) : 0,
    avgOutputTokens:
      requests > 0 ? round(num(total.outputTokens) / requests, 1) : 0,
    avgMs: round(num(total.avgMs), 2),
    p50Ms: round(num(total.p50Ms), 2),
    p95Ms: round(num(total.p95Ms), 2),
    p99Ms: round(num(total.p99Ms), 2),
    avgTtftMs: round(num(total.avgTtftMs), 2),
    p50TtftMs: round(num(total.p50TtftMs), 2),
    p95TtftMs: round(num(total.p95TtftMs), 2),
    p99TtftMs: round(num(total.p99TtftMs), 2),
    avgTokensPerSec: round(num(total.avgTokensPerSec), 2),
    p50TokensPerSec: round(num(total.p50TokensPerSec), 2),
    requestBytes: num(total.requestBytes),
    responseBytes: num(total.responseBytes),
    audioSeconds: round(num(total.audioSeconds), 2),
    streamRate: requests > 0 ? round(num(total.streamed) / requests, 4) : 0,
    busyMs: Math.round(num(total.busyMs)),
    peakConcurrency: Math.max(0, ...peaks),
    uniqueModels: num(total.uniqueModels),
    uniqueKeys: num(total.uniqueKeys),
    maxMs: num(total.maxMs),
    toolCalls: num(total.toolCalls),
    toolRequests: num(total.toolRequests),
    avgMessages: round(num(total.avgMessages), 1),
    maxMessages: num(total.maxMessages),
    reasoningTokens: num(total.reasoningTokens),
    thinkingRate:
      thinkingSet > 0 ? round(num(total.thinkingOn) / thinkingSet, 4) : 0,
    costUsd: round(num(total.costUsd), 6),
  };

  const seriesRows = new Map(rows(data.series).map((row) => [num(row.b), row]));
  const series: StatsPoint[] = Array.from({ length: count }, (_, index) => {
    const row = seriesRows.get(index) ?? {};
    return {
      t: start + index * bms,
      requests: num(row.requests),
      errors: num(row.errors),
      s2xx: num(row.s2xx),
      s4xx: num(row.s4xx),
      s5xx: num(row.s5xx),
      inputTokens: num(row.inputTokens),
      outputTokens: num(row.outputTokens),
      cachedTokens: num(row.cachedTokens),
      avgMs: round(num(row.avgMs), 2),
      p50Ms: round(num(row.p50Ms), 2),
      p95Ms: round(num(row.p95Ms), 2),
      avgTtftMs: opt(row.avgTtftMs, 2),
      p50TtftMs: opt(row.p50TtftMs, 2),
      p95TtftMs: opt(row.p95TtftMs, 2),
      p50TokensPerSec: opt(row.p50TokensPerSec, 2),
      requestBytes: num(row.requestBytes),
      responseBytes: num(row.responseBytes),
      audioSeconds: round(num(row.audioSeconds), 2),
      streamed: num(row.streamed),
      busyMs: Math.round(busy.get(index) ?? 0),
      peakConcurrency: peaks[index] ?? 0,
      toolCalls: num(row.toolCalls),
      costUsd: round(num(row.costUsd), 6),
    };
  });

  const groups = new Map<string, StatsGroup[]>();
  for (const row of rows(data.groups)) {
    const dim = String(row.dim);
    groups.set(dim, [...(groups.get(dim) ?? []), toGroup(row)]);
  }
  const group = (dim: string) => (groups.get(dim) ?? []).sort(byRequests);

  const stack = (dim: string): StatsStack => {
    const cells = rows(data.stacks).filter((row) => row.dim === dim);
    const totals = new Map<string, number>();
    for (const cell of cells) {
      const key = String(cell.k);
      totals.set(key, (totals.get(key) ?? 0) + num(cell.requests));
    }
    const ranked = [...totals.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([key]) => key);
    const top = ranked.slice(0, STACK_TOP);
    const keys = ranked.length > STACK_TOP ? [...top, "other"] : top;
    const indexOf = new Map(top.map((key, index) => [key, index]));
    const zeros = () => keys.map(() => new Array<number>(count).fill(0));
    const result: StatsStack = {
      keys,
      requests: zeros(),
      tokens: zeros(),
      busyMs: zeros(),
      cost: zeros(),
    };
    const add = (field: number[][], row: Row, value: number) => {
      const series = field[indexOf.get(String(row.k)) ?? keys.length - 1];
      const bucket = num(row.b);
      if (series && bucket >= 0 && bucket < count) {
        series[bucket] = (series[bucket] ?? 0) + value;
      }
    };
    for (const cell of cells) {
      add(result.requests, cell, num(cell.requests));
      add(result.tokens, cell, num(cell.tokens));
      add(result.cost, cell, num(cell.cost));
    }
    for (const cell of rows(data.stack_busy)) {
      if (cell.dim === dim) add(result.busyMs, cell, num(cell.busy));
    }
    return result;
  };

  const histograms = Object.fromEntries(
    Object.entries(EDGES).map(([name, edges]) => {
      const bins: HistogramBin[] = edges.map((lo, index) => ({
        lo,
        hi: edges[index + 1] ?? null,
        count: 0,
      }));
      for (const row of rows(data.histograms)) {
        const bin = row.h === name ? bins[num(row.i) - 1] : undefined;
        if (bin) bin.count += num(row.n);
      }
      return [name, bins];
    }),
  ) as StatsResponse["histograms"];

  const heatmap = Array.from({ length: 7 }, () =>
    new Array<number>(24).fill(0),
  );
  for (const row of rows(data.heatmap)) {
    const day = heatmap[num(row.day)];
    if (day) day[num(row.hour)] = num(row.n);
  }

  return {
    range: config.range,
    since: config.since,
    until: config.until,
    bucketMs: bms,
    generatedAt: now,
    summary,
    series,
    models: group("models"),
    keys: group("keys"),
    upstreams: group("upstreams"),
    endpoints: group("endpoints"),
    clients: group("clients").slice(0, 20),
    paths: group("paths").slice(0, 20),
    stopReasons: group("stopReasons"),
    errorTypes: group("errorTypes"),
    authKinds: group("authKinds"),
    statuses: rows(data.statuses)
      .map((row) => ({ status: num(row.status), count: num(row.count) }))
      .sort((a, b) => b.count - a.count || a.status - b.status),
    stacks: {
      model: stack("model"),
      upstream: stack("upstream"),
      key: stack("key"),
      endpoint: stack("endpoint"),
    },
    histograms,
    heatmap,
    scatter: rows(data.scatter).map((row) => ({
      inputTokens: num(row.inputTokens),
      outputTokens: num(row.outputTokens),
      ms: num(row.ms),
      ttftMs: optNum(row.ttftMs),
      tokensPerSec: optNum(row.tokensPerSec),
      model: row.model == null ? null : String(row.model),
      status: num(row.status),
    })),
    recent: rows(data.recent).map(rowToRecent),
    tools: rows(data.tools)
      .map((row) => ({
        name: String(row.name),
        calls: num(row.calls),
        requests: num(row.requests),
      }))
      .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)),
    efforts: group("efforts"),
    thinking: group("thinking"),
    prices: (data.prices ?? {}) as Record<string, Price>,
  };
}

/** Filtered request log with a volume series over every matching row. */
export async function collectLogs(
  exec: SqlExec,
  options: LogsOptions = {},
  now = Date.now(),
): Promise<LogsResponse> {
  const config = rangeConfig(options.range, now);
  const limit = Math.min(1000, Math.max(1, Math.floor(options.limit ?? 200)));
  const where = ["q.ts >= ?", "q.ts <= ?"];
  const bindings: SqlValue[] = [config.since, config.until];
  const status = options.status?.trim();
  if (status && /^[1-5]xx$/.test(status)) {
    const base = Number(status[0]) * 100;
    where.push("q.status >= ? AND q.status < ?");
    bindings.push(base, base + 100);
  } else if (status === "error") {
    where.push("(q.status >= 400 OR q.status = 0)");
  } else if (status && /^\d{1,3}$/.test(status)) {
    where.push("q.status = ?");
    bindings.push(Number(status));
  }
  for (const [column, value] of [
    ["model", options.model],
    ["upstream", options.upstream],
    ["key_name", options.key],
    ["endpoint_kind", options.endpoint],
  ] as const) {
    if (value) {
      where.push(`q.${column} = ?`);
      bindings.push(value);
    }
  }
  if (options.stream === "true" || options.stream === "false") {
    where.push("q.stream = ?");
    bindings.push(options.stream === "true" ? 1 : 0);
  }
  if (options.minMs && Number.isFinite(options.minMs) && options.minMs > 0) {
    where.push("q.ms >= ?");
    bindings.push(Math.floor(options.minMs));
  }
  const q = options.q?.trim().slice(0, 200);
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const columns = [
      "request_id",
      "model",
      "path",
      "upstream",
      "key_name",
      "client",
      "error_type",
    ];
    where.push(`(${columns.map((c) => `q.${c} ILIKE ?`).join(" OR ")})`);
    bindings.push(...columns.map(() => like));
  }
  const bms = config.bucketMs;
  const start = Math.floor(config.since / bms) * bms;
  const count = Math.floor((config.until - start) / bms) + 1;
  const facetSince = now - 30 * 86_400_000;
  const facet = (column: string) =>
    `(SELECT json_agg(v ORDER BY n DESC) FROM (
       SELECT ${column} AS v, COUNT(*) AS n FROM requests
       WHERE ts >= ${facetSince} AND ${column} IS NOT NULL
       GROUP BY 1 ORDER BY 2 DESC LIMIT 100) s)`;
  const [result] = await exec(
    `WITH f AS (${pricedRequests(where.join(" AND "))})
     SELECT
       (SELECT json_agg(s) FROM (
         SELECT (ts - ${start}) / ${bms} AS b, COUNT(*) AS n,
           COUNT(*) FILTER (WHERE status >= 400 OR status = 0) AS e,
           SUM(input_tokens) AS i, SUM(output_tokens) AS o
         FROM f GROUP BY 1) s) AS series,
       (SELECT json_agg(s ORDER BY s.ts DESC, s.id DESC) FROM (
         SELECT * FROM f ORDER BY ts DESC, id DESC LIMIT ${limit}) s) AS rows,
       ${facet("model")} AS models,
       ${facet("upstream")} AS upstreams,
       ${facet("key_name")} AS keys,
       ${facet("endpoint_kind")} AS endpoints`,
    ...bindings,
  );
  const data = result ?? {};
  const series = Array.from({ length: count }, (_, index) => ({
    t: start + index * bms,
    requests: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
  }));
  let total = 0;
  for (const row of rows(data.series)) {
    total += num(row.n);
    const point = series[num(row.b)];
    if (!point) continue;
    point.requests = num(row.n);
    point.errors = num(row.e);
    point.inputTokens = num(row.i);
    point.outputTokens = num(row.o);
  }
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.map(String) : [];
  return {
    range: config.range,
    since: config.since,
    until: config.until,
    bucketMs: bms,
    total,
    series,
    facets: {
      models: strings(data.models),
      upstreams: strings(data.upstreams),
      keys: strings(data.keys),
      endpoints: strings(data.endpoints),
    },
    rows: rows(data.rows).map(rowToRecent),
  };
}
