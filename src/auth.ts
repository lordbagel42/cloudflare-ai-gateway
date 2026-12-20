import {
  base64UrlDecode,
  base64UrlEncode,
  isSecureRequest,
  parseCookies,
  randomBytes,
  randomId,
  randomToken,
  serializeCookie,
  sha256Hex,
  timingSafeEqual,
} from "./crypto";
import {
  clearLoginFailures,
  createSession,
  deleteSession,
  getSessionUser,
  getTokenByHash,
  insertToken,
  loginAttemptCount,
  recordLoginFailure,
  type TokenRow,
  touchToken,
  type UserRow,
} from "./db";
import type { Env } from "./env";
import { HttpError } from "./http";
import { decodeScope, type OwnedScope, type TokenScope } from "./scope";

const encoder = new TextEncoder();
export const SESSION_COOKIE = "gw_session";
// Workers caps PBKDF2 at 100,000 iterations; higher counts throw NotSupportedError.
const PASSWORD_ITERATIONS = 100_000;
const SESSION_TTL_DAYS = 30;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function validateEmail(email: string): string {
  const normalized = normalizeEmail(email);
  if (
    normalized.length < 3 ||
    normalized.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)
  ) {
    throw new HttpError(400, "Enter a valid email address", {
      code: "invalid_email",
    });
  }
  return normalized;
}

export function validatePassword(password: string): string {
  if (typeof password !== "string" || password.length < 8) {
    throw new HttpError(400, "Password must be at least 8 characters", {
      code: "weak_password",
    });
  }
  if (password.length > 256) {
    throw new HttpError(400, "Password is too long", {
      code: "invalid_password",
    });
  }
  return password;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations: PASSWORD_ITERATIONS,
    },
    key,
    256,
  );
  return `pbkdf2-sha256$${PASSWORD_ITERATIONS}$${base64UrlEncode(salt)}$${base64UrlEncode(new Uint8Array(bits))}`;
}

export async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") return false;
  const iterations = Number(parts[1]);
  const saltPart = parts[2];
  const hashPart = parts[3];
  if (
    !Number.isInteger(iterations) ||
    iterations < 10_000 ||
    iterations > 2_000_000 ||
    !saltPart ||
    !hashPart
  ) {
    return false;
  }
  try {
    const salt = base64UrlDecode(saltPart);
    const expected = base64UrlDecode(hashPart);
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(password),
      "PBKDF2",
      false,
      ["deriveBits"],
    );
    const bits = await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        hash: "SHA-256",
        salt,
        iterations,
      },
      key,
      expected.length * 8,
    );
    return timingSafeEqual(new Uint8Array(bits), expected);
  } catch {
    return false;
  }
}

export function sessionTtlMs(env: Env): number {
  const days = Number(env.SESSION_TTL_DAYS ?? SESSION_TTL_DAYS);
  const safeDays = Number.isFinite(days) && days > 0 ? days : SESSION_TTL_DAYS;
  return safeDays * 24 * 60 * 60 * 1000;
}

export interface SessionAuth {
  user: UserRow;
  sessionId: string;
}

export async function createUserSession(
  env: Env,
  request: Request,
  userId: string,
): Promise<{ token: string; expiresAt: number }> {
  const now = Date.now();
  const token = randomToken(32);
  const sessionId = await sha256Hex(token);
  const expiresAt = now + sessionTtlMs(env);
  await createSession(env, {
    id: sessionId,
    userId,
    createdAt: now,
    expiresAt,
    userAgent: request.headers.get("user-agent")?.slice(0, 256) ?? null,
  });
  return { token, expiresAt };
}

export function sessionCookieHeader(
  request: Request,
  token: string,
  expiresAt: number,
): string {
  return serializeCookie(SESSION_COOKIE, token, {
    expires: new Date(expiresAt),
    maxAge: Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)),
    httpOnly: true,
    secure: isSecureRequest(request),
    sameSite: "Lax",
    path: "/",
  });
}

export function clearSessionCookieHeader(request: Request): string {
  return serializeCookie(SESSION_COOKIE, "", {
    maxAge: 0,
    expires: new Date(0),
    httpOnly: true,
    secure: isSecureRequest(request),
    sameSite: "Lax",
    path: "/",
  });
}

export async function getSessionAuth(
  env: Env,
  request: Request,
): Promise<SessionAuth | undefined> {
  const token = parseCookies(request.headers.get("cookie"))[SESSION_COOKIE];
  if (!token) return undefined;
  const sessionId = await sha256Hex(token);
  const user = await getSessionUser(env, sessionId, Date.now());
  if (!user) return undefined;
  return { user, sessionId };
}

export async function logoutSession(env: Env, request: Request): Promise<void> {
  const token = parseCookies(request.headers.get("cookie"))[SESSION_COOKIE];
  if (!token) return;
  await deleteSession(env, await sha256Hex(token));
}

export function assertSameOrigin(request: Request): void {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;
  const origin = request.headers.get("origin");
  if (!origin) return;
  let requestOrigin: string;
  try {
    requestOrigin = new URL(request.url).origin;
  } catch {
    throw new HttpError(400, "Invalid request origin");
  }
  if (origin !== requestOrigin) {
    throw new HttpError(403, "Cross-origin request rejected", {
      code: "origin_mismatch",
    });
  }
}

