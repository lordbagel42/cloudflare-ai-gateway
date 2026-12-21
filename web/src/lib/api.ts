export interface User {
  id: string;
  email: string;
  createdAt: number;
}

export interface AuthStatus {
  needsSetup: boolean;
  authenticated: boolean;
  user?: User;
}

export interface TokenInfo {
  id: string;
  name: string;
  prefix: string;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
  kind: string;
  status: "active" | "expired" | "revoked";
  parentId: string | null;
  scope: TokenScope | null;
  /** Budget use in the current window, when the token has a budget. */
  usage?: { tokens: number; requests: number; since: number };
}

export interface TokenScope {
  models?: string[];
  upstreams?: string[];
  endpoints?: string[];
  budget?: {
    tokens?: number;
    requests?: number;
    period: "hour" | "day" | "week" | "month" | "total";
  };
  rpm?: number;
  maxOutputTokens?: number;
  ips?: string[];
  /** Grant: read logs, runs, traces, and stats (gw CLI, MCP). */
  observability?: boolean;
  /** Grant: manage API keys and prices (gw tokens, gw prices); includes observability. */
  admin?: boolean;
  /** Grant: report system metrics (gw agent) as this host. */
  host?: string;
}

export interface HostGpu {
  name: string;
  util: number | null;
  vramUsed: number | null;
  vramTotal: number | null;
  temp: number | null;
  power: number | null;
  powerLimit: number | null;
  fan: number | null;
}

export interface HostSample {
  ts: number;
  host: string;
  cpu: number | null;
  load1: number | null;
  cores: number | null;
  cpuTemp: number | null;
  memUsed: number | null;
  memTotal: number | null;
  swapUsed: number | null;
  swapTotal: number | null;
  diskUsed: number | null;
  diskTotal: number | null;
  netRx: number | null;
  netTx: number | null;
  uptime: number | null;
  os: string | null;
  agent: string | null;
  gpus: HostGpu[];
  procs: Array<{ name: string; rss: number }>;
}

export interface HostReport {
  host: string;
  online: boolean;
  latest: HostSample;
  samples: number;
  series: Record<string, Array<number | null>>;
}

export interface HostsResponse {
  range: string;
  bucketMs: number;
  times: number[];
  hosts: HostReport[];
}

export interface TokenCreated {
  token: string;
  tokenInfo: TokenInfo;
}

export interface ShortLivedCreated {
  token: string;
  expiresAt: number;
  tokenInfo: TokenInfo;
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

/** USD per million tokens. */
export interface Price {
  input: number;
  cached: number;
  output: number;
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
  /** "name:count,..." */
  toolNames: string | null;
  reasoningTokens: number | null;
  costUsd: number;
  runId: string | null;
  turn: number | null;
  truncated: boolean;
  traceId: string | null;
  /** Audio kept in R2; play or download from /api/logs/{id}/audio/{part}. */
  audio: StoredAudio[];
}

/** Everything the gateway captured for one request. */
export interface PayloadResponse {
  request: StatsRecent;
  requestHeaders: Record<string, string> | null;
  requestBody: string | null;
  responseBody: string | null;
  trace: TraceDetail | null;
}

export interface StoredAudio {
  part: string;
  key: string;
  contentType: string;
  bytes: number;
}

export type AttrValue = string | number | boolean | null;

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  requestId?: string | null;
  name: string;
  service: string;
  start: number;
  end: number;
  status: "ok" | "error" | "unset";
  statusMessage?: string | null;
  attributes: Record<string, AttrValue>;
  events: Array<{
    name: string;
    time: number;
    attributes?: Record<string, AttrValue>;
  }>;
}

export interface TraceDetail {
  traceId: string;
  start: number;
  durationMs: number;
  spans: Span[];
  requests: StatsRecent[];
}

export interface TraceSummary {
  traceId: string;
  start: number;
  durationMs: number;
  spans: number;
  errors: number;
  services: string[];
  root: string;
  requests: number;
  models: string[];
}

export interface TracesResponse {
  range: string;
  since: number;
  until: number;
  traces: TraceSummary[];
}

export interface RunRow {
  runId: string;
  name: string | null;
  title: string | null;
  session: string | null;
  parentSession: string | null;
  keyName: string | null;
  client: string | null;
  models: string[];
  startedAt: number;
  lastAt: number;
  durationMs: number;
  modelMs: number;
  steps: number;
  turns: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  errors: number;
  costUsd: number;
  status: "active" | "idle";
}

