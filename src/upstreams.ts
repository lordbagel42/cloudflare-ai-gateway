import {
  defaultUpstream,
  type Env,
  findUpstream,
  parseUpstreams,
  type UpstreamConfig,
} from "./env";
import { HttpError } from "./http";

interface UpstreamBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

interface DiscoveryCacheEntry {
  at: number;
  models: string[];
  error?: string;
}

interface HealthCacheEntry {
  at: number;
  value: UpstreamHealth;
}

export interface UpstreamHealth {
  ok: boolean;
  status: number;
  latencyMs: number;
  body?: string;
  error?: string;
}

export interface UpstreamStatus extends Omit<UpstreamConfig, "headers"> {
  headerNames?: string[];
  bindingConfigured: boolean;
  discoveredModels: string[];
  models: string[];
  health: UpstreamHealth;
  discoveryError?: string;
}

const DISCOVERY_TTL_MS = 30_000;
const HEALTH_TTL_MS = 5_000;
const discoveryCache = new Map<string, DiscoveryCacheEntry>();
const healthCache = new Map<string, HealthCacheEntry>();
let upstreamConfigCache:
  | { raw: string; upstreams: UpstreamConfig[] }
  | undefined;

export function getUpstreams(env: Env): UpstreamConfig[] {
  const raw = typeof env.UPSTREAMS === "string" ? env.UPSTREAMS : "";
  if (upstreamConfigCache?.raw === raw) return upstreamConfigCache.upstreams;
  try {
    const upstreams = parseUpstreams(env);
    upstreamConfigCache = { raw, upstreams };
    return upstreams;
  } catch (error) {
    throw new HttpError(
      503,
      error instanceof Error ? error.message : "Upstreams are not configured",
      { code: "upstreams_unconfigured" },
    );
  }
}

function bindingFor(
  env: Env,
  upstream: UpstreamConfig,
): UpstreamBinding | undefined {
  if (!upstream.binding) return undefined;
  const candidate = env[upstream.binding];
  if (
    candidate &&
    typeof candidate === "object" &&
    typeof (candidate as UpstreamBinding).fetch === "function"
  ) {
    return candidate as UpstreamBinding;
  }
  return undefined;
}

export async function fetchUpstream(
  env: Env,
  upstream: UpstreamConfig,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const target = `${upstream.url}${path.startsWith("/") ? path : `/${path}`}`;
  const headers = new Headers(init.headers);
  if (upstream.headers) {
    for (const [name, value] of Object.entries(upstream.headers)) {
      if (!headers.has(name)) headers.set(name, value);
    }
  }
  const requestInit: RequestInit = { ...init, headers };
  if (upstream.binding) {
    // Fail closed: an upstream configured for a VPC binding is never fetched
    // over the public network, even when the binding is missing.
    const binding = bindingFor(env, upstream);
    if (!binding) {
      throw new Error(`VPC binding ${upstream.binding} is not configured`);
    }
    return binding.fetch(target, requestInit);
  }
  return fetch(target, requestInit);
}

