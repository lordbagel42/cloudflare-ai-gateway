import type { RunInfo } from "./analytics";
import { sha256Hex } from "./crypto";
import type { Env } from "./env";
import { type SqlExec, type SqlValue, sqlExec } from "./pg";
import { bodyKey } from "./stats";

/** Marks a request whose whole thread must keep no logs. */
export const HIDDEN_MARKER = /\[hidden\]/i;
const HIDDEN_MARKER_WITH_SPACES = /[ \t]*\[hidden\][ \t]*/gi;

export function hasHiddenMarker(text: string): boolean {
  return HIDDEN_MARKER.test(text);
}

/** Removes `[hidden]` and the spaces around it, keeping a gap between words. */
function stripMarkers(value: string): string {
  return value.replace(
    HIDDEN_MARKER_WITH_SPACES,
    (match: string, offset: number, whole: string) => {
      const before = whole[offset - 1];
      const after = whole[offset + match.length];
      const spaced = /^[ \t]|[ \t]$/.test(match);
      return spaced &&
        before &&
        after &&
        !/\s/.test(before) &&
        !/\s/.test(after)
        ? " "
        : "";
    },
  );
}

/**
 * Removes every `[hidden]` marker from the body's string values, so it does
 * not reach the upstream prompt. Returns whether the body changed.
 */
export function stripHiddenMarker(body: Record<string, unknown>): boolean {
  let changed = false;
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      const next = stripMarkers(value);
      if (next !== value) changed = true;
      return next;
    }
    if (Array.isArray(value)) {
      return value.map(walk);
    }
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        record[key] = walk(record[key]);
      }
    }
    return value;
  };
  walk(body);
  return changed;
}

/**
 * Accepts `hidden-high` as an effort: hides the thread and forwards the
 * effort without the prefix. Returns whether the body changed.
 */
export function stripHiddenEffort(body: Record<string, unknown>): boolean {
  let changed = false;
  const strip = (target: Record<string, unknown>, field: string) => {
    const value = target[field];
    if (typeof value !== "string") return;
    const match = /^hidden-(.*)$/i.exec(value.trim());
    if (!match) return;
    changed = true;
    const rest = (match[1] ?? "").trim();
    if (rest) target[field] = rest;
    else delete target[field];
  };
  strip(body, "reasoning_effort");
  const reasoning = body.reasoning;
  if (reasoning && typeof reasoning === "object" && !Array.isArray(reasoning)) {
    strip(reasoning as Record<string, unknown>, "effort");
    if (Object.keys(reasoning as Record<string, unknown>).length === 0) {
      delete body.reasoning;
    }
  }
  return changed;
}

function hiddenBucket(env: Env): R2Bucket | undefined {
  const bucket = env.AUDIO as R2Bucket | undefined;
  return bucket && typeof bucket.put === "function" ? bucket : undefined;
}

/** Whether this run, or its parent session, was marked hidden. */
export async function isHiddenRunWith(
  exec: SqlExec,
  run: RunInfo | null,
  keyId: string | null,
): Promise<boolean> {
  if (!run) return false;
  const hashes = [await sha256Hex(run.key)];
  if (run.parentSession && keyId) {
    hashes.push(await sha256Hex(`s:${keyId}:${run.parentSession}`));
  }
  const rows = await exec(
    `SELECT 1 AS found FROM hidden_threads
     WHERE key_hash IN (SELECT json_array_elements_text(?::text::json)) LIMIT 1`,
    JSON.stringify(hashes),
  );
  return rows.length > 0;
}

export function isHiddenRun(
  env: Env,
  run: RunInfo | null,
  keyId: string | null,
): Promise<boolean> {
  return isHiddenRunWith(sqlExec(env), run, keyId);
}

/** Remembers a run as hidden, then removes everything already stored for it. */
export async function markHiddenRunWith(
  exec: SqlExec,
  bucket: R2Bucket | undefined,
  run: RunInfo | null,
  keyId: string | null,
): Promise<void> {
  if (!run) return;
  await exec(
    `INSERT INTO hidden_threads (key_hash, ts) VALUES (?, ?)
     ON CONFLICT (key_hash) DO UPDATE SET ts = excluded.ts`,
    await sha256Hex(run.key),
    Date.now(),
  );
  await purgeRunWith(exec, bucket, run, keyId);
}

export function markHiddenRun(
  env: Env,
  run: RunInfo | null,
  keyId: string | null,
): Promise<void> {
  return markHiddenRunWith(sqlExec(env), hiddenBucket(env), run, keyId);
}

/**
 * Deletes a run's request rows, spans, captured bodies, and audio. A hidden
 * parent also removes its subagent sessions; a hidden child leaves its parent
 * and siblings alone.
 */
export async function purgeRunWith(
  exec: SqlExec,
  bucket: R2Bucket | undefined,
  run: RunInfo | null,
  keyId: string | null,
): Promise<number> {
  if (!run) return 0;
  const where = ["run_key = ?"];
  const params: SqlValue[] = [run.key];
  if (run.session && keyId) {
    where.push(
      "(key_id IS NOT DISTINCT FROM ?::text AND (session = ? OR parent_session = ?))",
    );
    params.push(keyId, run.session, run.session);
  }
  const rows = await exec(
    `DELETE FROM requests WHERE ${where.join(" OR ")} RETURNING request_id, trace_id, audio`,
    ...params,
  );
  const requestIds = rows
    .map((row) => (row.request_id == null ? null : String(row.request_id)))
    .filter((id): id is string => !!id);
  const traceIds = [
    ...new Set(
      rows
        .map((row) => (row.trace_id == null ? null : String(row.trace_id)))
        .filter((id): id is string => !!id),
    ),
  ];
  if (requestIds.length > 0) {
    await exec(
      `DELETE FROM spans
       WHERE request_id IN (SELECT json_array_elements_text(?::text::json))`,
      JSON.stringify(requestIds),
    );
  }
  if (traceIds.length > 0) {
    await exec(
      `DELETE FROM spans
       WHERE trace_id IN (SELECT json_array_elements_text(?::text::json))
         AND NOT EXISTS (SELECT 1 FROM requests WHERE requests.trace_id = spans.trace_id)`,
      JSON.stringify(traceIds),
    );
  }
  if (bucket && rows.length > 0) {
    const keys = new Set<string>();
    for (const row of rows) {
      if (row.request_id != null) keys.add(bodyKey(String(row.request_id)));
      if (typeof row.audio === "string" && row.audio) {
        try {
          const audio = JSON.parse(row.audio) as unknown;
          if (Array.isArray(audio)) {
            for (const item of audio) {
              const key = (item as { key?: unknown })?.key;
              if (typeof key === "string" && key) keys.add(key);
            }
          }
        } catch {
          // A malformed audio column has no keys to delete.
        }
      }
    }
    const list = [...keys];
    for (let index = 0; index < list.length; index += 1000) {
      await bucket.delete(list.slice(index, index + 1000));
    }
  }
  return rows.length;
}

export function purgeRun(
  env: Env,
  run: RunInfo | null,
  keyId: string | null,
): Promise<number> {
  return purgeRunWith(sqlExec(env), hiddenBucket(env), run, keyId);
}
