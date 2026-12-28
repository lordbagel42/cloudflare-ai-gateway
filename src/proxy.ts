import {
  buildRecord,
  extractResponseJson,
  type MeterResult,
  type RunInfo,
  recordRequest,
  type StoredAudio,
  StreamMeter,
} from "./analytics";
import {
  type AudioBlob,
  audioFromForm,
  audioFromJson,
  storeAudio,
} from "./audio";
import { clientLabel, randomId } from "./crypto";
import type { Env, UpstreamConfig } from "./env";
import {
  hasHiddenMarker,
  isHiddenRun,
  markHiddenRun,
  stripHiddenEffort,
  stripHiddenMarker,
} from "./hidden";
import { HttpError, jsonResponse } from "./http";
import { identifyRun } from "./runs";
import {
  assertScopes,
  clampOutput,
  modelVisible,
  type OwnedScope,
  periodStart,
  type ScopeEndpoint,
} from "./scope";
import { type AdmitCheck, admit } from "./store";
import { type Span, type Trace, traceOf } from "./trace";
import {
  discoverModels,
  fetchUpstream,
  getUpstreams,
  listAllModels,
  resolveUpstream,
} from "./upstreams";

export interface ProxyContext {
  env: Env;
  waitUntil: (promise: Promise<unknown>) => void;
}

export interface ProxyAuth {
  tokenId: string;
  tokenName: string;
  userId: string;
  parentId?: string | null;
  /** Scopes that limit this key; empty means unrestricted. */
  scopes: OwnedScope[];
}

/** What a JSON request body says about reasoning and conversation size. */
export interface RequestFacts {
  effort?: string | null;
  thinking?: string | null;
  messages?: number | null;
}

export function requestFacts(body: Record<string, unknown>): RequestFacts {
  const reasoning =
    body.reasoning && typeof body.reasoning === "object"
      ? (body.reasoning as Record<string, unknown>)
      : undefined;
  const rawEffort = body.reasoning_effort ?? reasoning?.effort;
  const effort =
    typeof rawEffort === "string" && rawEffort ? rawEffort.slice(0, 32) : null;
  const kwargs =
    body.chat_template_kwargs && typeof body.chat_template_kwargs === "object"
      ? (body.chat_template_kwargs as Record<string, unknown>)
      : undefined;
  const enable = kwargs?.enable_thinking ?? kwargs?.thinking;
  const thinking =
    typeof enable === "boolean"
      ? enable
        ? "on"
        : "off"
      : effort === "none"
        ? "off"
        : null;
  const list = Array.isArray(body.messages)
    ? body.messages
    : Array.isArray(body.input)
      ? body.input
      : null;
  return { effort, thinking, messages: list ? list.length : null };
}

export type InferenceKind =
  | "chat"
  | "completion"
  | "embeddings"
  | "responses"
  | "audio_transcription"
  | "audio_speech"
  | "audio_translation"
  | "systemone";

/** Applies a key's scopes (403) and its budgets and rate limits (429). */
async function enforceScopes(
  ctx: ProxyContext,
  auth: ProxyAuth | null,
  request: Request,
  target: { endpoint: ScopeEndpoint; model: string | null; upstream: string },
): Promise<void> {
  if (!auth || auth.scopes.length === 0) return;
  await traced(request, "scope.check", () =>
    checkScopes(ctx, auth, request, target),
  );
}

async function checkScopes(
  ctx: ProxyContext,
  auth: ProxyAuth,
  request: Request,
  target: { endpoint: ScopeEndpoint; model: string | null; upstream: string },
): Promise<void> {
  assertScopes(auth.scopes, {
    ...target,
    ip: request.headers.get("cf-connecting-ip"),
  });
  const now = Date.now();
  const checks: AdmitCheck[] = [];
  for (const { keyId, scope } of auth.scopes) {
    if (!scope.rpm && !scope.budget) continue;
    checks.push({
      keyId,
      rpm: scope.rpm,
      budget: scope.budget && {
        tokens: scope.budget.tokens,
        requests: scope.budget.requests,
        since: periodStart(scope.budget.period, now),
      },
    });
  }
  if (checks.length === 0) return;
  const result = await admit(ctx.env, checks);
  if (!result.ok) {
    throw new HttpError(429, result.message, {
      code: result.code,
      headers: result.retryAfter
        ? { "retry-after": String(result.retryAfter) }
        : undefined,
    });
  }
}

const MAX_JSON_BYTES = 32 * 1024 * 1024;
const MAX_AUDIO_BYTES = 96 * 1024 * 1024;
const EMPTY_METER: MeterResult = {
  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0 },
};

/**
 * Captured bodies are cut at this many characters so storing and reading
 * them back stays cheap in Worker memory and CPU.
 */
const MAX_CAPTURE_CHARS = 3_000_000;
/** Credentials are the only request headers left out of captures. */
const SECRET_HEADER = /authorization|cookie|api-key|secret|token|jwt|password/i;

