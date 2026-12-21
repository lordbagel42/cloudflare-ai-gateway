import { HOST_NAME } from "./hosts";
import { HttpError } from "./http";
import { modelMatches } from "./upstreams";

/** Endpoint families a scoped key can be limited to. */
export const SCOPE_ENDPOINTS = [
  "chat",
  "completion",
  "responses",
  "embeddings",
  "systemone",
  "audio_transcription",
  "audio_translation",
  "audio_speech",
  "native",
] as const;
export type ScopeEndpoint = (typeof SCOPE_ENDPOINTS)[number];

export const BUDGET_PERIODS = [
  "hour",
  "day",
  "week",
  "month",
  "total",
] as const;
export type BudgetPeriod = (typeof BUDGET_PERIODS)[number];

/** Limits on what an API token may do. Every field is optional; absent means unrestricted. */
export interface TokenScope {
  /** Model ids or wildcard patterns such as "qwen3-*". */
  models?: string[];
  upstreams?: string[];
  endpoints?: ScopeEndpoint[];
  budget?: { tokens?: number; requests?: number; period: BudgetPeriod };
  /** Requests per minute. */
  rpm?: number;
  /** Ceiling applied to max_tokens / max_completion_tokens / max_output_tokens. */
  maxOutputTokens?: number;
  /** Client IPs or IPv4 CIDR ranges. */
  ips?: string[];
  /**
   * A grant rather than a limit: lets the key read logs, runs, traces, and
   * stats (the gw CLI and the MCP server). Off unless set.
   */
  observability?: boolean;
  /**
   * A grant: lets the key manage the gateway like the dashboard does, such as
   * API tokens and prices (gw tokens, gw prices). Includes observability.
   */
  admin?: boolean;
  /**
   * A grant: lets the key report system metrics (gw agent) as this host.
   */
  host?: string;
}

/** A scope plus the token that owns it, so budgets count the right traffic. */
export interface OwnedScope {
  keyId: string;
  scope: TokenScope;
}

function invalid(message: string): never {
  throw new HttpError(400, message, { code: "invalid_scope" });
}

function stringList(value: unknown, field: string, max = 64): string[] {
  if (!Array.isArray(value)) invalid(`scope.${field} must be an array`);
  const items = value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean);
  if (items.length !== value.length) {
    invalid(`scope.${field} must contain non-empty strings`);
  }
  if (items.length > max) invalid(`scope.${field} has too many entries`);
  if (items.some((item) => item.length > 200)) {
    invalid(`scope.${field} entries are too long`);
  }
  return [...new Set(items)];
}

function positiveInt(value: unknown, field: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0 || n > 1e12) {
    invalid(`scope.${field} must be a positive integer`);
  }
  return n;
}

/** Validates user input; returns null for "no restrictions". */
export function parseScope(input: unknown): TokenScope | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== "object" || Array.isArray(input)) {
    invalid("scope must be an object");
  }
  const raw = input as Record<string, unknown>;
  const scope: TokenScope = {};
  if (raw.models != null) scope.models = stringList(raw.models, "models");
  if (raw.upstreams != null) {
    scope.upstreams = stringList(raw.upstreams, "upstreams");
  }
  if (raw.endpoints != null) {
    const endpoints = stringList(raw.endpoints, "endpoints");
    for (const endpoint of endpoints) {
      if (!SCOPE_ENDPOINTS.includes(endpoint as ScopeEndpoint)) {
        invalid(`Unknown endpoint in scope: ${endpoint}`);
      }
    }
    scope.endpoints = endpoints as ScopeEndpoint[];
  }
  if (raw.budget != null) {
    if (typeof raw.budget !== "object" || Array.isArray(raw.budget)) {
      invalid("scope.budget must be an object");
    }
    const budget = raw.budget as Record<string, unknown>;
    const period = budget.period ?? "month";
    if (!BUDGET_PERIODS.includes(period as BudgetPeriod)) {
      invalid(
        `scope.budget.period must be one of ${BUDGET_PERIODS.join(", ")}`,
      );
    }
    const next: NonNullable<TokenScope["budget"]> = {
      period: period as BudgetPeriod,
    };
    if (budget.tokens != null) {
      next.tokens = positiveInt(budget.tokens, "budget.tokens");
    }
    if (budget.requests != null) {
      next.requests = positiveInt(budget.requests, "budget.requests");
    }
    if (next.tokens !== undefined || next.requests !== undefined) {
      scope.budget = next;
    }
  }
  if (raw.rpm != null) scope.rpm = positiveInt(raw.rpm, "rpm");
  if (raw.maxOutputTokens != null) {
    scope.maxOutputTokens = positiveInt(raw.maxOutputTokens, "maxOutputTokens");
  }
  if (raw.ips != null) {
    scope.ips = stringList(raw.ips, "ips");
    for (const ip of scope.ips) {
      if (!parseIpRule(ip)) invalid(`Invalid IP or CIDR in scope: ${ip}`);
    }
  }
  if (raw.observability != null) {
    if (typeof raw.observability !== "boolean") {
      invalid("scope.observability must be true or false");
    }
    if (raw.observability) scope.observability = true;
  }
  if (raw.admin != null) {
    if (typeof raw.admin !== "boolean") {
      invalid("scope.admin must be true or false");
    }
    if (raw.admin) scope.admin = true;
  }
  if (raw.host != null && raw.host !== "") {
    if (typeof raw.host !== "string" || !HOST_NAME.test(raw.host)) {
      invalid(
        "scope.host must be a host name of letters, digits, dots, dashes, or underscores",
      );
    }
    scope.host = raw.host;
  }
  return Object.keys(scope).length > 0 ? scope : null;
}

