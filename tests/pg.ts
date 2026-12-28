import { PGlite } from "@electric-sql/pglite";
import { positional, type SqlExec, schema } from "../src/pg";

/** A fresh in-process Postgres with the gateway's schema. */
export async function memoryDb(): Promise<SqlExec> {
  const db = new PGlite({ parsers: { 20: Number, 1700: Number } });
  await db.exec(schema());
  return async (query, ...params) =>
    (await db.query<Record<string, unknown>>(positional(query), params)).rows;
}

/** The part of R2 that captured bodies and audio use, kept in memory. */
export function memoryBucket(): R2Bucket {
  type Body = string | ArrayBuffer | Uint8Array;
  const objects = new Map<
    string,
    { body: Body; customMetadata?: Record<string, string> }
  >();
  const sizeOf = (body: Body) =>
    typeof body === "string" ? body.length : body.byteLength;
  return {
    async put(
      key: string,
      body: Body,
      options?: { customMetadata?: Record<string, string> },
    ) {
      objects.set(key, { body, customMetadata: options?.customMetadata });
    },
    async get(key: string) {
      const object = objects.get(key);
      if (!object) return null;
      return {
        ...object,
        size: sizeOf(object.body),
        text: async () =>
          typeof object.body === "string"
            ? object.body
            : new TextDecoder().decode(object.body),
      };
    },
    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        objects.delete(key);
      }
    },
    async list(options?: { cursor?: string; limit?: number }) {
      const all = [...objects.keys()].sort();
      const start = Number(options?.cursor ?? 0) || 0;
      const limit = options?.limit ?? 1000;
      const page = all.slice(start, start + limit);
      const end = start + page.length;
      return {
        objects: page.map((key) => ({
          key,
          size: sizeOf(objects.get(key)?.body ?? ""),
        })),
        truncated: end < all.length,
        cursor: end < all.length ? String(end) : undefined,
      };
    },
  } as unknown as R2Bucket;
}
