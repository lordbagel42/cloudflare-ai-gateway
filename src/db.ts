import type { Env } from "./env";
import type { AuthStore } from "./store";

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  credential_id TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT NOT NULL DEFAULT '[]',
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS passkeys_user ON passkeys (user_id);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);
CREATE TABLE IF NOT EXISTS webauthn_challenges (
  id TEXT PRIMARY KEY,
  challenge TEXT NOT NULL,
  user_id TEXT,
  kind TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER,
  last_used_at INTEGER,
  parent_id TEXT,
  scope TEXT
);
CREATE INDEX IF NOT EXISTS tokens_user ON tokens (user_id);
CREATE INDEX IF NOT EXISTS tokens_parent ON tokens (parent_id);
CREATE TABLE IF NOT EXISTS login_failures (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);
`;

/** Columns added after the first release, applied to existing tables. */
export const AUTH_MIGRATIONS: Array<
  [table: string, column: string, type: string]
> = [["tokens", "scope", "TEXT"]];

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  created_at: number;
}

export interface PasskeyRow {
  id: string;
  user_id: string;
  credential_id: string;
  public_key: string;
  counter: number;
  transports: string;
  name: string;
  created_at: number;
  last_used_at: number | null;
}

export interface SessionRow {
  id: string;
  user_id: string;
  created_at: number;
  expires_at: number;
  user_agent: string | null;
}

export interface ChallengeRow {
  id: string;
  challenge: string;
  user_id: string | null;
  kind: string;
  expires_at: number;
}

export interface TokenRow {
  id: string;
  user_id: string;
  name: string;
  prefix: string;
  hash: string;
  kind: string;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  last_used_at: number | null;
  /** Token that minted this short-lived token; the child dies with it. */
  parent_id: string | null;
  /** JSON TokenScope; null means unrestricted. */
  scope: string | null;
}

/** A token row plus the state of the token that minted it, if any. */
export interface TokenAuthRow extends TokenRow {
  parent_found: string | null;
  parent_expires_at: number | null;
  parent_revoked_at: number | null;
  parent_scope: string | null;
}

export type SqlValue = string | number | null;

export interface SqlResult {
  rows: Record<string, SqlValue | ArrayBuffer>[];
  changes: number;
}

/**
 * A prepared statement with the D1 call shape (`bind`, `first`, `all`, `run`),
 * executed by the AuthStore Durable Object's SQLite database.
 */
class Statement {
  constructor(
    private readonly store: DurableObjectStub<AuthStore>,
    private readonly sql: string,
    private readonly params: SqlValue[] = [],
  ) {}

  bind(...params: SqlValue[]): Statement {
    return new Statement(this.store, this.sql, params);
  }

  async first<T>(): Promise<T | null> {
    const result = await this.store.query(this.sql, this.params);
    return (result.rows[0] as T | undefined) ?? null;
  }

  async all<T>(): Promise<{ results: T[] }> {
    const result = await this.store.query(this.sql, this.params);
    return { results: result.rows as T[] };
  }

  async run(): Promise<{ meta: { changes: number } }> {
    const result = await this.store.query(this.sql, this.params);
    return { meta: { changes: result.changes } };
  }
}

/** Users, passkeys, sessions, and tokens live in one SQLite Durable Object. */
export async function db(env: Env) {
  const store = env.AUTH.get(env.AUTH.idFromName("auth"));
  return { prepare: (sql: string) => new Statement(store, sql) };
}

// Users

export async function countUsers(env: Env): Promise<number> {
  const d1 = await db(env);
  const row = await d1
    .prepare("SELECT COUNT(*) AS count FROM users")
    .first<{ count: number }>();
  return row?.count ?? 0;
}

export async function getUserByEmail(
  env: Env,
  email: string,
): Promise<UserRow | undefined> {
  const d1 = await db(env);
  return (
    (await d1
      .prepare("SELECT * FROM users WHERE email = ?")
      .bind(email)
      .first<UserRow>()) ?? undefined
  );
}

export async function getUserById(
  env: Env,
  id: string,
): Promise<UserRow | undefined> {
  const d1 = await db(env);
  return (
    (await d1
      .prepare("SELECT * FROM users WHERE id = ?")
      .bind(id)
      .first<UserRow>()) ?? undefined
  );
}

/** Inserts the owner account only if no users exist yet. */
export async function createFirstUser(
  env: Env,
  user: UserRow,
): Promise<boolean> {
  const d1 = await db(env);
  const result = await d1
    .prepare(
      "INSERT INTO users (id, email, password_hash, created_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users)",
    )
    .bind(user.id, user.email, user.password_hash, user.created_at)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function updateUserPassword(
  env: Env,
  userId: string,
  passwordHash: string,
): Promise<void> {
  const d1 = await db(env);
  await d1
    .prepare("UPDATE users SET password_hash = ? WHERE id = ?")
    .bind(passwordHash, userId)
    .run();
}

// Sessions

export async function createSession(
  env: Env,
  session: {
    id: string;
    userId: string;
    createdAt: number;
    expiresAt: number;
    userAgent: string | null;
  },
): Promise<void> {
  const d1 = await db(env);
  await d1
    .prepare(
      "INSERT INTO sessions (id, user_id, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(
      session.id,
      session.userId,
      session.createdAt,
      session.expiresAt,
      session.userAgent,
    )
    .run();
  await d1
    .prepare("DELETE FROM sessions WHERE expires_at < ?")
    .bind(session.createdAt)
    .run()
    .catch(() => {});
}

export async function deleteSession(env: Env, id: string): Promise<void> {
  const d1 = await db(env);
  await d1.prepare("DELETE FROM sessions WHERE id = ?").bind(id).run();
}

export async function deleteOtherSessions(
  env: Env,
  userId: string,
  keepSessionId: string,
): Promise<void> {
  const d1 = await db(env);
  await d1
    .prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?")
    .bind(userId, keepSessionId)
    .run();
}

export async function getSessionUser(
  env: Env,
  sessionId: string,
  now: number,
): Promise<UserRow | undefined> {
  const d1 = await db(env);
  const row = await d1
    .prepare(
      "SELECT u.*, s.expires_at AS session_expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?",
    )
    .bind(sessionId)
    .first<UserRow & { session_expires_at: number }>();
  if (!row) return undefined;
  if (row.session_expires_at <= now) {
    await d1.prepare("DELETE FROM sessions WHERE id = ?").bind(sessionId).run();
    return undefined;
  }
  const { session_expires_at: _expires, ...user } = row;
  return user;
}

// Passkeys

export async function listPasskeys(
  env: Env,
  userId: string,
): Promise<PasskeyRow[]> {
  const d1 = await db(env);
  const rows = await d1
    .prepare(
      "SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at DESC",
    )
    .bind(userId)
    .all<PasskeyRow>();
  return rows.results ?? [];
}

export async function getPasskeyByCredentialId(
  env: Env,
  credentialId: string,
): Promise<PasskeyRow | undefined> {
  const d1 = await db(env);
  return (
    (await d1
      .prepare("SELECT * FROM passkeys WHERE credential_id = ?")
      .bind(credentialId)
      .first<PasskeyRow>()) ?? undefined
  );
}

export async function insertPasskey(env: Env, row: PasskeyRow): Promise<void> {
  const d1 = await db(env);
  await d1
    .prepare(
      `INSERT INTO passkeys
        (id, user_id, credential_id, public_key, counter, transports, name, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id,
      row.user_id,
      row.credential_id,
      row.public_key,
      row.counter,
      row.transports,
      row.name,
      row.created_at,
      row.last_used_at,
    )
    .run();
}

