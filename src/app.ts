import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { Elysia } from "elysia";
import { clearAudio, readAudio } from "./audio";
import {
  assertSameOrigin,
  checkLoginRateLimit,
  clearFailedLogins,
  clearSessionCookieHeader,
  createApiToken,
  createUserSession,
  extractApiKey,
  getApiKeyAuth,
  getSessionAuth,
  hashPassword,
  logoutSession,
  recordFailedLogin,
  type SessionAuth,
  secretMatches,
  sessionCookieHeader,
  shortLivedMaxTtlSeconds,
  tokenInfo,
  validateEmail,
  validatePassword,
  verifyPassword,
} from "./auth";
import {
  bindRequestContext,
  getRequestContext,
  waitUntilForRequest,
} from "./context";
import { randomId } from "./crypto";
import {
  countUsers,
  createFirstUser,
  deleteOtherSessions,
  deletePasskey,
  deleteToken,
  getTokenById,
  getUserByEmail,
  listPasskeys,
  listTokens,
  type UserRow,
  updateToken,
  updateUserPassword,
} from "./db";
import { scalarHtml } from "./docs";
import type { Env } from "./env";
import { defaultUpstream } from "./env";
import { collectHosts, insertSample, parseSample } from "./hosts";
import { HttpError, jsonResponse, readJsonObject, stringField } from "./http";
import { importBatch } from "./legacy";
import { handleMcp } from "./mcp";
import { openApiSpec } from "./openapi";
import {
  passkeyAuthenticationOptions,
  passkeyRegistrationOptions,
  publicPasskey,
  verifyPasskeyAuthentication,
  verifyPasskeyRegistration,
} from "./passkeys";
import { sqlExec } from "./pg";
import {
  type InferenceKind,
  type ProxyAuth,
  type ProxyContext,
  proxyJsonInference,
  proxyModels,
  proxyMultipartAudio,
  proxyNative,
  proxyTranscriptionStream,
  recordRejected,
} from "./proxy";
import { collectPayload, collectRun, collectRuns } from "./runs";
import {
  canAdminister,
  canObserve,
  ipAllowed,
  modelVisible,
  parseScope,
  periodStart,
  reportingHost,
} from "./scope";
import { bodyReader, collectLogs, collectStats } from "./stats";
import { bodies, getPrices, keyUsage, resetStats, setPrices } from "./store";
import { spansFromOtlp, traceOf } from "./trace";
import { collectTrace, collectTraces, insertSpans } from "./traces";
import {
  checkUpstreamHealth,
  getLiveMetrics,
  getUpstreams,
  getUpstreamsStatus,
  listAllModels,
} from "./upstreams";

interface RouteContext {
  request: Request;
  params: Record<string, string>;
}

type RouteHandler = (context: RouteContext) => Promise<Response> | Response;

function appEnv(request: Request): Env {
  return getRequestContext(request).env;
}

function proxyContext(env: Env, request: Request): ProxyContext {
  const { ctx } = getRequestContext(request);
  return {
    env,
    waitUntil: (promise) => {
      const safe = promise.catch((error) => {
        console.error(
          JSON.stringify({ event: "background_failed", error: `${error}` }),
        );
      });
      try {
        ctx.waitUntil(safe);
      } catch {
        void safe;
      }
    },
  };
}

function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) {
    const type =
      error.status === 401
        ? "authentication_error"
        : error.status === 403
          ? "permission_error"
          : error.status === 429
            ? "rate_limit_error"
            : error.status >= 500
              ? "server_error"
              : "invalid_request_error";
    return jsonResponse(
      { error: { message: error.message, type, code: error.code } },
      error.status,
      { "access-control-allow-origin": "*", ...error.headers },
    );
  }
  console.error(
    JSON.stringify({ event: "unhandled_error", error: `${error}` }),
  );
  return jsonResponse(
    {
      error: {
        message: "Internal server error",
        type: "server_error",
        code: "internal_error",
      },
    },
    500,
  );
}

function publicUser(user: UserRow) {
  return { id: user.id, email: user.email, createdAt: user.created_at };
}

async function requireSession(
  env: Env,
  request: Request,
): Promise<SessionAuth> {
  assertSameOrigin(request);
  const session = await getSessionAuth(env, request);
  if (!session) {
    throw new HttpError(401, "Not authenticated", { code: "unauthorized" });
  }
  return session;
}

/**
 * Read access to analytics: a dashboard session, or an API key granted
 * scope.observability (the gw CLI, the MCP server, and agents).
 */
/** Decodes an ID from the path; malformed escapes are a 400, not a 500. */
function pathId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "Invalid ID in path", { code: "invalid_id" });
  }
}