interface RequestCapture {
  requestHeaders: string;
  requestBody: string | null;
  truncated: boolean;
}

function captureRequest(request: Request, body: string | null): RequestCapture {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    if (!SECRET_HEADER.test(name)) headers[name] = value;
  });
  const truncated = body !== null && body.length > MAX_CAPTURE_CHARS;
  return {
    requestHeaders: JSON.stringify(headers),
    requestBody: truncated ? (body?.slice(0, MAX_CAPTURE_CHARS) ?? null) : body,
    truncated,
  };
}

function isTextual(contentType: string): boolean {
  return /json|text|xml|event-stream|x-www-form-urlencoded/i.test(contentType);
}

/**
 * Decodes a textual body; binary bodies are described, not stored. Decodes
 * at most enough bytes for MAX_CAPTURE_CHARS so huge bodies stay cheap.
 */
function bodyText(bytes: ArrayBuffer, contentType: string): string | null {
  if (bytes.byteLength === 0) return null;
  if (isTextual(contentType) || contentType === "") {
    const limit = Math.min(bytes.byteLength, MAX_CAPTURE_CHARS * 3);
    const text = new TextDecoder()
      .decode(new Uint8Array(bytes, 0, limit))
      .slice(0, MAX_CAPTURE_CHARS + 1);
    // Fall back to a description when an untyped body is not UTF-8 text.
    if (contentType !== "" || !text.includes("\uFFFD")) return text;
  }
  return `[binary ${bytes.byteLength} bytes${contentType ? `, ${contentType}` : ""}]`;
}

/** Text fields verbatim and a description of each uploaded file. */
function describeForm(form: FormData): string {
  const fields: Record<string, string> = {};
  const files: Array<{
    field: string;
    name: string;
    type: string;
    size: number;
  }> = [];
  form.forEach((value, field) => {
    if (typeof value === "string") fields[field] = value;
    else {
      const file = value as File;
      files.push({ field, name: file.name, type: file.type, size: file.size });
    }
  });
  return JSON.stringify({ fields, files });
}

/** Runs a step as a span of the request's trace, or plainly without one. */
function traced<T>(
  request: Request,
  name: string,
  fn: (span: Span | null) => Promise<T>,
  attributes?: Span["attributes"],
): Promise<T> {
  const trace = traceOf(request);
  return trace && !trace.hidden ? trace.span(name, fn, attributes) : fn(null);
}

/** Joins this request's trace and returns it, if the request is traced. */
function joinTrace(
  request: Request,
  requestId: string,
  endpoint?: string,
): Trace | undefined {
  const trace = traceOf(request);
  if (trace) {
    trace.requestId = requestId;
    if (endpoint) trace.endpoint = endpoint;
  }
  return trace;
}

/** Resolves the upstream inside a "route" span. */
function routeUpstream(
  env: Env,
  request: Request,
  options: Parameters<typeof resolveUpstream>[1],
) {
  return traced(request, "route", async (span) => {
    const resolved = await resolveUpstream(env, options);
    if (span) {
      span.attributes["gateway.upstream"] = resolved.upstream.name;
      span.attributes["gateway.matched_by"] = resolved.matchedBy;
      if (options.model)
        span.attributes["gen_ai.request.model"] = options.model;
    }
    return resolved;
  });
}

/**
 * Sends the request upstream inside an "upstream.request" span that ends
 * when response headers arrive, and opens "upstream.response" for the body.
 */
async function sendUpstream(
  base: BaseFinalizeArgs,
  path: string,
  init: RequestInit & { headers: Headers },
): Promise<Response> {
  const abort = new AbortController();
  base.upstreamAbort = abort;
  init.signal = abort.signal;
  const { signal } = base.request;
  if (signal.aborted) abort.abort();
  signal.addEventListener("abort", () => {
    // A metered stream is stopped by its meter, after it saved what arrived.
    if (!base.metered) abort.abort();
  });
  // Keeps this invocation alive, so a client that leaves before the first
  // byte still gets its abort handled and logged.
  let settle = () => {};
  base.waitUntil(new Promise<void>((resolve) => (settle = resolve)));
  const trace = traceOf(base.request);
  if (!trace || base.hidden || trace.hidden)
    return fetchUpstream(base.env, base.upstream, path, init).finally(settle);
  const span = trace.open("upstream.request", {
    "gateway.upstream": base.upstream.name,
    "url.path": path.split("?")[0] ?? path,
    "http.method": init.method ?? "GET",
  });
  init.headers.set("traceparent", trace.traceparent(span.spanId));
  try {
    const response = await fetchUpstream(base.env, base.upstream, path, init);
    span.attributes["http.status_code"] = response.status;
    trace.close(span);
    base.bodySpan = trace.open("upstream.response", {
      "gateway.upstream": base.upstream.name,
    });
    return response;
  } catch (error) {
    trace.close(span, error);
    throw error;
  } finally {
    settle();
  }
}