/**
 * True when the key may read logs. Unlike the limits, this grants access, so
 * a short-lived token needs it in its own scope and in its parent's.
 */
export function canObserve(scopes: OwnedScope[]): boolean {
  return (
    scopes.length > 0 &&
    scopes.every(({ scope }) => scope.observability === true || scope.admin)
  );
}

/** True when the key may manage tokens and prices; checked like canObserve. */
export function canAdminister(scopes: OwnedScope[]): boolean {
  return scopes.length > 0 && scopes.every(({ scope }) => scope.admin === true);
}

/**
 * The host this key may report metrics for. Every scope in a short-lived
 * token's chain must name the same host.
 */
export function reportingHost(scopes: OwnedScope[]): string | null {
  const host = scopes[0]?.scope.host;
  if (!host) return null;
  return scopes.every(({ scope }) => scope.host === host) ? host : null;
}

export function decodeScope(raw: string | null | undefined): TokenScope | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as TokenScope;
  } catch {
    // An unreadable scope fails closed: nothing matches an empty allow list.
    return { endpoints: [] };
  }
}

function ipv4(value: string): number | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    n = n * 256 + Number(part);
  }
  return n;
}

function parseIpRule(
  rule: string,
):
  | { kind: "v4"; base: number; bits: number }
  | { kind: "exact"; ip: string }
  | null {
  const [address = "", bitsText] = rule.split("/");
  const v4 = ipv4(address);
  if (v4 !== null) {
    const bits = bitsText === undefined ? 32 : Number(bitsText);
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) return null;
    return { kind: "v4", base: v4, bits };
  }
  if (bitsText === undefined && address.includes(":")) {
    return { kind: "exact", ip: address.toLowerCase() };
  }
  return null;
}

export function ipAllowed(rules: string[], ip: string | null): boolean {
  if (!ip) return false;
  const v4 = ipv4(ip);
  return rules.some((rule) => {
    const parsed = parseIpRule(rule);
    if (!parsed) return false;
    if (parsed.kind === "exact") return parsed.ip === ip.toLowerCase();
    if (v4 === null) return false;
    const mask = parsed.bits === 0 ? 0 : (~0 << (32 - parsed.bits)) >>> 0;
    return (v4 & mask) >>> 0 === (parsed.base & mask) >>> 0;
  });
}

function deny(message: string, code: string): never {
  throw new HttpError(403, message, { code });
}

/** Throws 403 when any scope forbids the request. */
export function assertScopes(
  scopes: OwnedScope[],
  request: {
    endpoint: ScopeEndpoint;
    model: string | null;
    upstream: string;
    ip: string | null;
  },
): void {
  for (const { scope } of scopes) {
    if (scope.ips && !ipAllowed(scope.ips, request.ip)) {
      deny(
        "This API key is not allowed from this IP address",
        "ip_not_allowed",
      );
    }
    if (scope.endpoints && !scope.endpoints.includes(request.endpoint)) {
      deny(
        `This API key cannot call ${request.endpoint} endpoints`,
        "endpoint_not_allowed",
      );
    }
    if (scope.upstreams && !scope.upstreams.includes(request.upstream)) {
      deny(
        `This API key cannot use upstream ${request.upstream}`,
        "upstream_not_allowed",
      );
    }
    if (scope.models) {
      const model = request.model;
      if (!model) {
        deny(
          "This API key is limited to specific models; name one in the request",
          "model_required",
        );
      }
      if (!scope.models.some((pattern) => modelMatches(pattern, model))) {
        deny(`This API key cannot use model ${model}`, "model_not_allowed");
      }
    }
  }
}

/** True when every scope would let this key see the model in /v1/models. */
export function modelVisible(
  scopes: OwnedScope[],
  model: string,
  upstream: string,
): boolean {
  return scopes.every(
    ({ scope }) =>
      (!scope.models || scope.models.some((p) => modelMatches(p, model))) &&
      (!scope.upstreams || scope.upstreams.includes(upstream)),
  );
}

const OUTPUT_FIELDS = [
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "n_predict",
] as const;

/**
 * Caps the output length fields in a JSON body; returns true when it changed
 * the body. A request without a limit gets the cap as its limit.
 */
export function clampOutput(
  scopes: OwnedScope[],
  body: Record<string, unknown>,
  primaryField: (typeof OUTPUT_FIELDS)[number],
): boolean {
  const caps = scopes
    .map(({ scope }) => scope.maxOutputTokens)
    .filter((cap): cap is number => cap !== undefined);
  if (caps.length === 0) return false;
  const cap = Math.min(...caps);
  let changed = false;
  let present = false;
  for (const field of OUTPUT_FIELDS) {
    const value = body[field];
    if (value === undefined || value === null) continue;
    present = true;
    if (typeof value !== "number" || value > cap || value < 0) {
      body[field] = cap;
      changed = true;
    }
  }
  if (!present) {
    body[primaryField] = cap;
    changed = true;
  }
  return changed;
}

/** Start of the current budget window. */
export function periodStart(period: BudgetPeriod, now = Date.now()): number {
  const date = new Date(now);
  switch (period) {
    case "hour":
      return now - (now % 3_600_000);
    case "day":
      return Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        date.getUTCDate(),
      );
    case "week": {
      const day = Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        date.getUTCDate(),
      );
      // Weeks start on Monday (UTC).
      return day - ((date.getUTCDay() + 6) % 7) * 86_400_000;
    }
    case "month":
      return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    case "total":
      return 0;
  }
}