function assertIpAllowed(scopes: ProxyAuth["scopes"], request: Request) {
  const ip = request.headers.get("cf-connecting-ip");
  for (const { scope } of scopes) {
    if (scope.ips && !ipAllowed(scope.ips, ip)) {
      throw new HttpError(
        403,
        "This API key is not allowed from this IP address",
        { code: "ip_not_allowed" },
      );
    }
  }
}

async function requireObserver(env: Env, request: Request): Promise<void> {
  if (extractApiKey(request.headers)) {
    const auth = await getApiKeyAuth(env, request);
    if (!auth) {
      throw new HttpError(401, "Invalid or missing API key", {
        code: "invalid_api_key",
      });
    }
    if (!canObserve(auth.scopes)) {
      throw new HttpError(
        403,
        "This API key cannot read logs; grant it observability access",
        { code: "observability_not_allowed" },
      );
    }
    assertIpAllowed(auth.scopes, request);
    return;
  }
  await requireSession(env, request);
}

/**
 * Management access to tokens and prices: a dashboard session, or an API key
 * granted scope.admin (gw tokens, gw prices). Returns the acting user.
 */
async function requireAdmin(env: Env, request: Request): Promise<string> {
  if (extractApiKey(request.headers)) {
    const auth = await getApiKeyAuth(env, request);
    if (!auth) {
      throw new HttpError(401, "Invalid or missing API key", {
        code: "invalid_api_key",
      });
    }
    if (!canAdminister(auth.scopes)) {
      throw new HttpError(
        403,
        "This API key cannot manage the gateway; grant it admin access",
        { code: "admin_not_allowed" },
      );
    }
    assertIpAllowed(auth.scopes, request);
    return auth.userId;
  }
  return (await requireSession(env, request)).user.id;
}

async function requireProxyAuth(
  env: Env,
  request: Request,
): Promise<ProxyAuth> {
  const trace = traceOf(request);
  const auth = trace
    ? await trace.span("auth", () => getApiKeyAuth(env, request))
    : await getApiKeyAuth(env, request);
  if (!auth) {
    throw new HttpError(401, "Invalid or missing API key", {
      code: "invalid_api_key",
    });
  }
  const proxyAuth: ProxyAuth = {
    tokenId: auth.token.id,
    tokenName: auth.token.name,
    userId: auth.userId,
    parentId: auth.token.parent_id,
    scopes: auth.scopes,
  };
  if (trace) trace.auth = proxyAuth;
  return proxyAuth;
}

function requestedUpstreamName(request: Request): string | null {
  const header = request.headers.get("x-gateway-upstream")?.trim();
  if (header) return header;
  const query = new URL(request.url).searchParams.get("upstream")?.trim();
  return query || null;
}

async function handleJsonInference(
  env: Env,
  request: Request,
  gatewayPath: string,
  kind: InferenceKind,
): Promise<Response> {
  const auth = await requireProxyAuth(env, request);
  return proxyJsonInference(
    proxyContext(env, request),
    auth,
    request,
    gatewayPath,
    kind,
    { upstreamName: requestedUpstreamName(request) },
  );
}

async function handleMultipartAudio(
  env: Env,
  request: Request,
  gatewayPath: string,
  kind: InferenceKind,
): Promise<Response> {
  const auth = await requireProxyAuth(env, request);
  return proxyMultipartAudio(
    proxyContext(env, request),
    auth,
    request,
    gatewayPath,
    kind,
    { upstreamName: requestedUpstreamName(request) },
  );
}

const app = new Elysia({ name: "gateway", precompile: true });

/**
 * Registers a bare Elysia route. Keeping routes hook-free lets Elysia use its
 * inline handler path instead of runtime `new Function`, which workerd blocks.
 */
function add(
  method: "get" | "post" | "put" | "patch" | "delete" | "all",
  path: string,
  handler: RouteHandler,
): void {
  const wrapped = async (context: RouteContext) => {
    try {
      return await handler(context);
    } catch (error) {
      const response = errorResponse(error);
      // Refusals of a known key are logged and traced like served requests.
      // Anonymous 401s and rate-limit 429s are not, so they cannot be used to
      // fill storage.
      const trace = traceOf(context.request);
      if (
        error instanceof HttpError &&
        trace?.auth &&
        error.code !== "rate_limited"
      ) {
        const { env, ctx } = getRequestContext(context.request);
        const traceId = recordRejected(
          env,
          (promise) => ctx.waitUntil(promise),
          context.request,
          error,
        );
        if (traceId) response.headers.set("x-gateway-trace-id", traceId);
      }
      return response;
    }
  };
  (
    app[method] as (
      route: string,
      hook: { parse: "none" },
      fn: typeof wrapped,
    ) => unknown
  )(path, { parse: "none" }, wrapped);
}