export interface RunsResponse {
  range: string;
  since: number;
  until: number;
  bucketMs: number;
  summary: {
    runs: number;
    active: number;
    steps: number;
    toolCalls: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    errors: number;
    costUsd: number;
    avgSteps: number;
    avgDurationMs: number;
  };
  series: Array<{
    t: number;
    runs: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
  }>;
  clients: { keys: string[]; runs: number[][] };
  facets: { keys: string[] };
  runs: RunRow[];
}

export interface RunToolCall {
  id: string | null;
  name: string;
  arguments: string;
  result: string | null;
}

export interface RunMessage {
  role: string;
  content: string;
  reasoning?: string;
  toolCallId?: string;
  toolCalls?: RunToolCall[];
}

export interface RunStep extends StatsRecent {
  input: RunMessage[];
  output: {
    content: string;
    reasoning: string;
    toolCalls: RunToolCall[];
  } | null;
  rawResponse: string | null;
}

export interface RunDetail {
  run: RunRow;
  parentRunId: string | null;
  children: RunRow[];
  system: string | null;
  tools: Array<{ name: string; description: string | null }>;
  params: Record<string, unknown>;
  steps: RunStep[];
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
  prices: Record<string, Price>;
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

export interface UpstreamHealth {
  ok: boolean;
  status: number;
  latencyMs: number;
  body?: string;
  error?: string;
}

export interface UpstreamStatus {
  name: string;
  url: string;
  binding?: string;
  bindingConfigured: boolean;
  default?: boolean;
  audio?: boolean;
  discoveredModels: string[];
  models: string[];
  health: UpstreamHealth;
  discoveryError?: string;
}

export interface Passkey {
  id: string;
  credentialId: string;
  name: string;
  transports: string[];
  createdAt: number;
  lastUsedAt: number | null;
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code = "error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function api<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const response = await fetch(path, {
    ...options,
    headers,
    credentials: "include",
  });
  if (response.status === 204) return undefined as T;
  let payload: unknown;
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("json")) {
    try {
      payload = await response.json();
    } catch {
      payload = undefined;
    }
  } else {
    const text = await response.text();
    payload = text ? { error: { message: text } } : undefined;
  }
  if (!response.ok) {
    const error = (payload as { error?: { message?: string; code?: string } })
      ?.error;
    throw new ApiError(
      response.status,
      error?.message ?? `Request failed (${response.status})`,
      error?.code ?? "error",
    );
  }
  return payload as T;
}

export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  if (Math.abs(value) >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  }
  if (Math.abs(value) >= 10_000) {
    return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}k`;
  }
  return Math.round(value).toLocaleString("en-US");
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

export function formatMs(value: number | null | undefined): string {
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(value) ||
    value <= 0
  ) {
    return "—";
  }
  if (value >= 1000) return `${(value / 1000).toFixed(2)}s`;
  return `${Math.round(value)}ms`;
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "$0";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  if (value < 100) return `$${value.toFixed(2)}`;
  return `$${Math.round(value).toLocaleString("en-US")}`;
}

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  if (value >= 1024 ** 4) return `${(value / 1024 ** 4).toFixed(1)} TB`;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${Math.round(value)} B`;
}

export function formatRelative(timestamp: number | null | undefined): string {
  if (!timestamp) return "—";
  const diff = Date.now() - timestamp;
  const abs = Math.abs(diff);
  const future = diff < 0;
  const suffix = future ? "from now" : "ago";
  if (abs < 45_000) return future ? "in a moment" : "just now";
  if (abs < 3_600_000) {
    const minutes = Math.round(abs / 60_000);
    return `${minutes}m ${suffix}`;
  }
  if (abs < 86_400_000) {
    const hours = Math.round(abs / 3_600_000);
    return `${hours}h ${suffix}`;
  }
  const days = Math.round(abs / 86_400_000);
  return `${days}d ${suffix}`;
}

export function formatDate(timestamp: number | null | undefined): string {
  if (!timestamp) return "—";
  return new Date(timestamp).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatClock(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatAxisTime(timestamp: number, bucketMs: number): string {
  const date = new Date(timestamp);
  if (bucketMs >= 86_400_000) {
    return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
  return date.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export interface LiveSlot {
  id: number;
  nCtx: number;
  processing: boolean;
  contextTokens: number;
  promptTokens: number;
  cachedTokens: number;
  decoded: number;
  speculative: boolean;
}

export interface LiveTarget {
  upstream: string;
  model: string | null;
  ok: boolean;
  error?: string;
  state?: string;
  /** llamacpp:* samples without the prefix. */
  metrics?: Record<string, number>;
  slots?: LiveSlot[];
}

export interface LiveResponse {
  at: number;
  targets: LiveTarget[];
}