/**
 * Request headers the model host reads: llama.cpp keys stream replay by
 * X-Conversation-Id, and Glimmer keys a Persistent task's clock by the session.
 */
const FORWARDED_REQUEST_HEADERS = [
  "content-type",
  "accept",
  "x-conversation-id",
  "x-agent-run-id",
  "x-session-id",
  "x-session-affinity",
];

export function gatewayHeaders(
  request: Request,
  upstream: UpstreamConfig,
  requestId: string,
): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set("x-gateway-request-id", requestId);
  if (upstream.headers) {
    for (const [name, value] of Object.entries(upstream.headers)) {
      headers.set(name, value);
    }
  }
  return headers;
}

/** Upstream response headers a caller may see; everything else stays private. */
const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "content-disposition",
  "content-language",
  "cache-control",
  "retry-after",
  "x-audio-duration",
  "x-conversation-id",
];

export function responseHeaders(
  upstreamHeaders: Headers,
  requestId: string,
  upstreamName: string,
): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstreamHeaders.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set("x-gateway-request-id", requestId);
  headers.set("x-gateway-upstream", upstreamName);
  headers.set("access-control-allow-origin", "*");
  headers.set(
    "access-control-expose-headers",
    "x-conversation-id, x-gateway-request-id, x-gateway-trace-id",
  );
  return headers;
}

function errorCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(value)
    ? value
    : undefined;
}

function extractErrorType(raw: unknown, status: number): string {
  if (raw && typeof raw === "object") {
    const value = raw as Record<string, unknown>;
    const error = value.error;
    // Only short machine codes are recorded. Messages can echo prompt text.
    if (error && typeof error === "object") {
      const errorObject = error as Record<string, unknown>;
      const found = errorCode(errorObject.code) ?? errorCode(errorObject.type);
      if (found) return found;
    }
  }
  return `http_${status}`;
}

interface FinalizeArgs {
  env: Env;
  waitUntil: (promise: Promise<unknown>) => void;
  auth: ProxyAuth | null;
  request: Request;
  requestId: string;
  upstream: UpstreamConfig;
  gatewayPath: string;
  endpointKind: string;
  model: string | null;
  stream: boolean;
  status: number;
  errorType: string | null;
  requestBytes: number;
  responseBytes: number;
  startedAt: number;
  meter: MeterResult;
  authKind: string;
  record?: boolean;
  /** This request's thread keeps no logs, spans, captures, or audio. */
  hidden?: boolean;
  facts?: RequestFacts;
  run?: RunInfo | null;
  capture?: RequestCapture;
  responseBody?: string | null;
  responseTruncated?: boolean;
  /** Duration when the end was measured more precisely than "now". */
  ms?: number;
  /** Open span covering the upstream response body, closed on finalize. */
  bodySpan?: Span;
  audio?: StoredAudio[];
  /** Stops the upstream; fires when the client disconnects, see relayResponse. */
  upstreamAbort?: AbortController;
  /** meterEventStream reads the response and stops the upstream itself. */
  metered?: boolean;
}

type BaseFinalizeArgs = Omit<
  FinalizeArgs,
  | "status"
  | "errorType"
  | "responseBytes"
  | "meter"
  | "responseBody"
  | "responseTruncated"
>;

function finalizeRequest(args: FinalizeArgs): void {
  const trace = traceOf(args.request);
  if (args.hidden || trace?.hidden) {
    if (trace) {
      trace.recorded = true;
      trace.requestId = args.requestId;
    }
    return;
  }
  const ms =
    args.ms ?? Math.max(0, Math.round(performance.now() - args.startedAt));
  let spans: Span[] | undefined;
  if (trace && !trace.recorded) {
    trace.recorded = true;
    trace.requestId = args.requestId;
    if (args.bodySpan) {
      args.bodySpan.attributes["http.response.body.size"] = args.responseBytes;
      trace.close(
        args.bodySpan,
        args.errorType && args.status < 400 ? args.errorType : undefined,
        trace.at(args.startedAt + ms),
      );
    }
    if (args.meter.ttftMs !== null && args.meter.ttftMs !== undefined) {
      trace.event(
        "first_token",
        undefined,
        trace.at(args.startedAt + args.meter.ttftMs),
      );
    }
    spans = trace.finish(trace.at(args.startedAt + ms), {
      name: `${args.request.method} ${args.gatewayPath}`,
      status: args.status,
      attributes: {
        "gateway.request_id": args.requestId,
        "gateway.upstream": args.upstream.name,
        "gateway.endpoint": args.endpointKind,
        "gateway.key": args.auth?.tokenName ?? null,
        "gen_ai.request.model": args.model,
        "gen_ai.usage.input_tokens": args.meter.usage?.inputTokens ?? 0,
        "gen_ai.usage.output_tokens": args.meter.usage?.outputTokens ?? 0,
        "gen_ai.response.finish_reason": args.meter.stopReason ?? null,
        "gateway.error": args.errorType,
        "gateway.stream": args.stream,
      },
    });
  }
  const record = buildRecord(
    {
      requestId: args.requestId,
      keyId: args.auth?.tokenId ?? null,
      keyName: args.auth?.tokenName ?? null,
      userId: args.auth?.userId ?? null,
      parentKeyId: args.auth?.parentId ?? null,
      effort: args.facts?.effort ?? null,
      thinking: args.facts?.thinking ?? null,
      messages: args.facts?.messages ?? null,
      upstream: args.upstream.name,
      method: args.request.method,
      path: args.gatewayPath,
      endpointKind: args.endpointKind,
      model: args.model,
      client: clientLabel(args.request) ?? null,
      stream: args.stream,
      status: args.status,
      errorType: args.errorType,
      ms,
      requestBytes: args.requestBytes,
      responseBytes: args.responseBytes,
      authKind: args.authKind,
      run: args.run ?? null,
      traceId: trace?.traceId ?? null,
      spans,
      audio: args.audio,
      capture: {
        requestHeaders: args.capture?.requestHeaders ?? null,
        requestBody: args.capture?.requestBody ?? null,
        responseBody: args.responseBody ?? null,
        truncated: Boolean(args.capture?.truncated || args.responseTruncated),
      },
    },
    args.meter,
  );
  recordRequest(args.env, args.waitUntil, record);
}