// System
add("get", "/healthz", () =>
  jsonResponse({ ok: true, service: "ai-gateway", time: Date.now() }),
);
add("get", "/health", async ({ request }) => {
  const env = appEnv(request);
  // With a token, /health is a normal passthrough that can target any host.
  const auth = await getApiKeyAuth(env, request);
  if (auth) {
    return proxyNative(
      proxyContext(env, request),
      {
        tokenId: auth.token.id,
        tokenName: auth.token.name,
        userId: auth.userId,
        // Health probes are harmless and unrecorded, so scopes do not apply.
        scopes: [],
      },
      request,
      { record: false },
    );
  }
  // Without one, answer from the cached probe of the default host only, so
  // anonymous callers cannot pick a host, enumerate names, or flood a machine.
  const health = await checkUpstreamHealth(
    env,
    defaultUpstream(getUpstreams(env)),
  );
  const ok = health.ok;
  return jsonResponse(
    ok ? { status: "ok" } : { status: "unavailable" },
    ok ? 200 : 503,
    {
      "cache-control": "no-store",
    },
  );
});
add(
  "get",
  "/docs",
  () =>
    new Response(scalarHtml(), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=300",
      },
    }),
);
add("get", "/openapi.json", () =>
  jsonResponse(openApiSpec, 200, { "cache-control": "public, max-age=300" }),
);

// Auth
add("get", "/api/auth/status", async ({ request }) => {
  const env = appEnv(request);
  const setupRequired = (await countUsers(env)) === 0;
  const session = await getSessionAuth(env, request);
  return jsonResponse({
    needsSetup: setupRequired,
    authenticated: Boolean(session),
    ...(session ? { user: publicUser(session.user) } : {}),
  });
});
add("post", "/api/auth/setup", async ({ request }) => {
  const env = appEnv(request);
  const body = await readJsonObject(request);
  if (
    !(await secretMatches(env.SETUP_TOKEN, stringField(body, "setupToken")))
  ) {
    throw new HttpError(
      403,
      env.SETUP_TOKEN
        ? "Invalid setup token"
        : "Setup is disabled until the SETUP_TOKEN secret is set",
      { code: "invalid_setup_token" },
    );
  }
  const email = validateEmail(
    stringField(body, "email", { required: true }) ?? "",
  );
  const password = validatePassword(
    stringField(body, "password", { required: true }) ?? "",
  );
  if ((await countUsers(env)) > 0) {
    throw new HttpError(409, "Setup has already been completed", {
      code: "setup_complete",
    });
  }
  const user: UserRow = {
    id: randomId("usr"),
    email,
    password_hash: await hashPassword(password),
    created_at: Date.now(),
  };
  const created = await createFirstUser(env, user);
  if (!created) {
    throw new HttpError(409, "Setup has already been completed", {
      code: "setup_complete",
    });
  }
  const session = await createUserSession(env, request, user.id);
  return jsonResponse({ user: publicUser(user) }, 201, {
    "set-cookie": sessionCookieHeader(
      request,
      session.token,
      session.expiresAt,
    ),
  });
});
add("post", "/api/auth/login", async ({ request }) => {
  const env = appEnv(request);
  const body = await readJsonObject(request);
  const email = validateEmail(
    stringField(body, "email", { required: true }) ?? "",
  );
  const password =
    stringField(body, "password", { required: true, maxLength: 256 }) ?? "";
  await checkLoginRateLimit(env, request, email);
  const user = await getUserByEmail(env, email);
  const valid = user
    ? await verifyPassword(password, user.password_hash)
    : false;
  if (!user || !valid) {
    await recordFailedLogin(env, request, email);
    throw new HttpError(401, "Invalid email or password", {
      code: "invalid_credentials",
    });
  }
  await clearFailedLogins(env, request, email);
  const session = await createUserSession(env, request, user.id);
  return jsonResponse({ user: publicUser(user) }, 200, {
    "set-cookie": sessionCookieHeader(
      request,
      session.token,
      session.expiresAt,
    ),
  });
});
add("post", "/api/auth/logout", async ({ request }) => {
  const env = appEnv(request);
  assertSameOrigin(request);
  await logoutSession(env, request);
  return new Response(null, {
    status: 204,
    headers: { "set-cookie": clearSessionCookieHeader(request) },
  });
});
add("get", "/api/auth/me", async ({ request }) => {
  const env = appEnv(request);
  const session = await requireSession(env, request);
  return jsonResponse({ user: publicUser(session.user) });
});
add("post", "/api/auth/password", async ({ request }) => {
  const env = appEnv(request);
  const session = await requireSession(env, request);
  const body = await readJsonObject(request);
  const currentPassword =
    stringField(body, "currentPassword", { required: true }) ?? "";
  const newPassword = validatePassword(
    stringField(body, "newPassword", { required: true }) ?? "",
  );
  if (!(await verifyPassword(currentPassword, session.user.password_hash))) {
    throw new HttpError(400, "Current password is incorrect", {
      code: "invalid_password",
    });
  }
  await updateUserPassword(
    env,
    session.user.id,
    await hashPassword(newPassword),
  );
  await deleteOtherSessions(env, session.user.id, session.sessionId);
  return jsonResponse({ ok: true });
});

