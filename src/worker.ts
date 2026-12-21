import { DurableObject } from "cloudflare:workers";
import { app } from "./app";
import { bindRequestContext } from "./context";
import type { Env } from "./env";
import { startTrace } from "./trace";

/**
 * The SQLite Durable Objects that held everything before Postgres. They only
 * hand their rows to the one-time import in legacy.ts; delete them after it.
 */
class LegacyStore extends DurableObject<Env> {
  /** Up to `limit` rows of a table after a rowid, oldest first. */
  dump(table: string, after: number, limit: number) {
    const sql = this.ctx.storage.sql;
    const exists = sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        table,
      )
      .toArray().length;
    if (!exists) return [];
    return sql
      .exec(
        `SELECT rowid AS _rowid, * FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ?`,
        after,
        limit,
      )
      .toArray();
  }
}

export class AuthStore extends LegacyStore {}
export class StatsStore extends LegacyStore {}

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers":
    "Authorization, Content-Type, X-API-Key, X-Gateway-Upstream, Traceparent, Tracestate, X-Session-Id, X-Conversation-Id",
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
    // A Postgres client cannot outlive its request, and src/pg.ts keeps one
    // client per env object, so each request gets its own env.
    bindRequestContext(request, { ...env }, ctx);
    if (isProxyPath(url.pathname) && url.pathname !== "/v1/traces") {
      startTrace(request);
    }
    return app.fetch(request);
  },
} satisfies ExportedHandler<Env>;