function upstreamFailure(base: BaseFinalizeArgs, error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error);
  const trace = traceOf(base.request);
  const hidden = base.hidden === true || trace?.hidden === true;
  if (base.request.signal.aborted) {
    if (base.record !== false) {
      finalizeRequest({
        ...base,
        status: 499,
        errorType: "client_aborted",
        responseBytes: 0,
        meter: EMPTY_METER,
      });
    }
    return new Response(null, { status: 499 });
  }
  const status = /abort|timeout/i.test(message) ? 504 : 502;
  if (base.record !== false) {
    finalizeRequest({
      ...base,
      status,
      errorType: status === 504 ? "upstream_timeout" : "upstream_unavailable",
      responseBytes: 0,
      meter: EMPTY_METER,
      responseBody: `[gateway] ${message}`,
    });
  }
  if (!hidden) {
    console.error(
      JSON.stringify({
        level: "error",
        message: "Upstream request failed",
        requestId: base.requestId,
        upstream: base.upstream.name,
        error: message,
      }),
    );
  }
  return jsonResponse(
    {
      error: {
        message:
          status === 504
            ? `Upstream ${base.upstream.name} timed out`
            : `Upstream ${base.upstream.name} is unavailable`,
        type: "server_error",
        code: status === 504 ? "upstream_timeout" : "upstream_unavailable",
      },
    },
    status,
    {
      "x-gateway-request-id": base.requestId,
      "x-gateway-upstream": base.upstream.name,
      ...(trace && !hidden ? { "x-gateway-trace-id": trace.traceId } : {}),
    },
  );
}

async function relayResponse(
  base: BaseFinalizeArgs,
  response: Response,
  options: { parseJson: boolean; record: boolean },
): Promise<Response> {
  const headers = responseHeaders(
    response.headers,
    base.requestId,
    base.upstream.name,
  );
  const trace = traceOf(base.request);
  if (trace && !base.hidden && !trace.hidden) {
    headers.set("x-gateway-trace-id", trace.traceId);
    headers.set("traceparent", trace.traceparent());
  }
  const contentType = response.headers.get("content-type") ?? "";
  const isEventStream = contentType.toLowerCase().includes("text/event-stream");

  if (isEventStream && response.body) {
    headers.set("cache-control", "no-cache");
    headers.set("x-accel-buffering", "no");
    if (!options.record)
      return new Response(response.body, { status: response.status, headers });
    // The client gets one branch untouched, so the runtime relays it without
    // running JavaScript per token. The other branch is read in batches and
    // metered and captured once at the end: handling each token in JS cost
    // ~0.2 ms, which a long reasoning stream turned into seconds of CPU.
    const [client, metered] = response.body.tee();
    base.metered = true;
    // The runtime does not report a disconnect while waitUntil reads one
    // branch of a tee, but this native pipe fails when the client is gone.
    const relay = new IdentityTransformStream();
    const gone = new Promise<void>((resolve) => {
      client.pipeTo(relay.writable).catch(() => resolve());
    });
    base.waitUntil(meterEventStream(base, response.status, metered, gone));
    return new Response(relay.readable, { status: response.status, headers });
  }

  let body: ArrayBuffer;
  try {
    body = await response.arrayBuffer();
  } catch (error) {
    if (!options.record) throw error;
    return upstreamFailure(base, error);
  }
  const responseBytes = body.byteLength;
  if (
    options.record &&
    response.ok &&
    contentType.toLowerCase().startsWith("audio/")
  ) {
    base.audio = [
      ...(base.audio ?? []),
      ...storeAudio(base.env, base.waitUntil, base.requestId, "response", [
        { bytes: new Uint8Array(body), contentType },
      ]),
    ];
  }
  let meter: MeterResult = EMPTY_METER;
  let errorType = response.status >= 400 ? `http_${response.status}` : null;
  if (
    options.parseJson &&
    body.byteLength > 0 &&
    contentType.toLowerCase().includes("json")
  ) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(body)) as unknown;
      if (response.status >= 400) {
        errorType = extractErrorType(parsed, response.status);
      } else {
        meter = extractResponseJson(
          parsed,
          Math.max(0, Math.round(performance.now() - base.startedAt)),
        );
      }
    } catch {
      // Non-JSON or malformed body: pass through untouched.
    }
  } else if (response.status < 400) {
    const audioHeader = Number(response.headers.get("x-audio-duration") ?? "");
    if (Number.isFinite(audioHeader) && audioHeader > 0) {
      meter = { ...EMPTY_METER, audioSeconds: audioHeader };
    }
  }
  if (options.record) {
    const text = bodyText(body, contentType);
    finalizeRequest({
      ...base,
      status: response.status,
      errorType,
      responseBytes,
      meter,
      responseBody: text?.slice(0, MAX_CAPTURE_CHARS) ?? null,
      responseTruncated: (text?.length ?? 0) > MAX_CAPTURE_CHARS,
    });
  }
  return new Response(body, { status: response.status, headers });
}