// Passkeys
add("get", "/api/auth/passkeys", async ({ request }) => {
  const env = appEnv(request);
  const session = await requireSession(env, request);
  const passkeys = await listPasskeys(env, session.user.id);
  return jsonResponse({ passkeys: passkeys.map(publicPasskey) });
});
add("post", "/api/auth/passkeys/register/options", async ({ request }) => {
  const env = appEnv(request);
  const session = await requireSession(env, request);
  return jsonResponse(
    await passkeyRegistrationOptions(env, request, session.user),
  );
});
add("post", "/api/auth/passkeys/register/verify", async ({ request }) => {
  const env = appEnv(request);
  const session = await requireSession(env, request);
  const body = await readJsonObject(request);
  const challengeId =
    stringField(body, "challengeId", { required: true }) ?? "";
  const response = body.response;
  if (!response || typeof response !== "object") {
    throw new HttpError(400, "Passkey response is required", {
      code: "invalid_field",
    });
  }
  const name = typeof body.name === "string" ? body.name : undefined;
  const passkey = await verifyPasskeyRegistration(env, request, session.user, {
    challengeId,
    response: response as RegistrationResponseJSON,
    name,
  });
  return jsonResponse({ passkey }, 201);
});
add("post", "/api/auth/passkeys/login/options", async ({ request }) => {
  const env = appEnv(request);
  const body = await readJsonObject(request);
  const email =
    typeof body.email === "string" && body.email.trim()
      ? body.email.trim()
      : undefined;
  return jsonResponse(await passkeyAuthenticationOptions(env, request, email));
});
add("post", "/api/auth/passkeys/login/verify", async ({ request }) => {
  const env = appEnv(request);
  const body = await readJsonObject(request);
  const challengeId =
    stringField(body, "challengeId", { required: true }) ?? "";
  const response = body.response;
  if (!response || typeof response !== "object") {
    throw new HttpError(400, "Passkey response is required", {
      code: "invalid_field",
    });
  }
  const user = await verifyPasskeyAuthentication(env, request, {
    challengeId,
    response: response as AuthenticationResponseJSON,
  });
  const session = await createUserSession(env, request, user.id);
  return jsonResponse({ user: publicUser(user) }, 200, {
    "set-cookie": sessionCookieHeader(
      request,
      session.token,
      session.expiresAt,
    ),
  });
});
add("delete", "/api/auth/passkeys/:id", async ({ request, params }) => {
  const env = appEnv(request);
  const session = await requireSession(env, request);
  await deletePasskey(env, params.id ?? "", session.user.id);
  return new Response(null, { status: 204 });
});