export function modelMatches(pattern: string, model: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return pattern === model;
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`).test(model);
}

function modelOwnedBy(upstream: UpstreamConfig, model: string): boolean {
  return (
    upstream.models?.some((pattern) => modelMatches(pattern, model)) ?? false
  );
}

async function fetchWithTimeout(
  env: Env,
  upstream: UpstreamConfig,
  path: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchUpstream(env, upstream, path, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverModels(
  env: Env,
  upstream: UpstreamConfig,
  options: { force?: boolean } = {},
): Promise<{ models: string[]; error?: string }> {
  const cacheKey = `${upstream.name}:${upstream.url}`;
  const cached = discoveryCache.get(cacheKey);
  const now = Date.now();
  if (!options.force && cached && now - cached.at < DISCOVERY_TTL_MS) {
    return { models: cached.models, error: cached.error };
  }
  try {
    const response = await fetchWithTimeout(
      env,
      upstream,
      "/v1/models",
      { headers: { accept: "application/json" } },
      3_000,
    );
    if (!response.ok) {
      throw new Error(`upstream /v1/models returned ${response.status}`);
    }
    const payload = (await response.json()) as { data?: unknown };
    const models = Array.isArray(payload.data)
      ? payload.data
          .map((entry) =>
            entry && typeof entry === "object"
              ? (entry as { id?: unknown }).id
              : undefined,
          )
          .filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    const entry = { at: now, models };
    discoveryCache.set(cacheKey, entry);
    return { models };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Keep the last known model list so a temporarily unreachable host still
    // owns its models (and surfaces a 502) instead of silently falling back.
    const models = cached?.models ?? [];
    discoveryCache.set(cacheKey, { at: now, models, error: message });
    return { models, error: message };
  }
}

export interface ResolvedUpstream {
  upstream: UpstreamConfig;
  matchedBy: "explicit" | "discovered" | "audio" | "default" | "requested";
}

export async function resolveUpstream(
  env: Env,
  options: {
    model?: string | null;
    upstreamName?: string | null;
    audio?: boolean;
  },
): Promise<ResolvedUpstream> {
  const upstreams = getUpstreams(env);
  if (options.upstreamName) {
    const requested = findUpstream(upstreams, options.upstreamName);
    if (!requested) {
      throw new HttpError(404, `Unknown upstream: ${options.upstreamName}`, {
        code: "upstream_not_found",
      });
    }
    return { upstream: requested, matchedBy: "requested" };
  }
  const model = options.model?.trim();
  if (model) {
    for (const upstream of upstreams) {
      if (modelOwnedBy(upstream, model)) {
        return { upstream, matchedBy: "explicit" };
      }
    }
    const discoveries = await Promise.all(
      upstreams.map(async (upstream) => ({
        upstream,
        result: await discoverModels(env, upstream),
      })),
    );
    for (const { upstream, result } of discoveries) {
      if (result.models.includes(model)) {
        return { upstream, matchedBy: "discovered" };
      }
    }
  }
  if (options.audio) {
    const audioUpstream = upstreams.find((upstream) => upstream.audio);
    if (audioUpstream) return { upstream: audioUpstream, matchedBy: "audio" };
  }
  return { upstream: defaultUpstream(upstreams), matchedBy: "default" };
}

export interface ModelEntry {
  id: string;
  object: "model";
  created: number;
  owned_by: string;
  upstream: string;
}

export async function listAllModels(env: Env): Promise<{
  object: "list";
  data: ModelEntry[];
}> {
  const upstreams = getUpstreams(env);
  const discoveries = await Promise.all(
    upstreams.map(async (upstream) => ({
      upstream,
      result: await discoverModels(env, upstream),
    })),
  );
  const seen = new Set<string>();
  const data: ModelEntry[] = [];
  const created = 0;
  for (const { upstream, result } of discoveries) {
    const ids = new Set<string>(result.models);
    for (const configured of upstream.models ?? []) {
      if (!configured.includes("*")) ids.add(configured);
    }
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      data.push({
        id,
        object: "model",
        created,
        owned_by: upstream.name,
        upstream: upstream.name,
      });
    }
  }
  return { object: "list", data };
}

export async function checkUpstreamHealth(
  env: Env,
  upstream: UpstreamConfig,
  options: { force?: boolean } = {},
): Promise<UpstreamHealth> {
  const cacheKey = `${upstream.name}:${upstream.url}`;
  const cached = healthCache.get(cacheKey);
  const now = Date.now();
  if (!options.force && cached && now - cached.at < HEALTH_TTL_MS) {
    return cached.value;
  }
  const started = performance.now();
  let health: UpstreamHealth;
  try {
    const response = await fetchWithTimeout(
      env,
      upstream,
      "/health",
      { headers: { accept: "application/json, text/plain" } },
      3_000,
    );
    let body = "";
    try {
      body = (await response.text()).slice(0, 500);
    } catch {
      body = "";
    }
    health = {
      ok: response.ok,
      status: response.status,
      latencyMs: Math.round(performance.now() - started),
      body: body || undefined,
    };
  } catch (error) {
    health = {
      ok: false,
      status: 0,
      latencyMs: Math.round(performance.now() - started),
      error: error instanceof Error ? error.message : String(error),
    };
  }
  healthCache.set(cacheKey, { at: now, value: health });
  return health;
}

export async function getUpstreamsStatus(env: Env): Promise<{
  upstreams: UpstreamStatus[];
}> {
  const upstreams = getUpstreams(env);
  const statuses = await Promise.all(
    upstreams.map(async (upstream): Promise<UpstreamStatus> => {
      const [health, discovery] = await Promise.all([
        checkUpstreamHealth(env, upstream),
        discoverModels(env, upstream),
      ]);
      const models = [
        ...new Set([...discovery.models, ...(upstream.models ?? [])]),
      ];
      // Header names only: upstream credentials never leave the Worker.
      const { headers, ...config } = upstream;
      return {
        ...config,
        ...(headers ? { headerNames: Object.keys(headers) } : {}),
        bindingConfigured: Boolean(bindingFor(env, upstream)),
        discoveredModels: discovery.models,
        models,
        health,
        discoveryError: discovery.error,
      };
    }),
  );
  return { upstreams: statuses };
}

/** Counters and gauges from llama.cpp's /metrics, keyed without the prefix. */
export type LiveMetrics = Record<string, number>;

export interface LiveSlot {
  id: number;
  nCtx: number;
  processing: boolean;
  /** Tokens held in this slot's context: prompt plus generated so far. */
  contextTokens: number;
  promptTokens: number;
  cachedTokens: number;
  decoded: number;
  speculative: boolean;
}

export interface LiveTarget {
  upstream: string;
  /** The router model, or null for a single-model server. */
  model: string | null;
  ok: boolean;
  error?: string;
  /** Router models that are not loaded are listed but never woken. */
  state?: string;
  metrics?: LiveMetrics;
  slots?: LiveSlot[];
}

const LIVE_TTL_MS = 1_500;
let liveCache: { at: number; value: Promise<LiveTarget[]> } | undefined;

/** Parses unlabeled llamacpp:* samples from Prometheus text. */
export function parseLlamaMetrics(text: string): LiveMetrics {
  const metrics: LiveMetrics = {};
  for (const line of text.split("\n")) {
    if (!line.startsWith("llamacpp:")) continue;
    const match = /^llamacpp:([a-z0-9_]+) (\S+)$/.exec(line.trim());
    if (!match?.[1]) continue;
    const value = Number(match[2]);
    if (Number.isFinite(value)) metrics[match[1]] = value;
  }
  return metrics;
}

function parseSlots(raw: unknown): LiveSlot[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    const slot = (entry ?? {}) as Record<string, unknown>;
    const num = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) ? value : 0;
    const next = Array.isArray(slot.next_token)
      ? ((slot.next_token[0] ?? {}) as Record<string, unknown>)
      : {};
    const processing = slot.is_processing === true;
    const promptTokens = num(slot.n_prompt_tokens);
    const decoded = processing ? num(next.n_decoded) : 0;
    return {
      id: num(slot.id),
      nCtx: num(slot.n_ctx),
      processing,
      contextTokens: promptTokens + decoded,
      promptTokens,
      cachedTokens: num(slot.n_prompt_tokens_cache),
      decoded,
      speculative: slot.speculative === true,
    };
  });
}

async function liveTargets(
  env: Env,
  upstream: UpstreamConfig,
): Promise<LiveTarget[]> {
  // A llama.cpp router lists each model with its load state; a single-model
  // server has no status, so one unscoped target covers it.
  let routed: Array<{ id: string; state: string }> = [];
  try {
    const response = await fetchWithTimeout(
      env,
      upstream,
      "/v1/models",
      { headers: { accept: "application/json" } },
      2_500,
    );
    const payload = (await response.json()) as { data?: unknown };
    if (Array.isArray(payload.data)) {
      for (const entry of payload.data as Array<Record<string, unknown>>) {
        const status = entry?.status as { value?: unknown } | undefined;
        if (
          typeof entry?.id === "string" &&
          typeof status?.value === "string"
        ) {
          routed.push({ id: entry.id, state: status.value });
        }
      }
    }
  } catch (error) {
    return [
      {
        upstream: upstream.name,
        model: null,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      },
    ];
  }
  if (routed.length === 0) routed = [{ id: "", state: "loaded" }];
  return Promise.all(
    routed.map(async ({ id, state }): Promise<LiveTarget> => {
      const target: LiveTarget = {
        upstream: upstream.name,
        model: id || null,
        ok: false,
        ...(id ? { state } : {}),
      };
      if (state !== "loaded") return { ...target, ok: true };
      const query = id ? `?model=${encodeURIComponent(id)}` : "";
      try {
        const [metrics, slots] = await Promise.all([
          fetchWithTimeout(env, upstream, `/metrics${query}`, {}, 2_500),
          fetchWithTimeout(
            env,
            upstream,
            `/slots${query}`,
            { headers: { accept: "application/json" } },
            2_500,
          ),
        ]);
        if (metrics.status === 404 || metrics.status === 501) {
          // Not a llama.cpp server, or started without --metrics.
          return { ...target, ok: true, state: "no metrics" };
        }
        return {
          ...target,
          ok: metrics.ok,
          error: metrics.ok ? undefined : `/metrics returned ${metrics.status}`,
          metrics: metrics.ok ? parseLlamaMetrics(await metrics.text()) : {},
          slots: slots.ok ? parseSlots(await slots.json()) : [],
        };
      } catch (error) {
        return {
          ...target,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );
}

/** Live llama.cpp counters and slot state from every upstream. */
export async function getLiveMetrics(env: Env): Promise<{
  at: number;
  targets: LiveTarget[];
}> {
  const now = Date.now();
  if (!liveCache || now - liveCache.at > LIVE_TTL_MS) {
    liveCache = {
      at: now,
      value: Promise.all(
        getUpstreams(env).map((upstream) => liveTargets(env, upstream)),
      ).then((lists) => lists.flat()),
    };
  }
  return { at: liveCache.at, targets: await liveCache.value };
}
