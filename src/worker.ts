import { app } from "./app";
import { bindRequestContext } from "./context";
import type { Env } from "./env";
import { startTrace } from "./trace";

export { AuthStore, StatsStore } from "./store";

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers":
    "Authorization, Content-Type, X-API-Key, X-Gateway-Upstream, Traceparent, Tracestate, X-Session-Id",
  "access-control-max-age": "86400",
};

const PROXY_PATHS = new Set([
  "/props",
  "/slots",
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
]);

function isProxyPath(pathname: string): boolean {
  return (
    pathname === "/v1" ||
    pathname.startsWith("/v1/") ||
    pathname.startsWith("/upstreams/") ||
    PROXY_PATHS.has(pathname) ||
    pathname.startsWith("/slots/")
  );
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "OPTIONS" && isProxyPath(url.pathname)) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    bindRequestContext(request, env, ctx);
    if (isProxyPath(url.pathname) && url.pathname !== "/v1/traces") {
      startTrace(request);
    }
    return app.fetch(request);
  },
} satisfies ExportedHandler<Env>;
