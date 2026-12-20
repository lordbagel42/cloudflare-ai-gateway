import type { Env } from "./env";
import type { Span } from "./trace";

/**
 * Per-request metadata (counts, labels, timings, token usage) plus the full
 * captured request and response, kept in the stats store for debugging.
 * Analytics Engine and logs get metadata only.
 */

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens: number;
  tokensPerSec?: number;
  reasoningTokens?: number;
}

export function emptyUsage(): Usage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
  };
}

export interface MeterResult {
  usage: Usage;
  /** Tool calls the model made, by function name. */
  toolCalls?: Record<string, number>;
  reasoningTokens?: number | null;
  /** Whether the response carried reasoning content. */
  reasoned?: boolean;
  model?: string | null;
  stopReason?: string | null;
  ttftMs?: number | null;
  audioSeconds?: number | null;
  responseBytes?: number;
}

/** How a request joins an agent run; see identifyRun in runs.ts. */
export interface RunInfo {
  /** Groups requests into a run: a client session ID or a conversation hash. */
  key: string;
  session: string | null;
  parentSession: string | null;
  name: string | null;
  /** The conversation's first user message, cut to 200 characters. */
  title: string | null;
  /** User messages in the conversation so far. */
  turn: number;
}

/** Request and response exactly as they crossed the gateway. */
export interface Capture {
  requestHeaders: string | null;
  requestBody: string | null;
  responseBody: string | null;
  truncated: boolean;
}

export interface RequestMeta {
  requestId: string;
  keyId: string | null;
  keyName: string | null;
  userId: string | null;
  upstream: string;
  method: string;
  path: string;
  endpointKind: string;
  model?: string | null;
  client: string | null;
  stream: boolean;
  status: number;
  errorType: string | null;
  ms: number;
  requestBytes: number;
  responseBytes: number;
  authKind: string;
  /** Token that minted the requesting short-lived token, for budgets. */
  parentKeyId?: string | null;
  /** Requested reasoning effort, such as "low" or "high". */
  effort?: string | null;
  /** "on" or "off" when the request set it explicitly. */
  thinking?: string | null;
  /** Messages (or Responses input items) in the request. */
  messages?: number | null;
  run?: RunInfo | null;
  capture?: Capture | null;
  traceId?: string | null;
  /** Gateway spans for this request; the root span is first. */
  spans?: Span[];
  /** Audio bodies stored in R2. */
  audio?: StoredAudio[];
}

export interface StoredAudio {
  /** "request" (uploaded or input_audio) or "response" (generated speech). */
  part: string;
  key: string;
  contentType: string;
  bytes: number;
}

export interface RequestRecord extends RequestMeta {
  ts: number;
  stopReason: string | null;
  ttftMs: number | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens: number;
  tokensPerSec: number | null;
  audioSeconds: number | null;
  parentKeyId: string | null;
  effort: string | null;
  thinking: string | null;
  messages: number | null;
  toolCalls: number;
  /** "name:count" pairs, comma-separated, most-called first. */
  toolNames: string | null;
  reasoningTokens: number | null;
}