const METER_BATCH_MS = 250;
const IDLE_MARK = Symbol("idle");
const IDLE = () =>
  new Promise<typeof IDLE_MARK>((resolve) => setTimeout(resolve, 0, IDLE_MARK));

const endsStream = (chunk?: Uint8Array) =>
  new TextDecoder().decode(chunk?.subarray(-16)).trimEnd().endsWith("[DONE]");

async function meterEventStream(
  base: BaseFinalizeArgs,
  status: number,
  body: ReadableStream<Uint8Array>,
  gone: Promise<void>,
): Promise<void> {
  const meter = new StreamMeter();
  const elapsed = () => Math.round(performance.now() - base.startedAt);
  let errorType: string | null = status >= 400 ? `http_${status}` : null;
  // Chunks are only collected here and parsed once at the end; parsing
  // every token as it arrives cost seconds of CPU on long streams.
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Once the client is gone the runtime allows this task 30 s, and a model
  // can take longer to finish. Waiting for it lost the whole log entry.
  let left = false;
  let wake = () => {};
  gone.then(() => {
    left = true;
    wake();
  });
  // A new promise per wait: racing the one long-lived promise again and again
  // would keep every race of a long stream in memory.
  const untilGone = () =>
    new Promise<void>((resolve) => {
      if (left) resolve();
      else wake = resolve;
    });
  let ended = false;
  try {
    const reader = body.getReader();
    // The first chunk is awaited directly so time to first token is exact.
    let pending = reader.read();
    const first = await Promise.race([pending, untilGone()]);
    if (first) meter.ttftMs = elapsed();
    for (;;) {
      // Waking once per token is what costs CPU, so when nothing is queued
      // the meter sleeps and lets the tee buffer chunks, then drains them.
      let next = await Promise.race([pending, IDLE()]);
      if (next === IDLE_MARK) {
        // The answer is complete even when the host keeps the socket open.
        if (left || endsStream(chunks.at(-1))) break;
        await Promise.race([
          new Promise((resolve) => setTimeout(resolve, METER_BATCH_MS)),
          untilGone(),
        ]);
        const more = await Promise.race([pending, untilGone()]);
        if (!more) continue;
        next = more;
      }
      const { done, value } = next as ReadableStreamReadResult<Uint8Array>;
      if (done) {
        ended = true;
        break;
      }
      chunks.push(value);
      size += value.byteLength;
      pending = reader.read();
    }
  } catch {
    errorType = base.upstreamAbort?.signal.aborted
      ? "client_aborted"
      : "stream_error";
  }
  // Only then: a slow client can still be reading what this meter has read.
  if (left) base.upstreamAbort?.abort();
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  meter.push(bytes, elapsed());
  // Clients may hang up as soon as they have the whole answer.
  if (!ended && !errorType && !meter.done) errorType = "client_aborted";
  // One decode of the whole stream for the run capture, at the end.
  const captured = bodyText(bytes.buffer, "text/event-stream");
  // Batched reads notice the end up to METER_BATCH_MS late; llama.cpp's own
  // decode time places it exactly.
  const drained = elapsed();
  const decodeMs = meter.decodeMs;
  const ms =
    decodeMs !== undefined && meter.ttftMs !== undefined
      ? Math.min(drained, Math.round(meter.ttftMs + decodeMs))
      : drained;
  finalizeRequest({
    ...base,
    status,
    errorType,
    ms,
    responseBytes: meter.responseBytes,
    meter: { ...meter.finish(ms), usage: meter.usage },
    responseBody: captured?.slice(0, MAX_CAPTURE_CHARS) ?? null,
    responseTruncated: (captured?.length ?? 0) > MAX_CAPTURE_CHARS,
  });
}