// Tokens
add("get", "/api/tokens", async ({ request }) => {
  const env = appEnv(request);
  await requireAdmin(env, request);
  const rows = await listTokens(env);
  const tokens = rows.map(tokenInfo);
  // Budget usage for the current window of each budgeted token.
  const budgeted = tokens.flatMap((token) =>
    token.scope?.budget
      ? [{ keyId: token.id, since: periodStart(token.scope.budget.period) }]
      : [],
  );
  const usage = await keyUsage(env, budgeted);
  return jsonResponse({
    tokens: tokens.map((token) => {
      const used = usage[token.id];
      const since = budgeted.find((b) => b.keyId === token.id)?.since;
      return used && since !== undefined
        ? { ...token, usage: { ...used, since } }
        : token;
    }),
  });
});
add("post", "/api/tokens", async ({ request }) => {
  const env = appEnv(request);
  const userId = await requireAdmin(env, request);
  const body = await readJsonObject(request);
  const name =
    stringField(body, "name", { required: true, maxLength: 64 }) ?? "";
  let expiresAt: number | null = null;
  if (body.expiresInSeconds !== undefined && body.expiresInSeconds !== null) {
    const seconds = Number(body.expiresInSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new HttpError(400, "expiresInSeconds must be a positive number", {
        code: "invalid_field",
      });
    }
    expiresAt = Date.now() + Math.min(seconds, 10 * 365 * 86_400) * 1000;
  }
  const created = await createApiToken(env, userId, {
    name,
    expiresAt,
    kind: "standard",
    scope: parseScope(body.scope),
  });
  return jsonResponse({ token: created.token, tokenInfo: created.info }, 201);
});
add("patch", "/api/tokens/:id", async ({ request, params }) => {
  const env = appEnv(request);
  await requireAdmin(env, request);
  const body = await readJsonObject(request);
  const fields: Parameters<typeof updateToken>[2] = {};
  const name = stringField(body, "name", { maxLength: 64 });
  if (name !== undefined) fields.name = name;
  if (typeof body.revoked === "boolean") {
    fields.revoked_at = body.revoked ? Date.now() : null;
  }
  if ("scope" in body) {
    const scope = parseScope(body.scope);
    fields.scope = scope ? JSON.stringify(scope) : null;
  }
  if ("expiresAt" in body) {
    const value = body.expiresAt;
    if (value === null) {
      fields.expires_at = null;
    } else if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      value > 0
    ) {
      fields.expires_at = Math.floor(value);
    } else {
      throw new HttpError(400, "expiresAt must be a timestamp in ms or null", {
        code: "invalid_field",
      });
    }
  }
  if (Object.keys(fields).length === 0) {
    throw new HttpError(
      400,
      "Provide name, revoked, scope, or expiresAt to update",
      { code: "invalid_field" },
    );
  }
  if (fields.expires_at !== undefined) {
    const current = await getTokenById(env, params.id ?? "");
    // A short-lived token never outlives the token that minted it.
    if (current?.parent_id) {
      throw new HttpError(400, "Short-lived token expiry cannot be changed", {
        code: "invalid_field",
      });
    }
  }
  const row = await updateToken(env, params.id ?? "", fields);
  if (!row) {
    throw new HttpError(404, "Token not found", { code: "token_not_found" });
  }
  return jsonResponse({ token: tokenInfo(row) });
});
add("delete", "/api/tokens/:id", async ({ request, params }) => {
  const env = appEnv(request);
  await requireAdmin(env, request);
  const deleted = await deleteToken(env, params.id ?? "");
  if (!deleted) {
    throw new HttpError(404, "Token not found", { code: "token_not_found" });
  }
  return new Response(null, { status: 204 });
});
add("post", "/api/tokens/short-lived", async ({ request }) => {
  const env = appEnv(request);
  const body = await readJsonObject(request);
  let userId: string | null = null;
  let parent: { id: string; expiresAt: number | null } | null = null;
  const session = await getSessionAuth(env, request);
  if (session) {
    assertSameOrigin(request);
    userId = session.user.id;
  } else {
    const apiAuth = await getApiKeyAuth(env, request);
    if (!apiAuth) {
      throw new HttpError(401, "Authentication required", {
        code: "unauthorized",
      });
    }
    if (apiAuth.token.kind === "short_lived") {
      throw new HttpError(
        403,
        "Short-lived tokens cannot mint further tokens",
        { code: "short_lived_token" },
      );
    }
    userId = apiAuth.userId;
    parent = { id: apiAuth.token.id, expiresAt: apiAuth.token.expires_at };
  }
  const name = stringField(body, "name", { maxLength: 64 }) ?? "Short-lived";
  let ttlSeconds = 3600;
  if (body.ttlSeconds !== undefined && body.ttlSeconds !== null) {
    const parsed = Number(body.ttlSeconds);
    if (!Number.isFinite(parsed) || parsed < 30) {
      throw new HttpError(400, "ttlSeconds must be at least 30", {
        code: "invalid_field",
      });
    }
    ttlSeconds = Math.min(Math.floor(parsed), shortLivedMaxTtlSeconds(env));
  } else {
    ttlSeconds = Math.min(ttlSeconds, shortLivedMaxTtlSeconds(env));
  }
  // A minted token never outlives the token that minted it.
  const expiresAt = Math.min(
    Date.now() + ttlSeconds * 1000,
    parent?.expiresAt ?? Number.POSITIVE_INFINITY,
  );
  const created = await createApiToken(env, userId, {
    name,
    expiresAt,
    kind: "short_lived",
    parentId: parent?.id ?? null,
    scope: parseScope(body.scope),
  });
  return jsonResponse(
    {
      token: created.token,
      expiresAt,
      tokenInfo: created.info,
    },
    201,
  );
});