export async function updatePasskeyCounter(
  env: Env,
  id: string,
  counter: number,
  lastUsedAt: number,
): Promise<void> {
  const d1 = await db(env);
  await d1
    .prepare("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?")
    .bind(counter, lastUsedAt, id)
    .run();
}

export async function deletePasskey(
  env: Env,
  id: string,
  userId: string,
): Promise<boolean> {
  const d1 = await db(env);
  const result = await d1
    .prepare("DELETE FROM passkeys WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

// WebAuthn challenges

export async function storeChallenge(
  env: Env,
  row: ChallengeRow,
): Promise<void> {
  const d1 = await db(env);
  await d1
    .prepare(
      "INSERT INTO webauthn_challenges (id, challenge, user_id, kind, expires_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(row.id, row.challenge, row.user_id, row.kind, row.expires_at)
    .run();
  await d1
    .prepare("DELETE FROM webauthn_challenges WHERE expires_at < ?")
    .bind(Date.now())
    .run()
    .catch(() => {});
}

export async function consumeChallenge(
  env: Env,
  id: string,
  kind: string,
  now: number,
): Promise<ChallengeRow | undefined> {
  const d1 = await db(env);
  // Delete and read in one statement so a challenge can be used only once,
  // even by concurrent verify requests.
  const row = await d1
    .prepare("DELETE FROM webauthn_challenges WHERE id = ? RETURNING *")
    .bind(id)
    .first<ChallengeRow>();
  if (!row || row.kind !== kind || row.expires_at <= now) return undefined;
  return row;
}

// Tokens

export async function insertToken(env: Env, row: TokenRow): Promise<void> {
  const d1 = await db(env);
  await d1
    .prepare(
      `INSERT INTO tokens
        (id, user_id, name, prefix, hash, kind, created_at, expires_at, revoked_at, last_used_at, parent_id, scope)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id,
      row.user_id,
      row.name,
      row.prefix,
      row.hash,
      row.kind,
      row.created_at,
      row.expires_at,
      row.revoked_at,
      row.last_used_at,
      row.parent_id,
      row.scope,
    )
    .run();
}

export async function getTokenByHash(
  env: Env,
  hash: string,
): Promise<TokenAuthRow | undefined> {
  const d1 = await db(env);
  return (
    (await d1
      .prepare(
        `SELECT t.*, p.id AS parent_found, p.expires_at AS parent_expires_at,
                p.revoked_at AS parent_revoked_at, p.scope AS parent_scope
           FROM tokens t LEFT JOIN tokens p ON p.id = t.parent_id
          WHERE t.hash = ?`,
      )
      .bind(hash)
      .first<TokenAuthRow>()) ?? undefined
  );
}

export async function getTokenById(
  env: Env,
  id: string,
): Promise<TokenRow | undefined> {
  const d1 = await db(env);
  return (
    (await d1
      .prepare("SELECT * FROM tokens WHERE id = ?")
      .bind(id)
      .first<TokenRow>()) ?? undefined
  );
}

export async function listTokens(env: Env): Promise<TokenRow[]> {
  const d1 = await db(env);
  const rows = await d1
    .prepare("SELECT * FROM tokens ORDER BY created_at DESC LIMIT 500")
    .all<TokenRow>();
  return rows.results ?? [];
}

export async function touchToken(
  env: Env,
  id: string,
  now: number,
): Promise<void> {
  const d1 = await db(env);
  await d1
    .prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?")
    .bind(now, id)
    .run();
}

export async function updateToken(
  env: Env,
  id: string,
  fields: {
    name?: string;
    revoked_at?: number | null;
    expires_at?: number | null;
    scope?: string | null;
  },
): Promise<TokenRow | undefined> {
  const d1 = await db(env);
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  if (fields.name !== undefined) {
    sets.push("name = ?");
    values.push(fields.name);
  }
  for (const column of ["revoked_at", "expires_at", "scope"] as const) {
    if (fields[column] !== undefined) {
      sets.push(`${column} = ?`);
      values.push(fields[column]);
    }
  }
  if (sets.length > 0) {
    await d1
      .prepare(`UPDATE tokens SET ${sets.join(", ")} WHERE id = ?`)
      .bind(...values, id)
      .run();
  }
  return getTokenById(env, id);
}

export async function deleteToken(env: Env, id: string): Promise<boolean> {
  const d1 = await db(env);
  const result = await d1
    .prepare("DELETE FROM tokens WHERE id = ?")
    .bind(id)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

// Login rate limiting

export async function loginAttemptCount(
  env: Env,
  key: string,
  now: number,
): Promise<number> {
  const d1 = await db(env);
  const row = await d1
    .prepare("SELECT count, reset_at FROM login_failures WHERE key = ?")
    .bind(key)
    .first<{ count: number; reset_at: number }>();
  if (!row || row.reset_at <= now) return 0;
  return row.count;
}

export async function recordLoginFailure(
  env: Env,
  key: string,
  now: number,
  windowMs: number,
): Promise<void> {
  const d1 = await db(env);
  const row = await d1
    .prepare("SELECT count, reset_at FROM login_failures WHERE key = ?")
    .bind(key)
    .first<{ count: number; reset_at: number }>();
  if (row && row.reset_at > now) {
    await d1
      .prepare("UPDATE login_failures SET count = count + 1 WHERE key = ?")
      .bind(key)
      .run();
  } else {
    await d1
      .prepare(
        "INSERT OR REPLACE INTO login_failures (key, count, reset_at) VALUES (?, 1, ?)",
      )
      .bind(key, now + windowMs)
      .run();
  }
}

export async function clearLoginFailures(env: Env, key: string): Promise<void> {
  const d1 = await db(env);
  await d1.prepare("DELETE FROM login_failures WHERE key = ?").bind(key).run();
}
