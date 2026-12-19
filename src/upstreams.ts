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