export async function proxyJsonInference(
  ctx: ProxyContext,
  auth: ProxyAuth,
  request: Request,
  gatewayPath: string,
  kind: InferenceKind,
  options: { upstreamName?: string | null } = {},
): Promise<Response> {
  const requestId = randomId("req");
  const startedAt = performance.now();
  const trace = joinTrace(request, requestId, kind);
  const lengthHeader = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(lengthHeader) && lengthHeader > MAX_JSON_BYTES) {
    throw new HttpError(413, "Request body is too large", {
      code: "payload_too_large",
    });
  }
  const text = await request.text();
  let hidden = hasHiddenMarker(text);
  if (hidden && trace) trace.hidden = true;
  if (new TextEncoder().encode(text).byteLength > MAX_JSON_BYTES) {
    throw new HttpError(413, "Request body is too large", {
      code: "payload_too_large",
    });
  }
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    body = parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  const strippedEffort = stripHiddenEffort(body);
  const strippedMarker = stripHiddenMarker(body);
  const stripped = strippedEffort || strippedMarker;
  if (stripped) {
    hidden = true;
    if (trace) trace.hidden = true;
  }
  const run =
    kind === "chat" || kind === "responses"
      ? await identifyRun(request, body, auth.tokenId)
      : null;
  if (run) {
    if (hidden) {
      await markHiddenRun(ctx.env, run, auth.tokenId);
    } else if (await isHiddenRun(ctx.env, run, auth.tokenId)) {
      hidden = true;
      if (trace) trace.hidden = true;
    }
  }
  const model = typeof body.model === "string" ? body.model : null;
  const stream = body.stream === true;
  const resolved = await routeUpstream(ctx.env, request, {
    model,
    upstreamName: options.upstreamName,
    audio: kind === "audio_speech",
  });
  const upstream = resolved.upstream;
  await enforceScopes(ctx, auth, request, {
    endpoint: kind,
    model,
    upstream: upstream.name,
  });
  const outputField =
    kind === "responses"
      ? "max_output_tokens"
      : kind === "chat" || kind === "completion"
        ? "max_tokens"
        : null;
  const clamped = outputField
    ? clampOutput(auth.scopes, body, outputField)
    : false;
  const forwarded = stripped || clamped ? JSON.stringify(body) : text;
  const requestBytes = new TextEncoder().encode(forwarded).byteLength;
  const headers = gatewayHeaders(request, upstream, requestId);
  headers.set("content-type", "application/json");
  const base: BaseFinalizeArgs = {
    env: ctx.env,
    waitUntil: ctx.waitUntil,
    auth,
    request,
    requestId,
    upstream,
    gatewayPath,
    endpointKind: kind,
    model,
    stream,
    requestBytes,
    startedAt,
    authKind: "api_key",
    record: !hidden,
    hidden,
    facts: requestFacts(body),
    run,
    capture: hidden ? undefined : captureRequest(request, forwarded),
    audio: hidden
      ? undefined
      : storeAudio(
          ctx.env,
          ctx.waitUntil,
          requestId,
          "request",
          audioFromJson(forwarded, body),
        ),
  };
  let response: Response;
  try {
    response = await sendUpstream(base, gatewayPath, {
      method: "POST",
      headers,
      body: forwarded,
    });
  } catch (error) {
    return upstreamFailure(base, error);
  }
  return relayResponse(base, response, {
    parseJson: !hidden,
    record: !hidden,
  });
}