// Analytics and upstreams
add("get", "/api/stats", async ({ request }) => {
  const env = appEnv(request);
  await requireObserver(env, request);
  const params = new URL(request.url).searchParams;
  const limitRaw = Number(params.get("limit"));
  const result = await collectStats(sqlExec(env), {
    range: params.get("range") ?? undefined,
    keyId: params.get("keyId") || undefined,
    model: params.get("model") || undefined,
    limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
    tzOffset: Number(params.get("tz")) || 0,
  });
  return jsonResponse(result);
});
add("get", "/api/logs", async ({ request }) => {
  const env = appEnv(request);
  await requireObserver(env, request);
  const params = new URL(request.url).searchParams;
  const text = (name: string) => params.get(name) || undefined;
  return jsonResponse(
    await collectLogs(sqlExec(env), {
      range: text("range"),
      q: text("q"),
      status: text("status"),
      model: text("model"),
      upstream: text("upstream"),
      key: text("key"),
      endpoint: text("endpoint"),
      stream: text("stream"),
      minMs: Number(params.get("minMs")) || undefined,
      limit: Number(params.get("limit")) || undefined,
    }),
  );
});
add("get", "/api/logs/*", async ({ request }) => {
  const env = appEnv(request);
  await requireObserver(env, request);
  const rest = new URL(request.url).pathname.slice("/api/logs/".length);
  // /api/logs/{id}/audio/{part} streams audio stored in R2.
  const [rawId = "", audioSegment, part] = rest.split("/");
  const id = pathId(rawId);
  const exec = sqlExec(env);
  const payload = await collectPayload(exec, bodyReader(bodies(env)), id);
  if (!payload) throw new HttpError(404, "Request not found");
  const result = { ...payload, trace: await collectTrace(exec, id) };
  if (audioSegment === "audio") {
    const stored = result.request.audio.find(
      (item) => item.part === (part || "request"),
    );
    const response = stored ? await readAudio(env, stored.key) : null;
    if (!response) {
      throw new HttpError(404, "No stored audio for this request part", {
        code: "audio_not_found",
      });
    }
    return response;
  }
  return jsonResponse(result);
});
add("get", "/api/runs", async ({ request }) => {
  const env = appEnv(request);
  await requireObserver(env, request);
  const params = new URL(request.url).searchParams;
  return jsonResponse(
    await collectRuns(sqlExec(env), {
      range: params.get("range") || undefined,
      q: params.get("q") || undefined,
      key: params.get("key") || undefined,
      limit: Number(params.get("limit")) || undefined,
    }),
  );
});
add("get", "/api/runs/*", async ({ request }) => {
  const env = appEnv(request);
  await requireObserver(env, request);
  const id = pathId(new URL(request.url).pathname.slice("/api/runs/".length));
  const result = await collectRun(sqlExec(env), bodyReader(bodies(env)), id);
  if (!result) throw new HttpError(404, "Run not found");
  return jsonResponse(result);
});
add("get", "/api/traces", async ({ request }) => {
  const env = appEnv(request);
  await requireObserver(env, request);
  const params = new URL(request.url).searchParams;
  return jsonResponse(
    await collectTraces(sqlExec(env), {
      range: params.get("range") || undefined,
      q: params.get("q") || undefined,
      service: params.get("service") || undefined,
      errors: params.get("errors") === "true",
      minMs: Number(params.get("minMs")) || undefined,
      limit: Number(params.get("limit")) || undefined,
    }),
  );
});
add("get", "/api/traces/*", async ({ request }) => {
  const env = appEnv(request);
  await requireObserver(env, request);
  const id = pathId(new URL(request.url).pathname.slice("/api/traces/".length));
  const result = await collectTrace(sqlExec(env), id);
  if (!result) throw new HttpError(404, "Trace not found");
  return jsonResponse(result);
});
add("delete", "/api/stats", async ({ request }) => {
  const env = appEnv(request);
  await requireSession(env, request);
  assertSameOrigin(request);
  const removed = await resetStats(env);
  waitUntilForRequest(request, clearAudio(env));
  return jsonResponse({ removed });
});
// One-time copy of the old Durable Object storage into Postgres and R2.
// Call repeatedly with the returned cursor until it is null.
add("post", "/api/admin/import", async ({ request }) => {
  const env = appEnv(request);
  if (
    !(await secretMatches(
      env.IMPORT_TOKEN,
      request.headers.get("x-import-token"),
    ))
  ) {
    throw new HttpError(403, "Import is disabled or the token is wrong");
  }
  const cursor = new URL(request.url).searchParams.get("cursor");
  return jsonResponse(await importBatch(env, cursor));
});
add("get", "/api/prices", async ({ request }) => {
  const env = appEnv(request);
  await requireAdmin(env, request);
  return jsonResponse({ prices: await getPrices(env) });
});
add("put", "/api/prices", async ({ request }) => {
  const env = appEnv(request);
  await requireAdmin(env, request);
  assertSameOrigin(request);
  const body = await readJsonObject(request);
  const input = body.prices;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "prices must be an object keyed by model", {
      code: "invalid_field",
    });
  }
  const prices: Record<
    string,
    { input: number; cached: number; output: number }
  > = {};
  for (const [model, raw] of Object.entries(input as Record<string, unknown>)) {
    const entry = (raw ?? {}) as Record<string, unknown>;
    const rate = (field: string) => {
      const value = Number(entry[field] ?? 0);
      if (!Number.isFinite(value) || value < 0 || value > 1_000_000) {
        throw new HttpError(400, `Invalid ${field} price for ${model}`, {
          code: "invalid_field",
        });
      }
      return value;
    };
    if (!model || model.length > 200) continue;
    prices[model] = {
      input: rate("input"),
      cached: rate("cached"),
      output: rate("output"),
    };
  }
  return jsonResponse({ prices: await setPrices(env, prices) });
});
add("get", "/api/upstreams", async ({ request }) => {
  const env = appEnv(request);
  await requireObserver(env, request);
  return jsonResponse(await getUpstreamsStatus(env));
});
// System metrics: `gw agent` on each model host pushes a sample about every
// 30 seconds with a key whose scope names that host.
add("post", "/api/hosts", async ({ request }) => {
  const env = appEnv(request);
  const auth = await getApiKeyAuth(env, request);
  if (!auth) {
    throw new HttpError(401, "Invalid or missing API key", {
      code: "invalid_api_key",
    });
  }
  const host = reportingHost(auth.scopes);
  if (!host) {
    throw new HttpError(
      403,
      "This API key cannot report host metrics; set scope.host on it",
      { code: "host_not_allowed" },
    );
  }
  assertIpAllowed(auth.scopes, request);
  const sample = parseSample(host, await readJsonObject(request));
  const stored = await insertSample(sqlExec(env), sample);
  return jsonResponse({ host, stored });
});
add("get", "/api/hosts", async ({ request }) => {
  const env = appEnv(request);
  await requireObserver(env, request);
  const params = new URL(request.url).searchParams;
  return jsonResponse(
    await collectHosts(sqlExec(env), {
      range: params.get("range") || undefined,
      host: params.get("host") || undefined,
    }),
  );
});
add("get", "/api/live", async ({ request }) => {
  const env = appEnv(request);
  await requireObserver(env, request);
  return jsonResponse(await getLiveMetrics(env));
});

