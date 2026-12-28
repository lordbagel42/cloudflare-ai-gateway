import type { OwnedScope } from "./scope";

/**
 * OpenTelemetry-shaped spans for one gateway request. A trace joins an
 * incoming W3C traceparent when the client sends one, so a client's own
 * spans (sent to POST /v1/traces) and the gateway's land in the same trace.
 */

/** A span attribute. Nested OTLP values (arrays, maps) are kept as JSON text. */
export type AttrValue = string | number | boolean | null;

export interface SpanEvent {
  name: string;
  /** Epoch milliseconds. */
  time: number;
  attributes?: Record<string, AttrValue>;
}

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  /** "gateway" for spans the gateway records; the OTLP service.name otherwise. */
  service: string;
  /** Epoch milliseconds. */
  start: number;
  end: number;
  status: "ok" | "error" | "unset";
  statusMessage?: string | null;
  attributes: Record<string, AttrValue>;
  events: SpanEvent[];
  /** The gateway request this span belongs to, when known. */
  requestId?: string | null;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

function hex(bytes: number): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return Array.from(buffer, (b) => b.toString(16).padStart(2, "0")).join("");
}

export class Trace {
  readonly traceId: string;
  readonly rootId = hex(8);
  /** The client's span that sent this request, from traceparent. */
  readonly remoteParent: string | null;
  readonly start = Date.now();
  private readonly perfStart = performance.now();
  /** performance.now() when the trace began. */
  get perfStartedAt(): number {
    return this.perfStart;
  }
  /** Who sent the request, once known; used when a refusal is recorded. */
  auth: {
    tokenId: string;
    tokenName: string;
    userId: string;
    parentId?: string | null;
    scopes: OwnedScope[];
  } | null = null;
  /** The endpoint kind being served, for refusals. */
  endpoint: string | null = null;
  private spans: Span[] = [];
  private rootEvents: SpanEvent[] = [];
  requestId: string | null = null;
  recorded = false;
  /** This request's thread must leave no logs or spans. */
  hidden = false;

  constructor(traceparent: string | null) {
    const match = traceparent ? TRACEPARENT.exec(traceparent.trim()) : null;
    const valid = match && !/^0+$/.test(match[1] ?? "");
    this.traceId = valid && match?.[1] ? match[1] : hex(16);
    this.remoteParent = valid && match?.[2] ? match[2] : null;
  }

  /** Wall-clock now. Workers only advance clocks across I/O, which is what spans measure. */
  now(): number {
    return this.start + (performance.now() - this.perfStart);
  }

  /** Wall-clock time of a performance.now() reading. */
  at(perf: number): number {
    return this.start + (perf - this.perfStart);
  }

  /** Header value that makes the upstream (or a reply) a child of this request. */
  traceparent(spanId = this.rootId): string {
    return `00-${this.traceId}-${spanId}-01`;
  }

  /** Times an async step as a child of the request span. */
  async span<T>(
    name: string,
    fn: (span: Span) => Promise<T>,
    attributes: Record<string, AttrValue> = {},
  ): Promise<T> {
    const span = this.open(name, attributes);
    try {
      const result = await fn(span);
      this.close(span);
      return result;
    } catch (error) {
      this.close(span, error);
      throw error;
    }
  }

  open(name: string, attributes: Record<string, AttrValue> = {}): Span {
    const span: Span = {
      traceId: this.traceId,
      spanId: hex(8),
      parentSpanId: this.rootId,
      name,
      service: "gateway",
      start: this.now(),
      end: 0,
      status: "unset",
      attributes,
      events: [],
    };
    this.spans.push(span);
    return span;
  }

  close(span: Span, error?: unknown, end = this.now()): void {
    span.end = end;
    if (error !== undefined) {
      span.status = "error";
      span.statusMessage =
        error instanceof Error ? error.message : String(error);
    } else if (span.status === "unset") {
      span.status = "ok";
    }
  }

  /** An event on the request span, such as a denial or the first token. */
  event(name: string, attributes?: Record<string, AttrValue>, time?: number) {
    this.rootEvents.push({ name, time: time ?? this.now(), attributes });
  }

  /** Every span, with the root closed at `end` (epoch ms). */
  finish(
    end: number,
    root: {
      name: string;
      status: number;
      attributes: Record<string, AttrValue>;
    },
  ): Span[] {
    for (const span of this.spans) {
      if (!span.end) this.close(span, undefined, end);
      span.requestId = this.requestId;
    }
    const failed = root.status === 0 || root.status >= 500;
    return [
      {
        traceId: this.traceId,
        spanId: this.rootId,
        parentSpanId: this.remoteParent,
        name: root.name,
        service: "gateway",
        start: this.start,
        end,
        status: failed ? "error" : "ok",
        statusMessage: null,
        attributes: { "http.status_code": root.status, ...root.attributes },
        events: this.rootEvents,
        requestId: this.requestId,
      },
      ...this.spans,
    ];
  }
}

