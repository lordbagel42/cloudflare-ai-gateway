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
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  avgTtftMs: number;
  p50TtftMs: number;
  p95TtftMs: number;
  avgTokensPerSec: number;
  requestBytes: number;
  responseBytes: number;
  audioSeconds: number;
}

export interface StatsPoint {
  t: number;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  avgMs: number;
  avgTtftMs: number | null;
}

export interface StatsGroup {
  key: string;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  avgMs: number;
  avgTtftMs: number | null;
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
  tokensPerSec: number | null;
  requestBytes: number;
  responseBytes: number;
  audioSeconds: number | null;
  authKind: string;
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
  statuses: Array<{ status: number; count: number }>;
  recent: StatsRecent[];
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

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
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
