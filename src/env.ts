import type { AuthStore, StatsStore } from "./worker";

export interface VpcBinding {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
}

export interface Env {
  /** Postgres (Neon) through Hyperdrive; holds everything but bodies and audio. */
  HYPERDRIVE: Hyperdrive;
  /** Old Durable Object storage, read only by the one-time import. */
  AUTH?: DurableObjectNamespace<AuthStore>;
  STATS?: DurableObjectNamespace<StatsStore>;
  /** Enables POST /api/admin/import while set. */
  IMPORT_TOKEN?: string;
  ANALYTICS?: AnalyticsEngineDataset;
  /** JSON array (or name-keyed object) of upstream llama.cpp servers. */
  UPSTREAMS?: string;
  RP_ID?: string;
  RP_ORIGIN?: string;
  SESSION_TTL_DAYS?: string;
  MAX_SHORT_LIVED_TTL_SECONDS?: string;
  /** Secret required to create the first account; setup is disabled without it. */
  SETUP_TOKEN?: string;
  /** VPC service bindings such as VPC_LAPTOP, plus optional secrets. */
  [binding: string]: unknown;
}

export interface UpstreamConfig {
  name: string;
  url: string;
  binding?: string;
  default?: boolean;
  audio?: boolean;
  /** Model id patterns; `*` matches any suffix/prefix. */
  models?: string[];
  headers?: Record<string, string>;
  /** Serves live transcription at /v1/audio/transcriptions/stream (WebSocket). */
  realtime?: boolean;
}

interface RawUpstream {
  name?: unknown;
  id?: unknown;
  url?: unknown;
  binding?: unknown;
  default?: unknown;
  audio?: unknown;
  realtime?: unknown;
  models?: unknown;
  headers?: unknown;
}

function normalizeUpstream(
  raw: RawUpstream,
  fallbackName: string | undefined,
): UpstreamConfig | undefined {
  const rawName =
    typeof raw.name === "string"
      ? raw.name
      : typeof raw.id === "string"
        ? raw.id
        : (fallbackName ?? "");
  const name = rawName.trim().toLowerCase();
  if (!name) return undefined;
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) {
    throw new Error(`Invalid upstream name: ${rawName}`);
  }
  if (typeof raw.url !== "string" || !raw.url.trim()) {
    throw new Error(`Upstream ${name} is missing url`);
  }
  let url = raw.url.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(url)) {
    throw new Error(`Unsupported upstream protocol for ${name}`);
  }
  try {
    url = new URL(url).toString().replace(/\/+$/, "");
  } catch {
    throw new Error(`Invalid upstream url for ${name}`);
  }
  const models = Array.isArray(raw.models)
    ? raw.models
        .filter((model): model is string => typeof model === "string")
        .map((model) => model.trim())
        .filter(Boolean)
    : undefined;
  let headers: Record<string, string> | undefined;
  if (
    raw.headers &&
    typeof raw.headers === "object" &&
    !Array.isArray(raw.headers)
  ) {
    const entries = Object.entries(raw.headers as Record<string, unknown>)
      .filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      )
      .map(([key, value]) => [key, value.trim()] as [string, string]);
    if (entries.length > 0) headers = Object.fromEntries(entries);
  }
  return {
    name,
    url,
    binding:
      typeof raw.binding === "string" && raw.binding.trim()
        ? raw.binding.trim()
        : undefined,
    audio: raw.audio === true,
    ...(raw.realtime === true ? { realtime: true } : {}),
    models,
    headers,
  };
}

/**
 * Parses the UPSTREAMS variable into validated upstream configs. The first
 * upstream is the default unless one is marked `default: true`.
 */
export function parseUpstreams(env: Env): UpstreamConfig[] {
  const raw = typeof env.UPSTREAMS === "string" ? env.UPSTREAMS.trim() : "";
  if (!raw) throw new Error("no valid upstreams configured");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("UPSTREAMS must be valid JSON (no valid upstreams)");
  }
  const entries: Array<[string | undefined, RawUpstream]> = Array.isArray(
    parsed,
  )
    ? parsed.map((item) => [undefined, (item ?? {}) as RawUpstream])
    : parsed && typeof parsed === "object"
      ? Object.entries(parsed as Record<string, RawUpstream>).map(
          ([key, item]) => [key, (item ?? {}) as RawUpstream],
        )
      : [];

  const upstreams: UpstreamConfig[] = [];
  const seen = new Set<string>();
  for (const [fallbackName, rawItem] of entries) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const upstream = normalizeUpstream(rawItem, fallbackName);
    if (!upstream) continue;
    if (seen.has(upstream.name)) {
      throw new Error(`Duplicate upstream name: ${upstream.name}`);
    }
    seen.add(upstream.name);
    upstreams.push({
      ...upstream,
      default: rawItem.default === true,
    });
  }
  if (upstreams.length === 0) {
    throw new Error("no valid upstreams configured");
  }
  const defaultIndex = Math.max(
    0,
    upstreams.findIndex((upstream) => upstream.default === true),
  );
  for (const [index, upstream] of upstreams.entries()) {
    upstream.default = index === defaultIndex;
  }
  return upstreams;
}

export function defaultUpstream(upstreams: UpstreamConfig[]): UpstreamConfig {
  const found = upstreams.find((upstream) => upstream.default);
  if (!found) throw new Error("No upstreams configured");
  return found;
}

export function findUpstream(
  upstreams: UpstreamConfig[],
  name: string,
): UpstreamConfig | undefined {
  const wanted = name.trim().toLowerCase();
  return upstreams.find((upstream) => upstream.name === wanted);
}
