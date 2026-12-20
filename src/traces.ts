import {
  rangeConfig,
  rowToRecent,
  type SqlExec,
  type StatsRecent,
} from "./stats";
import type { Span } from "./trace";

/** Most spans one trace keeps; a runaway client cannot fill the store. */
const MAX_SPANS_PER_INGEST = 2000;

export function insertSpans(exec: SqlExec, spans: Span[]): void {
  for (const span of spans.slice(0, MAX_SPANS_PER_INGEST)) {
    exec(
      // A span ID is written once, so a client cannot rewrite the gateway's.
      `INSERT OR IGNORE INTO spans (trace_id, span_id, parent_span_id, request_id,
        service, name, start, end, status, status_message, attributes, events)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      span.traceId,
      span.spanId,
      span.parentSpanId,
      span.requestId ?? null,
      span.service,
      span.name,
      Math.round(span.start),
      Math.round(Math.max(span.end, span.start)),
      span.status,
      span.statusMessage ?? null,
      JSON.stringify(span.attributes ?? {}).slice(0, 64_000),
      span.events?.length ? JSON.stringify(span.events).slice(0, 64_000) : null,
    );
  }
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

export function collectTraces(
  exec: SqlExec,
  options: TracesOptions = {},
  now = Date.now(),
) {
  const config = rangeConfig(options.range, now);
  const limit = Math.min(500, Math.max(1, Math.floor(options.limit ?? 100)));
  const where = ["start >= ?", "start <= ?"];
  const bindings: Array<string | number> = [config.since, config.until];
  if (options.service) {
    where.push("trace_id IN (SELECT trace_id FROM spans WHERE service = ?)");
    bindings.push(options.service);
  }
  const q = options.q?.trim().slice(0, 200);
  if (q) {
    where.push(
      "trace_id IN (SELECT trace_id FROM spans WHERE name LIKE ? OR attributes LIKE ? OR request_id = ? OR trace_id = ?)",
    );
    bindings.push(`%${q}%`, `%${q}%`, q, q);
  }
  const having: string[] = [];
  if (options.errors) having.push("SUM(status = 'error') > 0");
  if (options.minMs && options.minMs > 0) {
    having.push("MAX(end) - MIN(start) >= ?");
    bindings.push(options.minMs);
  }
  const rows = exec(
    `SELECT trace_id, MIN(start) AS start, MAX(end) - MIN(start) AS duration,
            COUNT(*) AS spans, SUM(status = 'error') AS errors,
            GROUP_CONCAT(DISTINCT service) AS services,
            COUNT(DISTINCT request_id) AS requests
       FROM spans WHERE ${where.join(" AND ")}
      GROUP BY trace_id ${having.length ? `HAVING ${having.join(" AND ")}` : ""}
      ORDER BY start DESC LIMIT ?`,
    ...bindings,
    limit,
  );
  const traces: TraceSummary[] = rows.map((row) => {
    const traceId = String(row.trace_id);
    const [root] = exec(
      "SELECT name FROM spans WHERE trace_id = ? ORDER BY (parent_span_id IS NULL OR parent_span_id NOT IN (SELECT span_id FROM spans WHERE trace_id = ?)) DESC, start LIMIT 1",
      traceId,
      traceId,
    );
    const models = exec(
      "SELECT DISTINCT model FROM requests WHERE trace_id = ? AND model IS NOT NULL",
      traceId,
    ).map((m) => String(m.model));
    return {
      traceId,
      start: Number(row.start),
      durationMs: Number(row.duration),
      spans: Number(row.spans),
      errors: Number(row.errors),
      services: String(row.services ?? "")
        .split(",")
        .filter(Boolean),
      root: String(root?.name ?? ""),
      requests: Number(row.requests),
      models,
    };
  });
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

export function collectTrace(exec: SqlExec, id: string): TraceDetail | null {
  // Accept a request ID as well as a trace ID.
  let traceId = id;
  const [linked] = exec(
    "SELECT trace_id FROM requests WHERE request_id = ? AND trace_id IS NOT NULL",
    id,
  );
  if (linked?.trace_id) traceId = String(linked.trace_id);
  const spans: Span[] = exec(
    "SELECT * FROM spans WHERE trace_id = ? ORDER BY start, end DESC LIMIT 5000",
    traceId,
  ).map((row) => ({
    traceId,
    spanId: String(row.span_id),
    parentSpanId: (row.parent_span_id as string | null) ?? null,
    requestId: (row.request_id as string | null) ?? null,
    service: String(row.service),
    name: String(row.name),
    start: Number(row.start),
    end: Number(row.end),
    status: String(row.status) as Span["status"],
    statusMessage: (row.status_message as string | null) ?? null,
    attributes: (parse(row.attributes) as Span["attributes"]) ?? {},
    events: (parse(row.events) as Span["events"]) ?? [],
  }));
  if (spans.length === 0) return null;
  const requests = exec(
    "SELECT * FROM requests WHERE trace_id = ? ORDER BY ts",
    traceId,
  ).map(rowToRecent);
  const start = Math.min(...spans.map((s) => s.start));
  const end = Math.max(...spans.map((s) => s.end));
  return { traceId, start, durationMs: end - start, spans, requests };
}
