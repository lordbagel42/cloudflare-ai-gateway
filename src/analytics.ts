import type { Env } from "./env";

/**
 * Per-request metadata only: counts, labels, timings, and token usage. Prompt
 * and completion content never reaches analytics or the stats store.
 */

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens: number;
  tokensPerSec?: number;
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
  model?: string | null;
  stopReason?: string | null;
  ttftMs?: number | null;
  audioSeconds?: number | null;
  responseBytes?: number;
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
  return undefined;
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
  if (Array.isArray(json.choices)) {
    for (const choice of json.choices) {
      if (!choice || typeof choice !== "object") continue;
      const reason = label(
        (choice as Record<string, unknown>).finish_reason,
        64,
      );
      if (reason) stopReason = reason;
    }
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
  };
}

/** Accumulates usage and TTFT from an SSE stream without buffering the body. */
export class StreamMeter {
  usage: Usage = emptyUsage();
  model?: string | null;
  stopReason?: string | null;
  ttftMs?: number;
  responseBytes = 0;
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
    return {
      usage: this.usage,
      model: this.model ?? null,
      stopReason: this.stopReason ?? null,
      ttftMs: this.ttftMs ?? null,
      responseBytes: this.responseBytes,
    };
  }

  private scanLine(line: string, elapsedMs: number): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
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
    const timings = absorbUsage(this.usage, json);
    if (timings) this.timings = timings;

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