export async function proxyMultipartAudio(
  ctx: ProxyContext,
  auth: ProxyAuth,
  request: Request,
  gatewayPath: string,
  kind: InferenceKind,
  options: { upstreamName?: string | null } = {},
): Promise<Response> {
  const requestId = randomId("req");
  const startedAt = performance.now();
  joinTrace(request, requestId, kind);
  const contentType = request.headers.get("content-type") ?? "";
  const lengthHeader = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(lengthHeader) && lengthHeader > MAX_AUDIO_BYTES) {
    throw new HttpError(413, "Audio upload is too large", {
      code: "payload_too_large",
    });
  }
  const raw = await request.arrayBuffer();
  if (raw.byteLength > MAX_AUDIO_BYTES) {
    throw new HttpError(413, "Audio upload is too large", {
      code: "payload_too_large",
    });
  }
  let model: string | null = null;
  let stream = false;
  let requestBody = bodyText(raw, contentType);
  let uploaded: AudioBlob[] = contentType.toLowerCase().startsWith("audio/")
    ? [{ bytes: new Uint8Array(raw), contentType }]
    : [];
  if (contentType.toLowerCase().includes("multipart/form-data")) {
    try {
      const form = await new Response(raw, {
        headers: { "content-type": contentType },
      }).formData();
      const value = form.get("model");
      if (typeof value === "string" && value) model = value;
      stream = form.get("stream") === "true";
      requestBody = describeForm(form);
      uploaded = await audioFromForm(form);
    } catch {
      throw new HttpError(400, "Invalid multipart form body");
    }
  } else if (contentType.toLowerCase().includes("json")) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(raw)) as Record<
        string,
        unknown
      >;
      if (typeof parsed.model === "string") model = parsed.model;
    } catch {
      // Let the upstream report malformed JSON.
    }
  }
  const resolved = await routeUpstream(ctx.env, request, {
    model,
    upstreamName: options.upstreamName,
    audio: true,
  });
  const upstream = resolved.upstream;
  await enforceScopes(ctx, auth, request, {
    endpoint: kind,
    model,
    upstream: upstream.name,
  });
  const headers = gatewayHeaders(request, upstream, requestId);
  const base: BaseFinalizeArgs = {
    env: ctx.env,
    waitUntil: ctx.waitUntil,
    auth,
    request,
    requestId,
    upstream,
    gatewayPath,
    endpointKind: kind,
    model,
    stream,
    requestBytes: raw.byteLength,
    startedAt,
    authKind: "api_key",
    capture: captureRequest(request, requestBody),
    audio: storeAudio(ctx.env, ctx.waitUntil, requestId, "request", uploaded),
  };
  let response: Response;
  try {
    response = await sendUpstream(base, gatewayPath, {
      method: "POST",
      headers,
      body: raw,
    });
  } catch (error) {
    return upstreamFailure(base, error);
  }
  return relayResponse(base, response, { parseJson: true, record: true });
}

export async function proxyNative(
  ctx: ProxyContext,
  auth: ProxyAuth | null,
  request: Request,
  options: {
    upstreamName?: string | null;
    pathOverride?: string;
    record?: boolean;
    authKind?: string;
  } = {},
): Promise<Response> {
  const requestId = randomId("req");
  const startedAt = performance.now();
  joinTrace(request, requestId, "native");
  const url = new URL(request.url);
  let upstreamName =
    options.upstreamName ?? request.headers.get("x-gateway-upstream");
  if (url.searchParams.has("upstream")) {
    upstreamName = url.searchParams.get("upstream");
    url.searchParams.delete("upstream");
  }
  const forwardedPath = options.pathOverride ?? `${url.pathname}${url.search}`;
  const method = request.method.toUpperCase();
  let body: ArrayBuffer | undefined;
  let requestBytes = 0;
  if (method !== "GET" && method !== "HEAD") {
    body = await request.arrayBuffer();
    requestBytes = body.byteLength;
  }
  // llama.cpp router mode selects the model by ?model= or the JSON body, so
  // the gateway routes native calls to the host that serves that model.
  let model = url.searchParams.get("model");
  if (!model && body && requestBytes <= MAX_JSON_BYTES) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(body)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const value = (parsed as { model?: unknown }).model;
        if (typeof value === "string" && value) model = value;
      }
    } catch {
      // Not JSON: route to the default upstream.
    }
  }
  const { upstream } = await routeUpstream(ctx.env, request, {
    model,
    upstreamName,
  });
  await enforceScopes(ctx, auth, request, {
    endpoint: "native",
    model,
    upstream: upstream.name,
  });
  const headers = gatewayHeaders(request, upstream, requestId);
  const base: BaseFinalizeArgs = {
    env: ctx.env,
    waitUntil: ctx.waitUntil,
    auth,
    request,
    requestId,
    upstream,
    gatewayPath: url.pathname,
    endpointKind: "native",
    model,
    stream: (request.headers.get("accept") ?? "").includes("text/event-stream"),
    requestBytes,
    startedAt,
    authKind: options.authKind ?? (auth ? "api_key" : "none"),
    record: options.record !== false,
    capture: captureRequest(
      request,
      body ? bodyText(body, request.headers.get("content-type") ?? "") : null,
    ),
  };
  let response: Response;
  try {
    response = await sendUpstream(base, forwardedPath, {
      method,
      headers,
      body,
    });
  } catch (error) {
    return upstreamFailure(base, error);
  }
  return relayResponse(base, response, {
    parseJson: true,
    record: options.record !== false,
  });
}

export async function proxyModels(
  ctx: ProxyContext,
  auth: ProxyAuth,
  request: Request,
): Promise<Response> {
  const requestId = randomId("req");
  const startedAt = performance.now();
  joinTrace(request, requestId, "models");
  const models = await listAllModels(ctx.env);
  if (auth.scopes.length > 0) {
    models.data = models.data.filter((entry) =>
      modelVisible(auth.scopes, entry.id, entry.upstream),
    );
  }
  const serialized = JSON.stringify(models);
  finalizeRequest({
    env: ctx.env,
    waitUntil: ctx.waitUntil,
    auth,
    request,
    requestId,
    upstream: { name: "all", url: "" },
    gatewayPath: "/v1/models",
    endpointKind: "models",
    model: null,
    stream: false,
    status: 200,
    errorType: null,
    requestBytes: 0,
    responseBytes: new TextEncoder().encode(serialized).byteLength,
    startedAt,
    meter: EMPTY_METER,
    authKind: "api_key",
    capture: captureRequest(request, null),
    responseBody: serialized,
  });
  return new Response(serialized, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "x-gateway-request-id": requestId,
      "access-control-allow-origin": "*",
    },
  });
}

