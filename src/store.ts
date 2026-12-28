import type { RequestRecord } from "./analytics";
import type { Env } from "./env";
import { isHiddenRunWith, purgeRunWith } from "./hidden";
import { HOST_RETENTION_MS } from "./hosts";
import { type SqlExec, sqlExec } from "./pg";
import { insertRecord, type Price, storeBodies } from "./stats";

export interface AdmitCheck {
  keyId: string;
  rpm?: number;
  budget?: { tokens?: number; requests?: number; since: number };
}

export type AdmitResult =
  | { ok: true }
  | { ok: false; code: string; message: string; retryAfter?: number };

const RETENTION_MS = 180 * 86_400_000;
/** Spans are many per request, so traces are kept for less time. */
const TRACE_RETENTION_MS = 30 * 86_400_000;
const PRUNE_EVERY_MS = 86_400_000;
let lastPrune = 0;

export function bodies(env: Env): R2Bucket | undefined {
  const bucket = env.AUDIO as R2Bucket | undefined;
  return bucket && typeof bucket.put === "function" ? bucket : undefined;
}

/** Stores a finished request, its spans, and its captured bodies. */
export async function storeRequest(
  env: Env,
  record: RequestRecord,
): Promise<void> {
  const exec = sqlExec(env);
  const bucket = bodies(env);
  await Promise.all([
    insertRecord(exec, record),
    bucket && record.capture
      ? storeBodies(bucket, record.requestId, record.capture)
      : undefined,
  ]);
  // A hidden request can arrive while earlier requests of its run are still
  // finishing; remove those too so the thread keeps no logs.
  if (record.run && (await isHiddenRunWith(exec, record.run, record.keyId))) {
    await purgeRunWith(exec, bucket, record.run, record.keyId);
    return;
  }
  const now = Date.now();
  if (now - lastPrune > PRUNE_EVERY_MS) {
    lastPrune = now;
    await prune(exec, now);
  }
}

/** Drops rows past retention. Each isolate runs it about once a day. */
async function prune(exec: SqlExec, now: number): Promise<void> {
  await exec("DELETE FROM requests WHERE ts < ?", now - RETENTION_MS);
  await exec("DELETE FROM spans WHERE start < ?", now - TRACE_RETENTION_MS);
  await exec("DELETE FROM host_samples WHERE ts < ?", now - HOST_RETENTION_MS);
  await exec("DELETE FROM rate_hits WHERE ts < ?", now - 60_000);
}

/** Deletes every recorded request and span; returns how many requests went. */
export async function resetStats(env: Env): Promise<number> {
  const exec = sqlExec(env);
  const [row] = await exec(
    "WITH d AS (DELETE FROM requests RETURNING 1) SELECT COUNT(*) AS n FROM d",
  );
  await exec("DELETE FROM spans");
  return Number(row?.n ?? 0);
}

export async function getPrices(env: Env): Promise<Record<string, Price>> {
  const prices: Record<string, Price> = {};
  for (const row of await sqlExec(env)("SELECT * FROM prices")) {
    prices[String(row.model)] = {
      input: Number(row.input),
      cached: Number(row.cached),
      output: Number(row.output),
    };
  }
  return prices;
}

/** Replaces the whole price table. */
export async function setPrices(
  env: Env,
  prices: Record<string, Price>,
): Promise<Record<string, Price>> {
  const rows = Object.entries(prices).map(([model, p]) => ({ model, ...p }));
  await sqlExec(env)(
    `WITH input AS (
       SELECT * FROM json_to_recordset(?::text::json)
         AS x(model text, input float8, cached float8, output float8)
     ), removed AS (
       DELETE FROM prices WHERE model NOT IN (SELECT model FROM input)
     )
     INSERT INTO prices (model, input, cached, output) SELECT * FROM input
     ON CONFLICT (model) DO UPDATE SET input = excluded.input,
       cached = excluded.cached, output = excluded.output`,
    JSON.stringify(rows),
  );
  return getPrices(env);
}

/**
 * Tokens and requests a key (and any key it minted) used since a time.
 * Refused requests (upstream "-") are logged but never count.
 */
export async function keyUsage(
  env: Env,
  items: Array<{ keyId: string; since: number }>,
): Promise<Record<string, { tokens: number; requests: number }>> {
  const result: Record<string, { tokens: number; requests: number }> = {};
  if (items.length === 0) return result;
  const rows = await sqlExec(env)(
    `SELECT i.key_id, COALESCE(SUM(u.t), 0) AS t, COALESCE(SUM(u.n), 0) AS n
     FROM json_to_recordset(?::text::json) AS i(key_id text, since bigint)
     CROSS JOIN LATERAL (
       SELECT SUM(total_tokens) AS t, COUNT(*) AS n FROM requests
        WHERE key_id = i.key_id AND ts >= i.since AND upstream != '-'
       UNION ALL
       SELECT SUM(total_tokens), COUNT(*) FROM requests
        WHERE parent_key_id = i.key_id AND ts >= i.since AND upstream != '-'
     ) u
     GROUP BY i.key_id`,
    JSON.stringify(
      items.map((item) => ({ key_id: item.keyId, since: item.since })),
    ),
  );
  for (const row of rows) {
    result[String(row.key_id)] = {
      tokens: Number(row.t),
      requests: Number(row.n),
    };
  }
  return result;
}

/**
 * Admits one request against every budget and rate limit that applies to
 * it. Budgets count finished requests, so a burst can overshoot slightly.
 */
export async function admit(
  env: Env,
  checks: AdmitCheck[],
): Promise<AdmitResult> {
  const now = Date.now();
  const budgeted = checks.flatMap((check) =>
    check.budget ? [{ keyId: check.keyId, since: check.budget.since }] : [],
  );
  const usage = await keyUsage(env, budgeted);
  for (const check of checks) {
    if (!check.budget) continue;
    const used = usage[check.keyId] ?? { tokens: 0, requests: 0 };
    if (
      check.budget.tokens !== undefined &&
      used.tokens >= check.budget.tokens
    ) {
      return {
        ok: false,
        code: "token_budget_exceeded",
        message: `Token budget used: ${used.tokens} of ${check.budget.tokens}`,
      };
    }
    if (
      check.budget.requests !== undefined &&
      used.requests >= check.budget.requests
    ) {
      return {
        ok: false,
        code: "request_budget_exceeded",
        message: `Request budget used: ${used.requests} of ${check.budget.requests}`,
      };
    }
  }
  const limited = checks.filter((check) => check.rpm);
  if (limited.length === 0) return { ok: true };
  const exec = sqlExec(env);
  const keys = JSON.stringify(limited.map((check) => check.keyId));
  const recent = await exec(
    `SELECT key_id, COUNT(*) AS n, MIN(ts) AS oldest FROM rate_hits
     WHERE key_id IN (SELECT json_array_elements_text(?::text::json)) AND ts > ?
     GROUP BY key_id`,
    keys,
    now - 60_000,
  );
  for (const check of limited) {
    const row = recent.find((r) => r.key_id === check.keyId);
    if (row && Number(row.n) >= (check.rpm ?? 0)) {
      return {
        ok: false,
        code: "rate_limited",
        message: `Rate limit: ${check.rpm} requests per minute`,
        retryAfter: Math.max(
          1,
          Math.ceil((Number(row.oldest) + 60_000 - now) / 1000),
        ),
      };
    }
  }
  await exec(
    "INSERT INTO rate_hits (key_id, ts) SELECT value, ?::bigint FROM json_array_elements_text(?::text::json)",
    now,
    keys,
  );
  return { ok: true };
}