// MCP server for debugging agents. Tools call the read routes above with
// the caller's own credentials.
add("post", "/mcp", async ({ request }) => {
  const env = appEnv(request);
  await requireObserver(env, request);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      },
      400,
    );
  }
  const { ctx } = getRequestContext(request);
  const headers = new Headers();
  for (const name of ["authorization", "x-api-key", "cookie"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return handleMcp(body, (path) => {
    const inner = new Request(new URL(path, request.url), { headers });
    bindRequestContext(inner, env, ctx);
    return Promise.resolve(app.fetch(inner));
  });
});
add("get", "/mcp", () =>
  jsonResponse(
    { error: { message: "Use POST; this server does not stream" } },
    405,
    {
      allow: "POST",
    },
  ),
);

// OpenTelemetry: clients send their own spans (OTLP/HTTP, JSON encoding).
// A client that also sends traceparent on its model calls gets one trace
// holding its spans and the gateway's.
add("post", "/v1/traces", async ({ request }) => {
  const env = appEnv(request);
  const auth = await requireProxyAuth(env, request);
  assertIpAllowed(auth.scopes, request);
  const type = request.headers.get("content-type") ?? "";
  if (!type.includes("json")) {
    throw new HttpError(
      415,
      "Send OTLP traces with the JSON encoding (OTEL_EXPORTER_OTLP_PROTOCOL=http/json)",
      { code: "unsupported_media_type" },
    );
  }
  // Counted while reading, since a chunked body has no content-length.
  const limit = 8 * 1024 * 1024;
  const tooLarge = () =>
    new HttpError(413, "Trace batch is too large", {
      code: "payload_too_large",
    });
  if (Number(request.headers.get("content-length") ?? 0) > limit) {
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  }
  let body: unknown;
  try {
    body = JSON.parse(await new Blob(chunks).text());
  } catch {
    throw new HttpError(400, "Body must be OTLP JSON");
  }
  const spans = spansFromOtlp(body);
  if (spans.length > 0) {
    await insertSpans(sqlExec(env), spans);
  }
  return jsonResponse({ partialSuccess: {} });
});

