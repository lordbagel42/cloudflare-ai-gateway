import {
  buildRecord,
  extractResponseJson,
  type MeterResult,
  recordRequest,
  StreamMeter,
} from "./analytics";
import { clientLabel, randomId } from "./crypto";
import type { Env, UpstreamConfig } from "./env";
import { HttpError, jsonResponse } from "./http";
import {
  assertScopes,
  clampOutput,
  modelVisible,
  type OwnedScope,
  periodStart,
  type ScopeEndpoint,
} from "./scope";
import type { AdmitCheck } from "./store";
import { fetchUpstream, listAllModels, resolveUpstream } from "./upstreams";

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
  if (checks.length === 0 || !ctx.env.STATS) return;
  const stub = ctx.env.STATS.get(ctx.env.STATS.idFromName("global"));
  const result = await stub.admit(checks);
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

function gatewayHeaders(
  request: Request,
  upstream: UpstreamConfig,
  requestId: string,
): Headers {
  const headers = new Headers();
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  const accept = request.headers.get("accept");
  if (accept) headers.set("accept", accept);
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
];

function responseHeaders(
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
  facts?: RequestFacts;
}

type BaseFinalizeArgs = Omit<
  FinalizeArgs,
  "status" | "errorType" | "responseBytes" | "meter"
>;

function finalizeRequest(args: FinalizeArgs): void {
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
      ms: Math.max(0, Math.round(performance.now() - args.startedAt)),
      requestBytes: args.requestBytes,
      responseBytes: args.responseBytes,
      authKind: args.authKind,
    },
    args.meter,
  );
  recordRequest(args.env, args.waitUntil, record);
}

function upstreamFailure(base: BaseFinalizeArgs, error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error);
  const status = /abort|timeout/i.test(message) ? 504 : 502;
  if (base.record !== false) {
    finalizeRequest({
      ...base,
      status,
      errorType: status === 504 ? "upstream_timeout" : "upstream_unavailable",
      responseBytes: 0,
      meter: EMPTY_METER,
    });
  }
  console.error(
    JSON.stringify({
      level: "error",
      message: "Upstream request failed",
      requestId: base.requestId,
      upstream: base.upstream.name,
      error: message,
    }),
  );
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
  const contentType = response.headers.get("content-type") ?? "";
  const isEventStream = contentType.toLowerCase().includes("text/event-stream");

  if (isEventStream && response.body) {
    const meter = new StreamMeter();
    const reader = response.body.getReader();
    const startedAt = base.startedAt;
    let finalized = false;
    const finalize = (errorType: string | null) => {
      if (finalized) return;
      finalized = true;
      const meterResult = meter.finish(
        Math.round(performance.now() - startedAt),
      );
      if (options.record) {
        finalizeRequest({
          ...base,
          status: response.status,
          errorType:
            errorType ??
            (response.status >= 400 ? `http_${response.status}` : null),
          responseBytes: meter.responseBytes,
          meter: { ...meterResult, usage: meter.usage },
        });
      }
    };
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            finalize(null);
            controller.close();
            return;
          }
          if (value) {
            meter.push(value, Math.round(performance.now() - startedAt));
            controller.enqueue(value);
          }
        } catch (error) {
          finalize("stream_error");
          controller.error(error);
        }
      },
      async cancel(reason) {
        finalize("client_aborted");
        try {
          await reader.cancel(reason);
        } catch {
          // Client is already gone.
        }
      },
    });
    headers.set("cache-control", "no-cache");
    headers.set("x-accel-buffering", "no");
    return new Response(stream, { status: response.status, headers });
  }

  let body: ArrayBuffer;
  try {
    body = await response.arrayBuffer();
  } catch (error) {
    if (!options.record) throw error;
    return upstreamFailure(base, error);
  }
  const responseBytes = body.byteLength;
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
    finalizeRequest({
      ...base,
      status: response.status,
      errorType,
      responseBytes,
      meter,
    });
  }
  return new Response(body, { status: response.status, headers });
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
  const lengthHeader = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(lengthHeader) && lengthHeader > MAX_JSON_BYTES) {
    throw new HttpError(413, "Request body is too large", {
      code: "payload_too_large",
    });
  }
  const text = await request.text();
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
  const model = typeof body.model === "string" ? body.model : null;
  const stream = body.stream === true;
  const resolved = await resolveUpstream(ctx.env, {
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
  const forwarded =
    outputField && clampOutput(auth.scopes, body, outputField)
      ? JSON.stringify(body)
      : text;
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
    facts: requestFacts(body),
  };
  let response: Response;
  try {
    response = await fetchUpstream(ctx.env, upstream, gatewayPath, {
      method: "POST",
      headers,
      body: forwarded,
      signal: request.signal,
    });
  } catch (error) {
    return upstreamFailure(base, error);
  }
  return relayResponse(base, response, { parseJson: true, record: true });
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
  if (contentType.toLowerCase().includes("multipart/form-data")) {
    try {
      const form = await new Response(raw, {
        headers: { "content-type": contentType },
      }).formData();
      const value = form.get("model");
      if (typeof value === "string" && value) model = value;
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
  const resolved = await resolveUpstream(ctx.env, {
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
    stream: false,
    requestBytes: raw.byteLength,
    startedAt,
    authKind: "api_key",
  };
  let response: Response;
  try {
    response = await fetchUpstream(ctx.env, upstream, gatewayPath, {
      method: "POST",
      headers,
      body: raw,
      signal: request.signal,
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
  const { upstream } = await resolveUpstream(ctx.env, { model, upstreamName });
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
  };
  let response: Response;
  try {
    response = await fetchUpstream(ctx.env, upstream, forwardedPath, {
      method,
      headers,
      body,
      signal: request.signal,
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
