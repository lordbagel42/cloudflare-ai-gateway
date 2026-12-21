import { PGlite } from "@electric-sql/pglite";
import { positional, type SqlExec, schema } from "../src/pg";

/** A fresh in-process Postgres with the gateway's schema. */
export async function memoryDb(): Promise<SqlExec> {
  const db = new PGlite({ parsers: { 20: Number, 1700: Number } });
  await db.exec(schema());
  return async (query, ...params) =>
    (await db.query<Record<string, unknown>>(positional(query), params)).rows;
}

/** The part of R2 that captured bodies use, kept in memory. */
export function memoryBucket(): R2Bucket {
  const objects = new Map<
    string,
    { body: string; customMetadata?: Record<string, string> }
  >();
  return {
    async put(
      key: string,
      body: string,
      options?: { customMetadata?: Record<string, string> },
    ) {
      objects.set(key, { body, customMetadata: options?.customMetadata });
    },
    async get(key: string) {
      const object = objects.get(key);
      return object ? { ...object, text: async () => object.body } : null;
    },
  } as unknown as R2Bucket;
}
