import type { RequestRecord, StoredAudio } from "./analytics";
import { insertSpans } from "./traces";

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
  prices?: Record<string, Price>;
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
  prices?: Record<string, Price>;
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
  auth_kind TEXT NOT NULL DEFAULT 'api_key',
  parent_key_id TEXT,
  effort TEXT,
  thinking TEXT,
  messages INTEGER,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  tool_names TEXT,
  reasoning_tokens INTEGER
);
CREATE INDEX IF NOT EXISTS requests_ts ON requests (ts DESC);
CREATE INDEX IF NOT EXISTS requests_key ON requests (key_id, ts DESC);
CREATE INDEX IF NOT EXISTS requests_model ON requests (model, ts DESC);
CREATE TABLE IF NOT EXISTS prices (
  model TEXT PRIMARY KEY,
  input REAL NOT NULL,
  cached REAL NOT NULL,
  output REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS payloads (
  request_id TEXT NOT NULL,
  part TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (request_id, part, seq)
);
CREATE INDEX IF NOT EXISTS payloads_ts ON payloads (ts);
CREATE TABLE IF NOT EXISTS spans (
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  parent_span_id TEXT,
  request_id TEXT,
  service TEXT NOT NULL,
  name TEXT NOT NULL,
  start INTEGER NOT NULL,
  end INTEGER NOT NULL,
  status TEXT NOT NULL,
  status_message TEXT,
  attributes TEXT,
  events TEXT,
  PRIMARY KEY (trace_id, span_id)
);
CREATE INDEX IF NOT EXISTS spans_start ON spans (start DESC);
CREATE INDEX IF NOT EXISTS spans_request ON spans (request_id);`;

/** Columns added after the first release, applied to existing tables. */
const ADDED_COLUMNS: Array<[string, string]> = [
  ["parent_key_id", "TEXT"],
  ["effort", "TEXT"],
  ["thinking", "TEXT"],
  ["messages", "INTEGER"],
  ["tool_calls", "INTEGER NOT NULL DEFAULT 0"],
  ["tool_names", "TEXT"],
  ["reasoning_tokens", "INTEGER"],
  ["run_id", "TEXT"],
  ["run_key", "TEXT"],
  ["session", "TEXT"],
  ["parent_session", "TEXT"],
  ["run_name", "TEXT"],
  ["title", "TEXT"],
  ["turn", "INTEGER"],
  ["truncated", "INTEGER NOT NULL DEFAULT 0"],
  ["trace_id", "TEXT"],
  /** JSON list of audio stored in R2: [{ part, key, contentType, bytes }]. */
  ["audio", "TEXT"],
];

export function migrate(exec: SqlExec): void {
  const have = new Set(
    exec("PRAGMA table_info(requests)").map((row) => String(row.name)),
  );
  for (const [name, type] of ADDED_COLUMNS) {
    if (!have.has(name))
      exec(`ALTER TABLE requests ADD COLUMN ${name} ${type}`);
  }
  exec(
    "CREATE INDEX IF NOT EXISTS requests_parent ON requests (parent_key_id, ts DESC); CREATE INDEX IF NOT EXISTS requests_run ON requests (run_id, ts); CREATE INDEX IF NOT EXISTS requests_run_key ON requests (run_key, ts DESC); CREATE INDEX IF NOT EXISTS requests_trace ON requests (trace_id)",
  );
}

/** USD per million tokens; cached input is billed at its own rate. */
export interface Price {
  input: number;
  cached: number;
  output: number;
}

export function rowCost(
  row: {
    model: string | null;
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
  },
  prices: Record<string, Price>,
): number {
  const price = row.model ? prices[row.model] : undefined;
  if (!price) return 0;
  const cached = Math.min(row.cachedTokens, row.inputTokens);
  return (
    ((row.inputTokens - cached) * price.input +
      cached * price.cached +
      row.outputTokens * price.output) /
    1_000_000
  );
}

/** A run with no session ID ends after this long without a request. */
export const RUN_IDLE_MS = 30 * 60_000;
/** SQLite Durable Object values are capped at 2 MB; UTF-8 is at most 3 bytes a char. */
const PAYLOAD_CHUNK_CHARS = 600_000;

export type SqlValue = string | number | null;
export type SqlExec = (
  sql: string,
  ...bindings: SqlValue[]
) => Record<string, unknown>[];

/**
 * Picks the run a request belongs to. A client session ID always continues
 * its run. A conversation hash continues the run only while the conversation
 * keeps growing and has not been idle for RUN_IDLE_MS, so rerunning the same
 * prompt starts a new run. A step whose record arrives late (it started
 * before the latest one) still joins the run.
 */
function assignRun(exec: SqlExec, record: RequestRecord): string | null {
  const run = record.run;
  if (!run) return null;
  const [last] = exec(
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

function insertPayload(
  exec: SqlExec,
  record: RequestRecord,
  part: string,
  data: string | null | undefined,
): void {
  if (!data) return;
  let start = 0;
  for (let seq = 0; start < data.length; seq++) {
    let end = Math.min(data.length, start + PAYLOAD_CHUNK_CHARS);
    // Keep surrogate pairs (emoji) whole across chunks.
    const code = data.charCodeAt(end - 1);
    if (end < data.length && code >= 0xd800 && code <= 0xdbff) end -= 1;
    exec(
      "INSERT OR REPLACE INTO payloads (request_id, part, seq, ts, data) VALUES (?, ?, ?, ?, ?)",
      record.requestId,
      part,
      seq,
      record.ts,
      data.slice(start, end),
    );
    start = end;
  }
}

/** Reads one captured part back, joining its chunks. */
export function readPayload(
  exec: SqlExec,
  requestId: string,
  part: string,
): string | null {
  const rows = exec(
    "SELECT data FROM payloads WHERE request_id = ? AND part = ? ORDER BY seq",
    requestId,
    part,
  );
  return rows.length ? rows.map((row) => String(row.data)).join("") : null;
}

export function insertRecord(exec: SqlExec, record: RequestRecord): void {
  const runId = assignRun(exec, record);
  exec(
    `INSERT INTO requests (
      ts, request_id, key_id, key_name, user_id, upstream, method, path,
      endpoint_kind, model, client, stream, status, error_type, stop_reason,
      ms, ttft_ms, input_tokens, output_tokens, total_tokens, cached_tokens,
      tokens_per_sec, request_bytes, response_bytes, audio_seconds, auth_kind,
      parent_key_id, effort, thinking, messages, tool_calls, tool_names,
      reasoning_tokens, run_id, run_key, session, parent_session, run_name,
      title, turn, truncated, trace_id, audio
    ) VALUES (${new Array(43).fill("?").join(", ")})`,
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
  if (record.spans?.length) insertSpans(exec, record.spans);
  insertPayload(
    exec,
    record,
    "request_headers",
    record.capture?.requestHeaders,
  );
  insertPayload(exec, record, "request", record.capture?.requestBody);
  insertPayload(exec, record, "response", record.capture?.responseBody);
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
    costUsd: 0,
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

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

interface Acc {
  requests: number;
  errors: number;
  s2xx: number;
  s4xx: number;
  s5xx: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  requestBytes: number;
  responseBytes: number;
  audioSeconds: number;
  streamed: number;
  busyMs: number;
  lastTs: number;
  toolCalls: number;
  toolRequests: number;
  costUsd: number;
  reasoningTokens: number;
  messages: number[];
  ms: number[];
  ttft: number[];
  tps: number[];
}

function newAcc(): Acc {
  return {
    requests: 0,
    errors: 0,
    s2xx: 0,
    s4xx: 0,
    s5xx: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    requestBytes: 0,
    responseBytes: 0,
    audioSeconds: 0,
    streamed: 0,
    busyMs: 0,
    lastTs: 0,
    toolCalls: 0,
    toolRequests: 0,
    costUsd: 0,
    reasoningTokens: 0,
    messages: [],
    ms: [],
    ttft: [],
    tps: [],
  };
}

/** Adds a row; busyMs is passed separately because buckets split it. */
function addRow(acc: Acc, row: StatsRecent, busyMs = row.ms): void {
  acc.requests += 1;
  if (row.status >= 500 || row.status === 0) acc.s5xx += 1;
  else if (row.status >= 400) acc.s4xx += 1;
  else acc.s2xx += 1;
  if (row.status >= 400 || row.status === 0) acc.errors += 1;
  acc.inputTokens += row.inputTokens;
  acc.outputTokens += row.outputTokens;
  acc.cachedTokens += row.cachedTokens;
  acc.requestBytes += row.requestBytes;
  acc.responseBytes += row.responseBytes;
  acc.audioSeconds += row.audioSeconds ?? 0;
  if (row.stream) acc.streamed += 1;
  acc.busyMs += busyMs;
  acc.lastTs = Math.max(acc.lastTs, row.ts);
  acc.toolCalls += row.toolCalls;
  if (row.toolCalls > 0) acc.toolRequests += 1;
  acc.costUsd += row.costUsd;
  acc.reasoningTokens += row.reasoningTokens ?? 0;
  if (row.messages !== null) acc.messages.push(row.messages);
  acc.ms.push(row.ms);
  if (row.ttftMs !== null) acc.ttft.push(row.ttftMs);
  if (row.tokensPerSec !== null && row.tokensPerSec > 0) {
    acc.tps.push(row.tokensPerSec);
  }
}

function finishGroup(key: string, acc: Acc): StatsGroup {
  return {
    key,
    requests: acc.requests,
    errors: acc.errors,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cachedTokens: acc.cachedTokens,
    avgMs: round(average(acc.ms), 2),
    p50Ms: round(percentile(acc.ms, 50), 2),
    p95Ms: round(percentile(acc.ms, 95), 2),
    avgTtftMs: acc.ttft.length > 0 ? round(average(acc.ttft), 2) : null,
    p50TtftMs: acc.ttft.length > 0 ? round(percentile(acc.ttft, 50), 2) : null,
    avgTokensPerSec: acc.tps.length > 0 ? round(average(acc.tps), 2) : null,
    busyMs: Math.round(acc.busyMs),
    lastTs: acc.lastTs,
    toolCalls: acc.toolCalls,
    costUsd: round(acc.costUsd, 6),
  };
}

function groupRows(
  rows: StatsRecent[],
  keyOf: (row: StatsRecent) => string | null,
): StatsGroup[] {
  const groups = new Map<string, Acc>();
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    let acc = groups.get(key);
    if (!acc) {
      acc = newAcc();
      groups.set(key, acc);
    }
    addRow(acc, row);
  }
  return [...groups.entries()]
    .map(([key, acc]) => finishGroup(key, acc))
    .sort((a, b) => b.requests - a.requests || a.key.localeCompare(b.key));
}

const STACK_TOP = 6;

type BusySplitter = (
  row: { ts: number; ms: number },
  add: (index: number, ms: number) => void,
) => void;

function buildStack(
  rows: StatsRecent[],
  keyOf: (row: StatsRecent) => string,
  bucketIndex: (ts: number) => number,
  bucketCount: number,
  splitBusy: BusySplitter,
): StatsStack {
  const totals = new Map<string, number>();
  for (const row of rows) {
    const key = keyOf(row);
    totals.set(key, (totals.get(key) ?? 0) + 1);
  }
  const ranked = [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key]) => key);
  const top = ranked.slice(0, STACK_TOP);
  const keys = ranked.length > STACK_TOP ? [...top, "other"] : top;
  const indexOf = new Map(top.map((key, index) => [key, index]));
  const zeros = () => keys.map(() => new Array<number>(bucketCount).fill(0));
  const stack: StatsStack = {
    keys,
    requests: zeros(),
    tokens: zeros(),
    busyMs: zeros(),
    cost: zeros(),
  };
  for (const row of rows) {
    const bucket = bucketIndex(row.ts);
    if (bucket < 0 || bucket >= bucketCount) continue;
    const series = indexOf.get(keyOf(row)) ?? keys.length - 1;
    const requests = stack.requests[series];
    const tokens = stack.tokens[series];
    const busy = stack.busyMs[series];
    const cost = stack.cost[series];
    if (!requests || !tokens || !busy || !cost) continue;
    cost[bucket] = (cost[bucket] ?? 0) + row.costUsd;
    requests[bucket] = (requests[bucket] ?? 0) + 1;
    tokens[bucket] = (tokens[bucket] ?? 0) + row.inputTokens + row.outputTokens;
    splitBusy(row, (index, ms) => {
      busy[index] = (busy[index] ?? 0) + ms;
    });
  }
  return stack;
}

const EDGES = {
  latency: [0, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000],
  ttft: [0, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000],
  tokensPerSec: [0, 10, 25, 50, 75, 100, 150, 200, 300],
  inputTokens: [1, 100, 500, 1_000, 5_000, 10_000, 25_000, 50_000, 100_000],
  outputTokens: [1, 10, 50, 100, 250, 500, 1_000, 2_500, 5_000],
};

export function histogram(values: number[], edges: number[]): HistogramBin[] {
  const bins: HistogramBin[] = edges.map((lo, index) => ({
    lo,
    hi: edges[index + 1] ?? null,
    count: 0,
  }));
  for (const value of values) {
    for (let index = bins.length - 1; index >= 0; index--) {
      const bin = bins[index];
      if (bin && value >= bin.lo) {
        bin.count += 1;
        break;
      }
    }
  }
  return bins;
}

/**
 * Highest number of requests in flight during each bucket. Rows are recorded
 * when they finish, so a request occupies [ts - ms, ts].
 */
export function peakConcurrency(
  rows: Array<{ ts: number; ms: number }>,
  bucketStart: number,
  bucketMs: number,
  bucketCount: number,
): number[] {
  const events: Array<[number, number]> = [];
  for (const row of rows) {
    events.push([row.ts - Math.max(0, row.ms), 1], [row.ts, -1]);
  }
  // Ends sort before starts at the same instant: back-to-back is not overlap.
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const peaks = new Array<number>(bucketCount).fill(0);
  let current = 0;
  let cursor = 0;
  for (let bucket = 0; bucket < bucketCount; bucket++) {
    const end = bucketStart + (bucket + 1) * bucketMs;
    let peak = current;
    while (cursor < events.length) {
      const event = events[cursor];
      if (!event || event[0] >= end) break;
      current += event[1];
      if (current > peak) peak = current;
      cursor += 1;
    }
    peaks[bucket] = peak;
  }
  return peaks;
}

function errorLabel(row: StatsRecent): string | null {
  if (row.status < 400 && row.status !== 0) return null;
  return row.errorType ?? (row.status === 0 ? "network" : `http_${row.status}`);
}

/** Aggregates request rows for the dashboard API. */
export function collectStats(
  exec: SqlExec,
  options: StatsOptions = {},
  now = Date.now(),
): StatsResponse {
  const config = rangeConfig(options.range, now);
  const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 50)));
  const tzOffset = Number.isFinite(options.tzOffset)
    ? Math.max(-840, Math.min(840, Math.round(options.tzOffset ?? 0)))
    : 0;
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
  const rows = exec(
    `SELECT * FROM requests WHERE ${where.join(" AND ")} ORDER BY ts DESC, id DESC`,
    ...bindings,
  ).map(rowToRecent);
  const prices = options.prices ?? {};
  for (const row of rows) row.costUsd = rowCost(row, prices);

  const bucketStart =
    Math.floor(config.since / config.bucketMs) * config.bucketMs;
  const bucketCount =
    Math.floor((config.until - bucketStart) / config.bucketMs) + 1;
  const bucketIndex = (ts: number) =>
    Math.floor((ts - bucketStart) / config.bucketMs);
  /** Hands each bucket the part of a request's [ts - ms, ts] span inside it. */
  const splitBusy: BusySplitter = (row, add) => {
    const start = row.ts - row.ms;
    const first = Math.max(0, bucketIndex(start));
    const last = Math.min(bucketCount - 1, bucketIndex(row.ts));
    for (let index = first; index <= last; index++) {
      const from = Math.max(start, bucketStart + index * config.bucketMs);
      const to = Math.min(row.ts, bucketStart + (index + 1) * config.bucketMs);
      if (to > from) add(index, to - from);
    }
  };

  const total = newAcc();
  const buckets = Array.from({ length: bucketCount }, newAcc);
  for (const row of rows) {
    addRow(total, row);
    const own = buckets[bucketIndex(row.ts)];
    if (own) addRow(own, row, 0);
    splitBusy(row, (index, ms) => {
      const bucket = buckets[index];
      if (bucket) bucket.busyMs += ms;
    });
  }
  const peaks = peakConcurrency(
    rows,
    bucketStart,
    config.bucketMs,
    bucketCount,
  );

  const requests = total.requests;
  const summary: StatsSummary = {
    requests,
    errors: total.errors,
    errorRate: requests > 0 ? round(total.errors / requests, 4) : 0,
    successRate: requests > 0 ? round(total.s2xx / requests, 4) : 0,
    inputTokens: total.inputTokens,
    outputTokens: total.outputTokens,
    totalTokens: rows.reduce((sum, row) => sum + row.totalTokens, 0),
    cachedTokens: total.cachedTokens,
    cacheRate:
      total.inputTokens > 0
        ? round(Math.min(1, total.cachedTokens / total.inputTokens), 4)
        : 0,
    avgInputTokens: requests > 0 ? round(total.inputTokens / requests, 1) : 0,
    avgOutputTokens: requests > 0 ? round(total.outputTokens / requests, 1) : 0,
    avgMs: round(average(total.ms), 2),
    p50Ms: round(percentile(total.ms, 50), 2),
    p95Ms: round(percentile(total.ms, 95), 2),
    p99Ms: round(percentile(total.ms, 99), 2),
    avgTtftMs: round(average(total.ttft), 2),
    p50TtftMs: round(percentile(total.ttft, 50), 2),
    p95TtftMs: round(percentile(total.ttft, 95), 2),
    p99TtftMs: round(percentile(total.ttft, 99), 2),
    avgTokensPerSec: round(average(total.tps), 2),
    p50TokensPerSec: round(percentile(total.tps, 50), 2),
    requestBytes: total.requestBytes,
    responseBytes: total.responseBytes,
    audioSeconds: round(total.audioSeconds, 2),
    streamRate: requests > 0 ? round(total.streamed / requests, 4) : 0,
    busyMs: Math.round(total.busyMs),
    peakConcurrency: Math.max(0, ...peaks),
    uniqueModels: new Set(rows.map((row) => row.model).filter(Boolean)).size,
    uniqueKeys: new Set(rows.map((row) => row.keyId).filter(Boolean)).size,
    maxMs: Math.max(0, ...total.ms),
    toolCalls: total.toolCalls,
    toolRequests: total.toolRequests,
    avgMessages: round(average(total.messages), 1),
    maxMessages: Math.max(0, ...total.messages),
    reasoningTokens: total.reasoningTokens,
    thinkingRate: (() => {
      const decided = rows.filter((row) => row.thinking !== null);
      return decided.length > 0
        ? round(
            decided.filter((row) => row.thinking === "on").length /
              decided.length,
            4,
          )
        : 0;
    })(),
    costUsd: round(total.costUsd, 6),
  };

  const series: StatsPoint[] = buckets.map((acc, index) => {
    const hasTtft = acc.ttft.length > 0;
    return {
      t: bucketStart + index * config.bucketMs,
      requests: acc.requests,
      errors: acc.errors,
      s2xx: acc.s2xx,
      s4xx: acc.s4xx,
      s5xx: acc.s5xx,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      cachedTokens: acc.cachedTokens,
      avgMs: round(average(acc.ms), 2),
      p50Ms: round(percentile(acc.ms, 50), 2),
      p95Ms: round(percentile(acc.ms, 95), 2),
      avgTtftMs: hasTtft ? round(average(acc.ttft), 2) : null,
      p50TtftMs: hasTtft ? round(percentile(acc.ttft, 50), 2) : null,
      p95TtftMs: hasTtft ? round(percentile(acc.ttft, 95), 2) : null,
      p50TokensPerSec:
        acc.tps.length > 0 ? round(percentile(acc.tps, 50), 2) : null,
      requestBytes: acc.requestBytes,
      responseBytes: acc.responseBytes,
      audioSeconds: round(acc.audioSeconds, 2),
      streamed: acc.streamed,
      busyMs: Math.round(acc.busyMs),
      peakConcurrency: peaks[index] ?? 0,
      toolCalls: acc.toolCalls,
      costUsd: round(acc.costUsd, 6),
    };
  });

  const statusCounts = new Map<number, number>();
  for (const row of rows) {
    statusCounts.set(row.status, (statusCounts.get(row.status) ?? 0) + 1);
  }
  const statuses = [...statusCounts.entries()]
    .map(([status, count]) => ({ status, count }))
    .sort((a, b) => b.count - a.count || a.status - b.status);

  const heatmap = Array.from({ length: 7 }, () =>
    new Array<number>(24).fill(0),
  );
  for (const row of rows) {
    const local = new Date(row.ts - tzOffset * 60_000);
    const day = heatmap[local.getUTCDay()];
    if (day) day[local.getUTCHours()] = (day[local.getUTCHours()] ?? 0) + 1;
  }

  const tokenRows = rows.filter((row) => row.totalTokens > 0);
  const stride = Math.max(1, Math.ceil(tokenRows.length / 600));
  const scatter: ScatterPoint[] = [];
  for (let index = 0; index < tokenRows.length; index += stride) {
    const row = tokenRows[index];
    if (!row) continue;
    scatter.push({
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      ms: row.ms,
      ttftMs: row.ttftMs,
      tokensPerSec: row.tokensPerSec,
      model: row.model,
      status: row.status,
    });
  }

  const modelKey = (row: StatsRecent) => row.model || "(none)";
  const keyKey = (row: StatsRecent) => row.keyName ?? "anonymous";
  return {
    range: config.range,
    since: config.since,
    until: config.until,
    bucketMs: config.bucketMs,
    generatedAt: now,
    summary,
    series,
    models: groupRows(rows, (row) => row.model || null),
    keys: groupRows(rows, keyKey),
    upstreams: groupRows(rows, (row) => row.upstream),
    endpoints: groupRows(rows, (row) => row.endpointKind),
    clients: groupRows(rows, (row) => row.client ?? "unknown").slice(0, 20),
    paths: groupRows(rows, (row) => `${row.method} ${row.path}`).slice(0, 20),
    stopReasons: groupRows(rows, (row) => row.stopReason),
    errorTypes: groupRows(rows, errorLabel),
    authKinds: groupRows(rows, (row) => row.authKind),
    statuses,
    stacks: {
      model: buildStack(rows, modelKey, bucketIndex, bucketCount, splitBusy),
      upstream: buildStack(
        rows,
        (row) => row.upstream,
        bucketIndex,
        bucketCount,
        splitBusy,
      ),
      key: buildStack(rows, keyKey, bucketIndex, bucketCount, splitBusy),
      endpoint: buildStack(
        rows,
        (row) => row.endpointKind,
        bucketIndex,
        bucketCount,
        splitBusy,
      ),
    },
    histograms: {
      latency: histogram(total.ms, EDGES.latency),
      ttft: histogram(total.ttft, EDGES.ttft),
      tokensPerSec: histogram(total.tps, EDGES.tokensPerSec),
      inputTokens: histogram(
        tokenRows.map((row) => row.inputTokens).filter((v) => v > 0),
        EDGES.inputTokens,
      ),
      outputTokens: histogram(
        tokenRows.map((row) => row.outputTokens).filter((v) => v > 0),
        EDGES.outputTokens,
      ),
    },
    heatmap,
    scatter,
    recent: rows.slice(0, limit),
    tools: toolStats(rows),
    efforts: groupRows(rows, (row) => row.effort),
    thinking: groupRows(rows, (row) => row.thinking),
    prices,
  };
}

/** Calls and requests per tool name, from the encoded tool_names column. */
export function toolStats(rows: StatsRecent[]): ToolStat[] {
  const tools = new Map<string, ToolStat>();
  for (const row of rows) {
    if (!row.toolNames) continue;
    for (const pair of row.toolNames.split(",")) {
      const split = pair.lastIndexOf(":");
      const name = split > 0 ? pair.slice(0, split) : pair;
      const calls = split > 0 ? Number(pair.slice(split + 1)) || 1 : 1;
      const stat = tools.get(name) ?? { name, calls: 0, requests: 0 };
      stat.calls += calls;
      stat.requests += 1;
      tools.set(name, stat);
    }
  }
  return [...tools.values()].sort(
    (a, b) => b.calls - a.calls || a.name.localeCompare(b.name),
  );
}

function distinct(exec: SqlExec, column: string, since: number): string[] {
  return exec(
    `SELECT ${column} AS v, COUNT(*) AS n FROM requests WHERE ts >= ? AND ${column} IS NOT NULL GROUP BY ${column} ORDER BY n DESC LIMIT 100`,
    since,
  ).map((row) => String(row.v));
}

/** Filtered request log with a volume series over every matching row. */
export function collectLogs(
  exec: SqlExec,
  options: LogsOptions = {},
  now = Date.now(),
): LogsResponse {
  const config = rangeConfig(options.range, now);
  const limit = Math.min(1000, Math.max(1, Math.floor(options.limit ?? 200)));
  const where = ["ts >= ?", "ts <= ?"];
  const bindings: SqlValue[] = [config.since, config.until];
  const status = options.status?.trim();
  if (status && /^[1-5]xx$/.test(status)) {
    const base = Number(status[0]) * 100;
    where.push("status >= ? AND status < ?");
    bindings.push(base, base + 100);
  } else if (status === "error") {
    where.push("(status >= 400 OR status = 0)");
  } else if (status && /^\d{1,3}$/.test(status)) {
    where.push("status = ?");
    bindings.push(Number(status));
  }
  for (const [column, value] of [
    ["model", options.model],
    ["upstream", options.upstream],
    ["key_name", options.key],
    ["endpoint_kind", options.endpoint],
  ] as const) {
    if (value) {
      where.push(`${column} = ?`);
      bindings.push(value);
    }
  }
  if (options.stream === "true" || options.stream === "false") {
    where.push("stream = ?");
    bindings.push(options.stream === "true" ? 1 : 0);
  }
  if (options.minMs && Number.isFinite(options.minMs) && options.minMs > 0) {
    where.push("ms >= ?");
    bindings.push(options.minMs);
  }
  const q = options.q?.trim().slice(0, 200);
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(
      "(request_id LIKE ? ESCAPE '\\' OR model LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\' OR upstream LIKE ? ESCAPE '\\' OR key_name LIKE ? ESCAPE '\\' OR client LIKE ? ESCAPE '\\' OR error_type LIKE ? ESCAPE '\\')",
    );
    bindings.push(like, like, like, like, like, like, like);
  }
  const clause = where.join(" AND ");
  const bucketStart =
    Math.floor(config.since / config.bucketMs) * config.bucketMs;
  const bucketCount =
    Math.floor((config.until - bucketStart) / config.bucketMs) + 1;
  const series = Array.from({ length: bucketCount }, (_, index) => ({
    t: bucketStart + index * config.bucketMs,
    requests: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
  }));
  let total = 0;
  for (const row of exec(
    `SELECT CAST((ts - ?) / ? AS INTEGER) AS b, COUNT(*) AS n,
       SUM(CASE WHEN status >= 400 OR status = 0 THEN 1 ELSE 0 END) AS e,
       SUM(input_tokens) AS i, SUM(output_tokens) AS o
     FROM requests WHERE ${clause} GROUP BY b`,
    bucketStart,
    config.bucketMs,
    ...bindings,
  )) {
    total += num(row.n);
    const point = series[num(row.b)];
    if (!point) continue;
    point.requests = num(row.n);
    point.errors = num(row.e);
    point.inputTokens = num(row.i);
    point.outputTokens = num(row.o);
  }
  const rows = exec(
    `SELECT * FROM requests WHERE ${clause} ORDER BY ts DESC, id DESC LIMIT ?`,
    ...bindings,
    limit,
  ).map(rowToRecent);
  for (const row of rows) row.costUsd = rowCost(row, options.prices ?? {});
  const facetSince = now - 30 * 86_400_000;
  return {
    range: config.range,
    since: config.since,
    until: config.until,
    bucketMs: config.bucketMs,
    total,
    series,
    facets: {
      models: distinct(exec, "model", facetSince),
      upstreams: distinct(exec, "upstream", facetSince),
      keys: distinct(exec, "key_name", facetSince),
      endpoints: distinct(exec, "endpoint_kind", facetSince),
    },
    rows,
  };
}