// Models
add("get", "/v1/models", async ({ request }) => {
  const env = appEnv(request);
  const auth = await requireProxyAuth(env, request);
  return proxyModels(proxyContext(env, request), auth, request);
});
add("get", "/v1/models/*", async ({ request }) => {
  const env = appEnv(request);
  const auth = await requireProxyAuth(env, request);
  const pathname = new URL(request.url).pathname;
  let id: string;
  try {
    id = decodeURIComponent(pathname.slice("/v1/models/".length)).trim();
  } catch {
    throw new HttpError(400, "Invalid model id", { code: "invalid_model" });
  }
  if (!id) {
    throw new HttpError(400, "Model id is required", {
      code: "invalid_model",
    });
  }
  const list = await listAllModels(env);
  const found = list.data.find((model) => model.id === id);
  if (!found || !modelVisible(auth.scopes, found.id, found.upstream)) {
    throw new HttpError(404, `Model not found: ${id}`, {
      code: "model_not_found",
    });
  }
  return jsonResponse(found);
});

// OpenAI-compatible inference
add("post", "/v1/chat/completions", ({ request }) =>
  handleJsonInference(appEnv(request), request, "/v1/chat/completions", "chat"),
);
add("post", "/v1/completions", ({ request }) =>
  handleJsonInference(
    appEnv(request),
    request,
    "/v1/completions",
    "completion",
  ),
);
add("post", "/v1/responses", ({ request }) =>
  handleJsonInference(appEnv(request), request, "/v1/responses", "responses"),
);
add("post", "/v1/embeddings", ({ request }) =>
  handleJsonInference(appEnv(request), request, "/v1/embeddings", "embeddings"),
);
// llama.cpp router endpoint used by decision models (text, audio, and image files).
add("post", "/v1/systemone", ({ request }) =>
  handleJsonInference(appEnv(request), request, "/v1/systemone", "systemone"),
);
add("post", "/v1/audio/speech", ({ request }) =>
  handleJsonInference(
    appEnv(request),
    request,
    "/v1/audio/speech",
    "audio_speech",
  ),
);
// Live transcription: a WebSocket of 16 kHz PCM16 audio in, JSON partials out.
add("get", "/v1/audio/transcriptions/stream", async ({ request }) => {
  const env = appEnv(request);
  const auth = await requireProxyAuth(env, request);
  return proxyTranscriptionStream(proxyContext(env, request), auth, request);
});
add("post", "/v1/audio/transcriptions", ({ request }) =>
  handleMultipartAudio(
    appEnv(request),
    request,
    "/v1/audio/transcriptions",
    "audio_transcription",
  ),
);
add("post", "/v1/audio/translations", ({ request }) =>
  handleMultipartAudio(
    appEnv(request),
    request,
    "/v1/audio/translations",
    "audio_translation",
  ),
);

// Native llama.cpp passthrough
const NATIVE_ROOT_PATHS = [
  "/props",
  "/slots",
  "/slots/*",
  "/metrics",
  "/tokenize",
  "/detokenize",
  "/embedding",
  "/embeddings",
  "/completion",
  "/infill",
  "/rerank",
  "/inference",
  "/load",
  "/v1/stream",
];

for (const path of NATIVE_ROOT_PATHS) {
  add("all", path, async ({ request }) => {
    const env = appEnv(request);
    const auth = await requireProxyAuth(env, request);
    return proxyNative(proxyContext(env, request), auth, request);
  });
}

add("all", "/upstreams/*", async ({ request }) => {
  const env = appEnv(request);
  const auth = await requireProxyAuth(env, request);
  const url = new URL(request.url);
  const rest = url.pathname.slice("/upstreams/".length);
  const slash = rest.indexOf("/");
  let upstreamName: string;
  try {
    upstreamName = decodeURIComponent(
      slash === -1 ? rest : rest.slice(0, slash),
    );
  } catch {
    throw new HttpError(400, "Invalid upstream name", {
      code: "invalid_upstream",
    });
  }
  if (!upstreamName) {
    throw new HttpError(400, "Upstream name is required", {
      code: "invalid_upstream",
    });
  }
  const subPath = slash === -1 ? "/" : rest.slice(slash);
  const params = new URLSearchParams(url.search);
  params.delete("upstream");
  const suffix = params.toString() ? `?${params.toString()}` : "";
  return proxyNative(proxyContext(env, request), auth, request, {
    upstreamName,
    pathOverride: `${subPath}${suffix}`,
  });
});

export { app };