const traces = new WeakMap<Request, Trace>();

export function startTrace(request: Request): Trace {
  const trace = new Trace(request.headers.get("traceparent"));
  traces.set(request, trace);
  return trace;
}

export function traceOf(request: Request): Trace | undefined {
  return traces.get(request);
}

/** Converts OTLP/HTTP JSON (ExportTraceServiceRequest) into spans. */
export function spansFromOtlp(body: unknown, limit = 2000): Span[] {
  const spans: Span[] = [];
  const root = (body ?? {}) as { resourceSpans?: unknown };
  const resources = Array.isArray(root.resourceSpans) ? root.resourceSpans : [];
  for (const resource of resources) {
    const attrs = otlpAttributes(
      (resource as { resource?: { attributes?: unknown } }).resource
        ?.attributes,
    );
    const named =
      typeof attrs["service.name"] === "string"
        ? String(attrs["service.name"]).slice(0, 80)
        : "client";
    // Only the gateway's own spans may call themselves the gateway.
    const service = named === "gateway" ? "gateway (client)" : named;
    const scopes = (resource as { scopeSpans?: unknown }).scopeSpans;
    for (const scope of Array.isArray(scopes) ? scopes : []) {
      const list = (scope as { spans?: unknown }).spans;
      for (const raw of Array.isArray(list) ? list : []) {
        if (spans.length >= limit) return spans;
        const span = raw as Record<string, unknown>;
        const traceId = otlpId(span.traceId, 32);
        const spanId = otlpId(span.spanId, 16);
        if (!traceId || !spanId) continue;
        const status = (span.status ?? {}) as Record<string, unknown>;
        // Client clocks are trusted to within a day, so retention still
        // removes every span.
        const now = Date.now();
        const start = Math.min(
          Math.max(nanosToMs(span.startTimeUnixNano), now - 86_400_000),
          now + 3_600_000,
        );
        const end = Math.min(
          Math.max(nanosToMs(span.endTimeUnixNano), start),
          start + 86_400_000,
        );
        spans.push({
          traceId,
          spanId,
          parentSpanId: otlpId(span.parentSpanId, 16),
          name: String(span.name ?? "span").slice(0, 200),
          service,
          start,
          end,
          status:
            status.code === 2 || status.code === "STATUS_CODE_ERROR"
              ? "error"
              : status.code === 1 || status.code === "STATUS_CODE_OK"
                ? "ok"
                : "unset",
          statusMessage:
            typeof status.message === "string" ? status.message : null,
          attributes: otlpAttributes(span.attributes),
          events: (Array.isArray(span.events) ? span.events : [])
            .slice(0, 200)
            .map((event: Record<string, unknown>) => ({
              name: String(event.name ?? "event").slice(0, 200),
              time: nanosToMs(event.timeUnixNano),
              attributes: otlpAttributes(event.attributes),
            })),
          requestId:
            typeof span.attributes === "object"
              ? ((otlpAttributes(span.attributes)["gateway.request_id"] as
                  | string
                  | undefined) ?? null)
              : null,
        });
      }
    }
  }
  return spans;
}

/** OTLP JSON ids are hex strings (or base64 from some exporters). */
function otlpId(value: unknown, length: number): string | null {
  if (typeof value !== "string" || !value) return null;
  const lower = value.toLowerCase();
  if (lower.length === length && /^[0-9a-f]+$/.test(lower)) {
    return /^0+$/.test(lower) ? null : lower;
  }
  try {
    const bytes = atob(value);
    if (bytes.length * 2 !== length) return null;
    return Array.from(bytes, (c) =>
      c.charCodeAt(0).toString(16).padStart(2, "0"),
    ).join("");
  } catch {
    return null;
  }
}

function nanosToMs(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n / 1e6) : 0;
}

function otlpValue(value: unknown): AttrValue {
  const v = (value ?? {}) as Record<string, unknown>;
  if ("stringValue" in v) return String(v.stringValue).slice(0, 4000);
  if ("intValue" in v) return Number(v.intValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("boolValue" in v) return Boolean(v.boolValue);
  if ("arrayValue" in v) {
    const values = (v.arrayValue as { values?: unknown[] })?.values ?? [];
    return JSON.stringify(values.slice(0, 100).map(otlpValue)).slice(0, 4000);
  }
  if ("kvlistValue" in v) {
    return JSON.stringify(
      otlpAttributes((v.kvlistValue as { values?: unknown })?.values),
    ).slice(0, 4000);
  }
  return null;
}

function otlpAttributes(list: unknown): Record<string, AttrValue> {
  const out: Record<string, AttrValue> = {};
  for (const entry of Array.isArray(list) ? list.slice(0, 200) : []) {
    const key = (entry as { key?: unknown })?.key;
    if (typeof key === "string" && key) {
      out[key.slice(0, 200)] = otlpValue((entry as { value?: unknown }).value);
    }
  }
  return out;
}