export function label(value: unknown, max = 160): string | undefined {
  return typeof value === "string" && value ? value.slice(0, max) : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

interface Timings {
  prompt_n?: number;
  predicted_n?: number;
  predicted_ms?: number;
  predicted_per_second?: number;
  cache_n?: number;
}

function absorbUsage(
  usage: Usage,
  json: Record<string, unknown>,
): Timings | undefined {
  const rawUsage =
    json.usage && typeof json.usage === "object"
      ? (json.usage as Record<string, unknown>)
      : undefined;
  // OpenAI chat uses prompt/completion; Responses, audio, and the llama.cpp
  // router's /v1/systemone use input/output.
  const prompt =
    count(rawUsage?.prompt_tokens) ??
    count(rawUsage?.input_tokens) ??
    count(json.prompt_tokens);
  const completion =
    count(rawUsage?.completion_tokens) ??
    count(rawUsage?.output_tokens) ??
    count(json.completion_tokens);
  const total = count(rawUsage?.total_tokens) ?? count(json.total_tokens);
  const rawDetails =
    rawUsage?.prompt_tokens_details ?? rawUsage?.input_tokens_details;
  const details =
    rawDetails && typeof rawDetails === "object"
      ? (rawDetails as Record<string, unknown>)
      : undefined;
  const cached =
    count(details?.cached_tokens) ?? count(rawUsage?.cached_tokens);
  const rawOutputDetails =
    rawUsage?.completion_tokens_details ?? rawUsage?.output_tokens_details;
  const reasoning =
    rawOutputDetails && typeof rawOutputDetails === "object"
      ? count((rawOutputDetails as Record<string, unknown>).reasoning_tokens)
      : undefined;
  if (reasoning !== undefined) {
    usage.reasoningTokens = Math.max(usage.reasoningTokens ?? 0, reasoning);
  }
  if (prompt !== undefined)
    usage.inputTokens = Math.max(usage.inputTokens, prompt);
  if (completion !== undefined) {
    usage.outputTokens = Math.max(usage.outputTokens, completion);
  }
  if (total !== undefined)
    usage.totalTokens = Math.max(usage.totalTokens, total);
  if (cached !== undefined) {
    usage.cachedTokens = Math.max(usage.cachedTokens, cached);
  }

  let timings: Timings | undefined;
  if (json.timings && typeof json.timings === "object") {
    const t = json.timings as Record<string, unknown>;
    timings = {
      prompt_n: count(t.prompt_n),
      predicted_n: count(t.predicted_n),
      predicted_ms: count(t.predicted_ms),
      predicted_per_second: count(t.predicted_per_second),
      cache_n: count(t.cache_n),
    };
    if (timings.prompt_n !== undefined) {
      usage.inputTokens = Math.max(usage.inputTokens, timings.prompt_n);
    }
    if (timings.predicted_n !== undefined) {
      usage.outputTokens = Math.max(usage.outputTokens, timings.predicted_n);
    }
    if (timings.cache_n !== undefined) {
      usage.cachedTokens = Math.max(usage.cachedTokens, timings.cache_n);
    }
    if (timings.predicted_per_second !== undefined) {
      usage.tokensPerSec = timings.predicted_per_second;
    }
  }

  // Native llama.cpp /completion fields.
  const tokensPredicted = count(json.tokens_predicted);
  const tokensEvaluated = count(json.tokens_evaluated);
  if (tokensPredicted !== undefined) {
    usage.outputTokens = Math.max(usage.outputTokens, tokensPredicted);
  }
  if (tokensEvaluated !== undefined) {
    usage.inputTokens = Math.max(usage.inputTokens, tokensEvaluated);
  }
  return timings;
}

/** A Responses API output item that is a tool call, by its name or type. */
function itemToolName(item: unknown): string | undefined {
  if (!item || typeof item !== "object") return undefined;
  const value = item as Record<string, unknown>;
  const type = typeof value.type === "string" ? value.type : "";
  if (type === "function_call" || type === "custom_tool_call") {
    return label(value.name, 64);
  }
  return type.endsWith("_call") ? label(type, 64) : undefined;
}

function extractAudioSeconds(
  json: Record<string, unknown>,
): number | undefined {
  if (Array.isArray(json.segments)) {
    let maxEnd: number | undefined;
    for (const raw of json.segments) {
      if (!raw || typeof raw !== "object") continue;
      const end = count((raw as Record<string, unknown>).end);
      if (end !== undefined && (maxEnd === undefined || end > maxEnd)) {
        maxEnd = end;
      }
    }
    if (maxEnd !== undefined) return maxEnd;
  }
  const duration = count(json.duration);
  if (duration !== undefined && duration >= 0) return duration;
  // OpenAI transcription usage: { type: "duration", seconds }.
  const usage = record(json.usage);
  if (usage?.type === "duration") return count(usage.seconds);
  return undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function hasText(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function addTool(tools: Record<string, number>, name: unknown): void {
  const key = label(name, 64) ?? "unknown";
  tools[key] = (tools[key] ?? 0) + 1;
}

/** "shell:3,edit:1": names by call count, capped to keep rows small. */
export function encodeTools(tools: Record<string, number> | undefined): {
  count: number;
  names: string | null;
} {
  const entries = Object.entries(tools ?? {}).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const count = entries.reduce((sum, [, n]) => sum + n, 0);
  if (entries.length === 0) return { count, names: null };
  const names = entries
    .slice(0, 20)
    .map(([name, n]) => `${name.replace(/[,:]/g, "_")}:${n}`)
    .join(",");
  return { count, names };
}

function finishUsage(usage: Usage): Usage {
  const sum = usage.inputTokens + usage.outputTokens;
  if (usage.totalTokens < sum) usage.totalTokens = sum;
  return usage;
}

/** Extracts model, stop reason, usage, timings, and audio duration from JSON. */
export function extractResponseJson(
  raw: unknown,
  elapsedMs: number,
): MeterResult {
  if (!raw || typeof raw !== "object") {
    return { usage: emptyUsage() };
  }
  const json = raw as Record<string, unknown>;
  const usage = emptyUsage();
  const timings = absorbUsage(usage, json);
  let stopReason: string | null = null;
  const toolCalls: Record<string, number> = {};
  let reasoned = false;
  if (Array.isArray(json.choices)) {
    for (const choice of json.choices) {
      if (!choice || typeof choice !== "object") continue;
      const reason = label(
        (choice as Record<string, unknown>).finish_reason,
        64,
      );
      if (reason) stopReason = reason;
      const message = record((choice as Record<string, unknown>).message);
      if (message) {
        for (const call of asArray(message.tool_calls)) {
          addTool(toolCalls, record(record(call)?.function)?.name);
        }
        if (hasText(message.reasoning_content)) reasoned = true;
      }
    }
  }
  // Responses API: output items of type function_call and reasoning.
  for (const item of asArray(json.output)) {
    const entry = record(item);
    if (entry?.type === "function_call") addTool(toolCalls, entry.name);
    if (entry?.type === "reasoning") reasoned = true;
  }
  finishUsage(usage);
  if (usage.tokensPerSec === undefined) {
    if (
      timings?.predicted_ms &&
      timings.predicted_ms > 0 &&
      usage.outputTokens > 0
    ) {
      usage.tokensPerSec = usage.outputTokens / (timings.predicted_ms / 1000);
    } else if (elapsedMs > 0 && usage.outputTokens > 0) {
      usage.tokensPerSec = usage.outputTokens / (elapsedMs / 1000);
    }
  }
  return {
    usage,
    model: label(json.model, 128) ?? null,
    stopReason,
    audioSeconds: extractAudioSeconds(json) ?? null,
    toolCalls,
    reasoningTokens: usage.reasoningTokens ?? null,
    reasoned,
  };
}

/** Substrings of stream events that hold usage, stop reasons, or tool calls. */
const MARKERS = [
  '"usage"',
  '"timings"',
  "tool_calls",
  "function_call",
  '"finish_reason":"',
  '"stop_reason"',
  "response.completed",
  "response.output_item",
  "message_delta",
  "content_block_start",
];

/** Accumulates usage and TTFT from an SSE stream without buffering the body. */
export class StreamMeter {
  usage: Usage = emptyUsage();
  model?: string | null;
  stopReason?: string | null;
  ttftMs?: number;
  responseBytes = 0;
  audioSeconds?: number;
  reasoned = false;
  /** Streamed tool calls keyed by choice and tool index. */
  private tools = new Map<string, string>();
  private decoder = new TextDecoder();
  private buffer = "";
  private timings?: Timings;

  push(chunk: Uint8Array, elapsedMs: number): void {
    this.responseBytes += chunk.byteLength;
    this.buffer += this.decoder.decode(chunk, { stream: true });
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    if (this.buffer.length > 1_000_000) this.buffer = "";
    for (const line of lines) this.scanLine(line, elapsedMs);
  }

  /** Decode time llama.cpp reported, from the first token to the last. */
  get decodeMs(): number | undefined {
    return this.timings?.predicted_ms;
  }

  finish(elapsedMs: number): MeterResult {
    this.buffer += this.decoder.decode();
    if (this.buffer.trim()) this.scanLine(this.buffer, elapsedMs);
    this.buffer = "";
    finishUsage(this.usage);
    if (this.usage.tokensPerSec === undefined) {
      if (
        this.timings?.predicted_ms &&
        this.timings.predicted_ms > 0 &&
        this.usage.outputTokens > 0
      ) {
        this.usage.tokensPerSec =
          this.usage.outputTokens / (this.timings.predicted_ms / 1000);
      } else if (
        this.usage.outputTokens > 0 &&
        this.ttftMs !== undefined &&
        elapsedMs > this.ttftMs
      ) {
        this.usage.tokensPerSec =
          this.usage.outputTokens / ((elapsedMs - this.ttftMs) / 1000);
      } else if (this.usage.outputTokens > 0 && elapsedMs > 0) {
        this.usage.tokensPerSec = this.usage.outputTokens / (elapsedMs / 1000);
      }
    }
    const toolCalls: Record<string, number> = {};
    for (const name of this.tools.values()) addTool(toolCalls, name);
    return {
      usage: this.usage,
      model: this.model ?? null,
      stopReason: this.stopReason ?? null,
      ttftMs: this.ttftMs ?? null,
      responseBytes: this.responseBytes,
      audioSeconds: this.audioSeconds ?? null,
      toolCalls,
      reasoningTokens: this.usage.reasoningTokens ?? null,
      reasoned: this.reasoned,
    };
  }

  private scanLine(line: string, elapsedMs: number): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    // Most events are one token of text; parse only those that can carry
    // something the meter has not seen yet.
    if (
      this.model !== undefined &&
      this.ttftMs !== undefined &&
      (this.reasoned || !payload.includes("reasoning")) &&
      !MARKERS.some((marker) => payload.includes(marker))
    ) {
      return;
    }
    let event: unknown;
    try {
      event = JSON.parse(payload);
    } catch {
      return;
    }
    if (!event || typeof event !== "object") return;
    const json = event as Record<string, unknown>;
    const model = label(json.model, 128);
    if (model) this.model = model;
    // Streamed transcriptions end with transcript.text.done carrying usage.
    if (json.type === "transcript.text.done") {
      this.audioSeconds = extractAudioSeconds(json);
    }
    const timings = absorbUsage(this.usage, json);
    if (timings) this.timings = timings;
    // Responses API streams nest usage and the model in response.completed.
    if (json.response && typeof json.response === "object") {
      const response = json.response as Record<string, unknown>;
      absorbUsage(this.usage, response);
      const nested = label(response.model, 128);
      if (nested) this.model = nested;
    }
    if (json.type === "response.output_item.done") {
      const name = itemToolName(json.item);
      if (name) this.tools.set(`response:${this.tools.size}`, name);
    }
    if (
      typeof json.type === "string" &&
      json.type.startsWith("response.") &&
      json.type.endsWith(".delta")
    ) {
      this.ttftMs ??= elapsedMs;
    }

    if (typeof json.content === "string" && json.content.length > 0) {
      this.ttftMs ??= elapsedMs;
    }
    if (Array.isArray(json.choices)) {
      for (const rawChoice of json.choices) {
        if (!rawChoice || typeof rawChoice !== "object") continue;
        const choice = rawChoice as Record<string, unknown>;
        const reason = label(choice.finish_reason, 64);
        if (reason) this.stopReason = reason;
        const delta =
          choice.delta && typeof choice.delta === "object"
            ? (choice.delta as Record<string, unknown>)
            : undefined;
        if (hasText(delta?.reasoning_content)) this.reasoned = true;
        const choiceIndex = count(choice.index) ?? 0;
        for (const raw of asArray(delta?.tool_calls)) {
          const call = record(raw);
          if (!call) continue;
          const key = `${choiceIndex}:${count(call.index) ?? count(call.id) ?? this.tools.size}`;
          const name = label(record(call.function)?.name, 64);
          if (name || !this.tools.has(key)) {
            this.tools.set(key, name ?? this.tools.get(key) ?? "unknown");
          }
        }
        const hasContent =
          (typeof delta?.content === "string" && delta.content.length > 0) ||
          (typeof delta?.reasoning_content === "string" &&
            delta.reasoning_content.length > 0) ||
          (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) ||
          (typeof choice.text === "string" && choice.text.length > 0);
        if (hasContent) this.ttftMs ??= elapsedMs;
      }
    }
  }
}

/** Combines request metadata and a meter result into a storable record. */
export function buildRecord(
  meta: RequestMeta,
  meter: MeterResult,
): RequestRecord {
  const usage = meter.usage ?? emptyUsage();
  const tools = encodeTools(meter.toolCalls);
  const totalTokens =
    usage.totalTokens > 0
      ? usage.totalTokens
      : usage.inputTokens + usage.outputTokens;
  return {
    ts: Date.now(),
    requestId: meta.requestId,
    keyId: meta.keyId,
    keyName: meta.keyName,
    userId: meta.userId,
    upstream: meta.upstream,
    method: meta.method,
    path: meta.path,
    endpointKind: meta.endpointKind,
    model: meter.model ?? meta.model ?? null,
    client: meta.client,
    stream: meta.stream,
    status: meta.status,
    errorType: meta.errorType,
    stopReason: meter.stopReason ?? null,
    ms: Math.max(0, Math.round(meta.ms)),
    ttftMs:
      meter.ttftMs === undefined || meter.ttftMs === null
        ? null
        : Math.max(0, Math.round(meter.ttftMs)),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens,
    cachedTokens: usage.cachedTokens,
    tokensPerSec: usage.tokensPerSec ?? null,
    requestBytes: meta.requestBytes,
    responseBytes: meta.responseBytes ?? meter.responseBytes ?? 0,
    audioSeconds: meter.audioSeconds ?? null,
    authKind: meta.authKind,
    parentKeyId: meta.parentKeyId ?? null,
    effort: meta.effort ?? null,
    thinking: meta.thinking ?? (meter.reasoned ? "on" : null),
    messages: meta.messages ?? null,
    toolCalls: tools.count,
    toolNames: tools.names,
    reasoningTokens: meter.reasoningTokens ?? null,
    run: meta.run ?? null,
    capture: meta.capture ?? null,
    traceId: meta.traceId ?? null,
    spans: meta.spans,
    audio: meta.audio,
  };
}

/**
 * Logs the record, writes an Analytics Engine data point, and persists it in
 * the StatsStore Durable Object without delaying the response.
 */
export function recordRequest(
  env: Env,
  waitUntil: (promise: Promise<unknown>) => void,
  record: RequestRecord,
): void {
  console.log(
    JSON.stringify({
      event: "request",
      requestId: record.requestId,
      ts: record.ts,
      key: record.keyName,
      upstream: record.upstream,
      method: record.method,
      path: record.path,
      endpointKind: record.endpointKind,
      model: record.model,
      stream: record.stream,
      status: record.status,
      ms: record.ms,
      ttftMs: record.ttftMs,
      inputTokens: record.inputTokens,
      outputTokens: record.outputTokens,
      totalTokens: record.totalTokens,
      tokensPerSec: record.tokensPerSec,
      errorType: record.errorType,
      audioSeconds: record.audioSeconds,
    }),
  );
  try {
    env.ANALYTICS?.writeDataPoint({
      indexes: [record.keyId ?? "anonymous"],
      blobs: [
        record.keyName ?? "",
        record.upstream,
        record.method,
        record.path,
        record.endpointKind,
        record.model ?? "",
        record.client ?? "",
        record.errorType ?? "",
        record.authKind,
      ],
      doubles: [
        record.status,
        record.ms,
        record.ttftMs ?? -1,
        record.inputTokens,
        record.outputTokens,
        record.totalTokens,
        record.tokensPerSec ?? 0,
        record.requestBytes,
        record.responseBytes,
        record.audioSeconds ?? 0,
      ],
    });
  } catch (error) {
    console.error(
      JSON.stringify({ event: "analytics_failed", error: `${error}` }),
    );
  }
  if (!env.STATS) return;
  try {
    const stub = env.STATS.get(env.STATS.idFromName("global"));
    waitUntil(
      Promise.resolve(stub.record(record)).catch((error) => {
        console.error(
          JSON.stringify({ event: "stats_failed", error: `${error}` }),
        );
      }),
    );
  } catch (error) {
    console.error(JSON.stringify({ event: "stats_failed", error: `${error}` }));
  }
}
