import type { SqlExec, SqlValue } from "./pg";
import { rangeConfig, rowToRecent, type StatsRecent } from "./stats";
import type { Span } from "./trace";

/** Most spans one ingest keeps, so a runaway client cannot fill the store. */
const MAX_SPANS_PER_INGEST = 2000;

export async function insertSpans(exec: SqlExec, spans: Span[]): Promise<void> {
  const rows = spans.slice(0, MAX_SPANS_PER_INGEST).map((span) => ({
    trace_id: span.traceId,
    span_id: span.spanId,
    parent_span_id: span.parentSpanId,
    request_id: span.requestId ?? null,
    service: span.service,
    name: span.name,
    start: Math.round(span.start),
    end_ts: Math.round(Math.max(span.end, span.start)),
    status: span.status,
    status_message: span.statusMessage ?? null,
    attributes: JSON.stringify(span.attributes ?? {}).slice(0, 64_000),
    events: span.events?.length
      ? JSON.stringify(span.events).slice(0, 64_000)
      : null,
  }));
  // A span ID is written once, so a client cannot rewrite the gateway's.
  await exec(
    `INSERT INTO spans SELECT * FROM json_populate_recordset(NULL::spans, ?::text::json)
     ON CONFLICT DO NOTHING`,
    JSON.stringify(rows),
  );
}

export interface TraceSummary {
  traceId: string;
  start: number;
  durationMs: number;
  spans: number;
  errors: number;
  services: string[];
  /** The earliest top-level span's name. */
  root: string;
  requests: number;
  models: string[];
}

export interface TracesOptions {
  range?: string;
  q?: string;
  service?: string;
  errors?: boolean;
  minMs?: number;
  limit?: number;
}

export async function collectTraces(
  exec: SqlExec,
  options: TracesOptions = {},
  now = Date.now(),
) {
  const config = rangeConfig(options.range, now);
  const limit = Math.min(500, Math.max(1, Math.floor(options.limit ?? 100)));
  const where = ["start >= ?", "start <= ?"];
  const bindings: SqlValue[] = [config.since, config.until];
  if (options.service) {
    where.push("trace_id IN (SELECT trace_id FROM spans WHERE service = ?)");
    bindings.push(options.service);
  }
  const q = options.q?.trim().slice(0, 200);
  if (q) {
    where.push(
      "trace_id IN (SELECT trace_id FROM spans WHERE name ILIKE ? OR attributes ILIKE ? OR request_id = ? OR trace_id = ?)",
    );
    bindings.push(`%${q}%`, `%${q}%`, q, q);
  }
  const having: string[] = [];
  if (options.errors)
    having.push("COUNT(*) FILTER (WHERE status = 'error') > 0");
  if (options.minMs && options.minMs > 0) {
    having.push("MAX(end_ts) - MIN(start) >= ?");
    bindings.push(Math.floor(options.minMs));
  }
  // The root is the earliest span whose parent is not in the trace.
  const rows = await exec(
    `WITH t AS (
       SELECT trace_id, MIN(start) AS start, MAX(end_ts) - MIN(start) AS duration,
              COUNT(*) AS spans, COUNT(*) FILTER (WHERE status = 'error') AS errors,
              string_agg(DISTINCT service, ',') AS services,
              COUNT(DISTINCT request_id) AS requests
         FROM spans WHERE ${where.join(" AND ")}
        GROUP BY trace_id ${having.length ? `HAVING ${having.join(" AND ")}` : ""}
        ORDER BY start DESC LIMIT ?
     )
     SELECT t.*,
       (SELECT s.name FROM spans s WHERE s.trace_id = t.trace_id
         ORDER BY (s.parent_span_id IS NULL OR NOT EXISTS (
           SELECT 1 FROM spans p WHERE p.trace_id = s.trace_id AND p.span_id = s.parent_span_id)) DESC,
           s.start LIMIT 1) AS root,
       (SELECT string_agg(DISTINCT r.model, ',') FROM requests r
         WHERE r.trace_id = t.trace_id AND r.model IS NOT NULL) AS models
     FROM t ORDER BY t.start DESC`,
    ...bindings,
    limit,
  );
  const traces: TraceSummary[] = rows.map((row) => ({
    traceId: String(row.trace_id),
    start: Number(row.start),
    durationMs: Number(row.duration),
    spans: Number(row.spans),
    errors: Number(row.errors),
    services: String(row.services ?? "")
      .split(",")
      .filter(Boolean),
    root: String(row.root ?? ""),
    requests: Number(row.requests),
    models: String(row.models ?? "")
      .split(",")
      .filter(Boolean),
  }));
  return {
    range: config.range,
    since: config.since,
    until: config.until,
    traces,
  };
}

export interface TraceDetail {
  traceId: string;
  start: number;
  durationMs: number;
  spans: Span[];
  /** Gateway requests recorded in this trace, oldest first. */
  requests: StatsRecent[];
}

function parse(value: unknown): unknown {
  if (typeof value !== "string" || !value) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export async function collectTrace(
  exec: SqlExec,
  id: string,
): Promise<TraceDetail | null> {
  // Accept a request ID as well as a trace ID.
  let traceId = id;
  const [linked] = await exec(
    "SELECT trace_id FROM requests WHERE request_id = ? AND trace_id IS NOT NULL",
    id,
  );
  if (linked?.trace_id) traceId = String(linked.trace_id);
  const spans: Span[] = (
    await exec(
      "SELECT * FROM spans WHERE trace_id = ? ORDER BY start, end_ts DESC LIMIT 5000",
      traceId,
    )
  ).map((row) => ({
    traceId,
    spanId: String(row.span_id),
    parentSpanId: (row.parent_span_id as string | null) ?? null,
    requestId: (row.request_id as string | null) ?? null,
    service: String(row.service),
    name: String(row.name),
    start: Number(row.start),
    end: Number(row.end_ts),
    status: String(row.status) as Span["status"],
    statusMessage: (row.status_message as string | null) ?? null,
    attributes: (parse(row.attributes) as Span["attributes"]) ?? {},
    events: (parse(row.events) as Span["events"]) ?? [],
  }));
  if (spans.length === 0) return null;
  const requests = (
    await exec("SELECT * FROM requests WHERE trace_id = ? ORDER BY ts", traceId)
  ).map(rowToRecent);
  const start = Math.min(...spans.map((s) => s.start));
  const end = Math.max(...spans.map((s) => s.end));
  return { traceId, start, durationMs: end - start, spans, requests };
}
