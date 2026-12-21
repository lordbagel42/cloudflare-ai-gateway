import postgres from "postgres";
import { SCHEMA as AUTH_SCHEMA } from "./db";
import type { Env } from "./env";
import { HOSTS_SCHEMA } from "./hosts";
import { SCHEMA as STATS_SCHEMA } from "./stats";

export type SqlValue = string | number | null;
export type Row = Record<string, unknown>;
/** Runs one statement; each `?` is the next parameter. */
export type SqlExec = (query: string, ...params: SqlValue[]) => Promise<Row[]>;

/**
 * Every table, created on first use like the Durable Objects did. A function,
 * because db.ts and stats.ts import this module too.
 */
export function schema(): string {
  return [AUTH_SCHEMA, STATS_SCHEMA, HOSTS_SCHEMA].join("\n");
}

/** Turns `?` placeholders into `$1`, `$2`, …, skipping quoted strings. */
export function positional(query: string): string {
  let index = 0;
  return query.replace(/'(?:[^']|'')*'|\?/g, (match) =>
    match === "?" ? `$${++index}` : match,
  );
}

const clients = new WeakMap<Env, ReturnType<typeof postgres>>();
let schemaReady = false;

/**
 * The request's Postgres client, through Hyperdrive. Workers cannot share
 * sockets between requests, so worker.ts gives each request its own env and
 * this keeps one client per env.
 */
export function sqlExec(env: Env): SqlExec {
  let sql = clients.get(env);
  if (!sql) {
    sql = postgres(env.HYPERDRIVE.connectionString, {
      max: 5,
      fetch_types: false,
      onnotice: false,
      // COUNT and SUM return bigint and numeric; every value here fits a number.
      types: { number: { from: [20, 1700], parse: Number } },
    });
    clients.set(env, sql);
  }
  const client = sql;
  return async (query, ...params) => {
    if (!schemaReady) {
      // One simple query runs as one transaction; the lock keeps two
      // isolates from creating the same table at once.
      await client
        .unsafe(`SELECT pg_advisory_xact_lock(7340211);\n${schema()}`)
        .simple();
      schemaReady = true;
    }
    return client.unsafe(positional(query), params);
  };
}