export function extractApiKey(headers: Headers): string | undefined {
  const apiKey = headers.get("x-api-key")?.trim();
  if (apiKey) return apiKey;
  const authorization = headers.get("authorization");
  const match = authorization?.match(/^Bearer\s+(.+)$/i);
  if (match?.[1]?.trim()) return match[1].trim();
  // Browsers cannot set headers on a WebSocket, so they offer the key as a
  // subprotocol, as OpenAI's Realtime API does.
  if (headers.get("upgrade")?.toLowerCase() === "websocket") {
    const offered = headers.get("sec-websocket-protocol") ?? "";
    for (const protocol of offered.split(",")) {
      const value = protocol.trim();
      if (value.startsWith("gw-key.")) return value.slice(7) || undefined;
    }
  }
  return undefined;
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
}

export function tokenStatus(
  row: Pick<TokenRow, "expires_at" | "revoked_at">,
  now = Date.now(),
): "active" | "expired" | "revoked" {
  if (row.revoked_at !== null && row.revoked_at !== undefined) return "revoked";
  if (row.expires_at !== null && row.expires_at <= now) return "expired";
  return "active";
}

export function tokenInfo(row: TokenRow): TokenInfo {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
    kind: row.kind,
    status: tokenStatus(row),
    parentId: row.parent_id,
    scope: decodeScope(row.scope),
  };
}

export async function createApiToken(
  env: Env,
  userId: string,
  options: {
    name: string;
    expiresAt?: number | null;
    kind?: string;
    parentId?: string | null;
    scope?: TokenScope | null;
  },
): Promise<{ token: string; row: TokenRow; info: TokenInfo }> {
  const raw = `gw_${randomToken(32)}`;
  const now = Date.now();
  const row: TokenRow = {
    id: randomId("tok"),
    user_id: userId,
    name: options.name,
    prefix: raw.slice(0, 11),
    hash: await sha256Hex(raw),
    created_at: now,
    expires_at: options.expiresAt ?? null,
    revoked_at: null,
    last_used_at: null,
    kind: options.kind ?? "standard",
    parent_id: options.parentId ?? null,
    scope: options.scope ? JSON.stringify(options.scope) : null,
  };
  await insertToken(env, row);
  return { token: raw, row, info: tokenInfo(row) };
}

export interface ApiKeyAuth {
  token: TokenRow;
  userId: string;
  /** This token's scope and the scope of the token that minted it. */
  scopes: OwnedScope[];
}

export async function getApiKeyAuth(
  env: Env,
  request: Request,
): Promise<ApiKeyAuth | undefined> {
  const presented = extractApiKey(request.headers);
  if (!presented) return undefined;
  const row = await getTokenByHash(env, await sha256Hex(presented));
  if (!row) return undefined;
  if (tokenStatus(row) !== "active") return undefined;
  // A short-lived token minted by another token stops working as soon as its
  // parent is revoked, expires, or is deleted.
  if (
    row.parent_id &&
    (!row.parent_found ||
      tokenStatus({
        expires_at: row.parent_expires_at,
        revoked_at: row.parent_revoked_at,
      }) !== "active")
  ) {
    return undefined;
  }
  const now = Date.now();
  if (!row.last_used_at || now - row.last_used_at > 60_000) {
    await touchToken(env, row.id, now);
    row.last_used_at = now;
  }
  const scopes: OwnedScope[] = [];
  const own = decodeScope(row.scope);
  if (own) scopes.push({ keyId: row.id, scope: own });
  // The parent stays in the chain even when unrestricted, so grants such as
  // observability need the parent's say-so too.
  if (row.parent_id) {
    scopes.push({
      keyId: row.parent_id,
      scope: decodeScope(row.parent_scope) ?? {},
    });
  }
  return { token: row, userId: row.user_id, scopes };
}

export async function checkLoginRateLimit(
  env: Env,
  request: Request,
  email: string,
): Promise<void> {
  const key = `${clientIpFromRequest(request)}:${normalizeEmail(email)}`;
  const attempts = await loginAttemptCount(env, key, Date.now());
  if (attempts >= LOGIN_MAX_ATTEMPTS) {
    throw new HttpError(
      429,
      "Too many login attempts. Try again in a few minutes.",
      { code: "login_rate_limited" },
    );
  }
}

export async function recordFailedLogin(
  env: Env,
  request: Request,
  email: string,
): Promise<void> {
  const key = `${clientIpFromRequest(request)}:${normalizeEmail(email)}`;
  await recordLoginFailure(env, key, Date.now(), LOGIN_WINDOW_MS);
}

export async function clearFailedLogins(
  env: Env,
  request: Request,
  email: string,
): Promise<void> {
  const key = `${clientIpFromRequest(request)}:${normalizeEmail(email)}`;
  await clearLoginFailures(env, key);
}

function clientIpFromRequest(request: Request): string {
  return (
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown"
  );
}

/** True when the presented setup token matches the SETUP_TOKEN secret. */
export async function setupTokenMatches(
  env: Env,
  presented: string | undefined,
): Promise<boolean> {
  const expected = env.SETUP_TOKEN;
  if (!expected || !presented) return false;
  const [a, b] = await Promise.all([sha256Hex(presented), sha256Hex(expected)]);
  return timingSafeEqual(encoder.encode(a), encoder.encode(b));
}

export function shortLivedMaxTtlSeconds(env: Env): number {
  const configured = Number(env.MAX_SHORT_LIVED_TTL_SECONDS ?? 86_400);
  if (!Number.isFinite(configured) || configured <= 0) return 86_400;
  return Math.min(Math.floor(configured), 30 * 24 * 60 * 60);
}