/**
 * Records a proxied request the gateway refused before it reached a host
 * (bad key, scope, budget, malformed body), so denials show up in logs and
 * traces too. Returns the trace ID for the error response.
 */
export function recordRejected(
  env: Env,
  waitUntil: (promise: Promise<unknown>) => void,
  request: Request,
  error: HttpError,
): string | null {
  const trace = traceOf(request);
  if (!trace || trace.recorded) return trace?.traceId ?? null;
  if (trace.hidden) return null;
  const requestId = trace.requestId ?? randomId("req");
  trace.event("rejected", { code: error.code, message: error.message });
  finalizeRequest({
    env,
    waitUntil,
    auth: trace.auth,
    request,
    requestId,
    upstream: { name: "-", url: "" },
    gatewayPath: new URL(request.url).pathname,
    endpointKind: trace.endpoint ?? "rejected",
    model: null,
    stream: false,
    status: error.status,
    errorType: error.code,
    requestBytes: Number(request.headers.get("content-length") ?? 0) || 0,
    responseBytes: 0,
    startedAt: trace.perfStartedAt,
    meter: EMPTY_METER,
    authKind: trace.auth ? "api_key" : "none",
    responseBody: JSON.stringify({
      error: { message: error.message, code: error.code },
    }),
  });
  return trace.traceId;
}

/**
 * Live transcription over a WebSocket. The client's socket is handed straight
 * to the speech host's, so the runtime relays audio frames without running
 * JavaScript per frame; the gateway records the session when it opens.
 */
export async function proxyTranscriptionStream(
  ctx: ProxyContext,
  auth: ProxyAuth,
  request: Request,
): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    throw new HttpError(426, "Connect with a WebSocket", {
      code: "upgrade_required",
      headers: { upgrade: "websocket" },
    });
  }
  const requestId = randomId("req");
  const startedAt = performance.now();
  joinTrace(request, requestId, "audio_transcription");
  const url = new URL(request.url);
  const upstreams = getUpstreams(ctx.env);
  const realtime = upstreams.find((upstream) => upstream.realtime);
  // Without a model, the realtime host's first model is used.
  const model =
    url.searchParams.get("model") ||
    (realtime ? (await discoverModels(ctx.env, realtime)).models[0] : null) ||
    null;
  const resolved = await routeUpstream(ctx.env, request, {
    model,
    upstreamName: url.searchParams.get("upstream"),
  });
  const upstream = resolved.upstream;
  if (!upstream.realtime) {
    throw new HttpError(400, `Model ${model ?? "(none)"} cannot stream audio`, {
      code: "model_not_streaming",
    });
  }
  await enforceScopes(ctx, auth, request, {
    endpoint: "audio_transcription",
    model,
    upstream: upstream.name,
  });
  const headers = gatewayHeaders(request, upstream, requestId);
  headers.set("upgrade", "websocket");
  const forwarded = new URLSearchParams();
  for (const name of ["sample_rate", "language"]) {
    const value = url.searchParams.get(name);
    if (value) forwarded.set(name, value);
  }
  const query = forwarded.toString();
  const base: BaseFinalizeArgs = {
    env: ctx.env,
    waitUntil: ctx.waitUntil,
    auth,
    request,
    requestId,
    upstream,
    gatewayPath: "/v1/audio/transcriptions/stream",
    endpointKind: "audio_transcription",
    model,
    stream: true,
    requestBytes: 0,
    startedAt,
    authKind: "api_key",
  };
  let response: Response;
  try {
    response = await sendUpstream(
      base,
      `/v1/audio/transcriptions/stream${query ? `?${query}` : ""}`,
      { method: "GET", headers },
    );
  } catch (error) {
    return upstreamFailure(base, error);
  }
  const socket = response.webSocket;
  if (response.status !== 101 || !socket) {
    return relayResponse(base, response, { parseJson: true, record: true });
  }
  finalizeRequest({
    ...base,
    status: 101,
    errorType: null,
    responseBytes: 0,
    meter: EMPTY_METER,
  });
  const out = new Headers({ "x-gateway-request-id": requestId });
  const trace = traceOf(request);
  if (trace) out.set("x-gateway-trace-id", trace.traceId);
  // Browsers authenticate with the subprotocols ["gw-stt", "gw-key.<key>"];
  // the handshake must accept one of them, and never the key.
  const offered = request.headers.get("sec-websocket-protocol") ?? "";
  if (offered.split(",").some((p) => p.trim() === "gw-stt")) {
    out.set("sec-websocket-protocol", "gw-stt");
  }
  return new Response(null, { status: 101, webSocket: socket, headers: out });
}
