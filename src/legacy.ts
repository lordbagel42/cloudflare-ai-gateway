// The gateway stored everything in two SQLite Durable Objects before it moved
// to Postgres. Their classes (in worker.ts) stay deployed only until their
// data is imported with POST /api/admin/import; then they and this file can
// be deleted.

import type { Env } from "./env";
import { HttpError } from "./http";
import { sqlExec } from "./pg";
import { REQUEST_COLUMNS, storeBodies } from "./stats";
import { bodies } from "./store";

type Row = Record<string, unknown>;

const STEPS = [
  { store: "AUTH", table: "users", limit: 500 },
  { store: "AUTH", table: "passkeys", limit: 500 },
  { store: "AUTH", table: "sessions", limit: 500 },
  { store: "AUTH", table: "tokens", limit: 500 },
  { store: "STATS", table: "prices", limit: 500 },
  { store: "STATS", table: "requests", limit: 500 },
  { store: "STATS", table: "spans", limit: 500 },
  { store: "STATS", table: "host_samples", limit: 500 },
  // At most 15 chunks per request, so a batch always holds one whole request.
  { store: "STATS", table: "payloads", limit: 16 },
] as const;

export interface ImportProgress {
  /** Pass back to continue; null when everything is copied. */
  cursor: string | null;
  table: string;
  copied: number;
}

/**
 * Copies one batch from the Durable Objects into Postgres, and captured
 * bodies into R2. Every insert skips rows already copied, so a batch can be
 * repeated. The cursor is "step:rowid".
 */
export async function importBatch(
  env: Env,
  cursor: string | null,
): Promise<ImportProgress> {
  const [stepText, afterText] = (cursor ?? "0:0").split(":");
  const index = Number(stepText);
  const step = STEPS[index];
  if (!step) throw new HttpError(400, "Invalid cursor");
  const after = Number(afterText) || 0;
  const namespace = env[step.store];
  if (!namespace) throw new HttpError(500, `${step.store} is not bound`);
  const store = namespace.get(
    namespace.idFromName(step.store === "AUTH" ? "auth" : "global"),
  );
  let rows = (await store.dump(step.table, after, step.limit)) as Row[];
  if (step.table === "payloads" && rows.length === step.limit) {
    // Leave a request whose chunks may continue in the next batch for then.
    const last = rows.at(-1)?.request_id;
    const whole = rows.filter((row) => row.request_id !== last);
    if (whole.length > 0) rows = whole;
  }
  const next = (rows.at(-1)?._rowid as number | undefined) ?? null;
  await copy(env, step.table, rows);
  return {
    cursor:
      next !== null
        ? `${index}:${next}`
        : index + 1 < STEPS.length
          ? `${index + 1}:0`
          : null,
    table: step.table,
    copied: rows.length,
  };
}

async function copy(env: Env, table: string, rows: Row[]): Promise<void> {
  if (rows.length === 0) return;
  const exec = sqlExec(env);
  const json = (list: Row[]) => JSON.stringify(list);
  switch (table) {
    case "users":
      // An owner who signed up again before the import keeps the new
      // password, under the old ID, so old tokens and passkeys work for them.
      await exec(
        `WITH clash AS (
           SELECT u.id AS new_id, i.id AS old_id
             FROM users u JOIN json_populate_recordset(NULL::users, ?::text::json) i
               ON i.email = u.email AND i.id <> u.id
         ), t AS (
           UPDATE tokens SET user_id = c.old_id FROM clash c WHERE tokens.user_id = c.new_id
         ), s AS (
           UPDATE sessions SET user_id = c.old_id FROM clash c WHERE sessions.user_id = c.new_id
         ), p AS (
           UPDATE passkeys SET user_id = c.old_id FROM clash c WHERE passkeys.user_id = c.new_id
         )
         UPDATE users SET id = c.old_id FROM clash c WHERE users.id = c.new_id`,
        json(rows),
      );
      await exec(
        "INSERT INTO users SELECT * FROM json_populate_recordset(NULL::users, ?::text::json) ON CONFLICT DO NOTHING",
        json(rows),
      );
      return;
    case "passkeys":
    case "sessions":
    case "tokens":
    case "prices":
      await exec(
        `INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, ?::text::json) ON CONFLICT DO NOTHING`,
        json(rows),
      );
      return;
    case "requests":
      await exec(
        `INSERT INTO requests (${REQUEST_COLUMNS})
         SELECT ${REQUEST_COLUMNS} FROM json_populate_recordset(NULL::requests, ?::text::json) x
         WHERE NOT EXISTS (SELECT 1 FROM requests r WHERE r.request_id = x.request_id)`,
        json(rows),
      );
      return;
    case "spans":
      await exec(
        "INSERT INTO spans SELECT * FROM json_populate_recordset(NULL::spans, ?::text::json) ON CONFLICT DO NOTHING",
        json(rows.map((row) => ({ ...row, end_ts: row.end }))),
      );
      return;
    case "host_samples": {
      await exec(
        "INSERT INTO host_samples SELECT * FROM json_populate_recordset(NULL::host_samples, ?::text::json)",
        json(rows),
      );
      // Each host's newest report becomes its latest sample.
      await exec(
        `INSERT INTO hosts (host, ts, data)
         SELECT DISTINCT ON (host) host, ts, data
           FROM json_populate_recordset(NULL::hosts, ?::text::json) ORDER BY host, ts DESC
         ON CONFLICT (host) DO UPDATE SET ts = excluded.ts, data = excluded.data
         WHERE hosts.ts < excluded.ts`,
        json(rows),
      );
      return;
    }
    case "payloads": {
      const bucket = bodies(env);
      if (!bucket) throw new HttpError(500, "AUDIO is not bound");
      const parts = new Map<string, Record<string, string>>();
      const chunks = [...rows].sort((a, b) => Number(a.seq) - Number(b.seq));
      for (const row of chunks) {
        const id = String(row.request_id);
        const capture = parts.get(id) ?? {};
        capture[String(row.part)] =
          (capture[String(row.part)] ?? "") + String(row.data);
        parts.set(id, capture);
      }
      await Promise.all(
        [...parts].map(([id, capture]) =>
          storeBodies(bucket, id, {
            requestHeaders: capture.request_headers ?? null,
            requestBody: capture.request ?? null,
            responseBody: capture.response ?? null,
          }),
        ),
      );
      return;
    }
  }
}
