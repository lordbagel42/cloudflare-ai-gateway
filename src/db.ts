import type { Env } from "./env";
import { type SqlExec, sqlExec } from "./pg";

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  credential_id TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  counter BIGINT NOT NULL DEFAULT 0,
  transports TEXT NOT NULL DEFAULT '[]',
  name TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  last_used_at BIGINT
);
CREATE INDEX IF NOT EXISTS passkeys_user ON passkeys (user_id);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);
CREATE INDEX IF NOT EXISTS sessions_expires ON sessions (expires_at);
CREATE TABLE IF NOT EXISTS webauthn_challenges (
  id TEXT PRIMARY KEY,
  challenge TEXT NOT NULL,
  user_id TEXT,
  kind TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT,
  revoked_at BIGINT,
  last_used_at BIGINT,
  parent_id TEXT,
  scope TEXT
);
CREATE INDEX IF NOT EXISTS tokens_user ON tokens (user_id);
CREATE INDEX IF NOT EXISTS tokens_parent ON tokens (parent_id);
CREATE TABLE IF NOT EXISTS login_failures (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at BIGINT NOT NULL
);
`;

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

async function first<T>(
  exec: SqlExec,
  query: string,
  ...params: Array<string | number | null>
): Promise<T | undefined> {
  const [row] = await exec(query, ...params);
  return row as T | undefined;
}

// Users

export async function countUsers(env: Env): Promise<number> {
  const row = await first<{ count: number }>(
    sqlExec(env),
    "SELECT COUNT(*) AS count FROM users",
  );
  return row?.count ?? 0;
}

export async function getUserByEmail(
  env: Env,
  email: string,
): Promise<UserRow | undefined> {
  return first(sqlExec(env), "SELECT * FROM users WHERE email = ?", email);
}

export async function getUserById(
  env: Env,
  id: string,
): Promise<UserRow | undefined> {
  return first(sqlExec(env), "SELECT * FROM users WHERE id = ?", id);
}

/** Inserts the owner account only if no users exist yet. */
export async function createFirstUser(
  env: Env,
  user: UserRow,
): Promise<boolean> {
  const rows = await sqlExec(env)(
    "INSERT INTO users (id, email, password_hash, created_at) SELECT ?::text, ?::text, ?::text, ?::bigint WHERE NOT EXISTS (SELECT 1 FROM users) RETURNING id",
    user.id,
    user.email,
    user.password_hash,
    user.created_at,
  );
  return rows.length > 0;
}

export async function updateUserPassword(
  env: Env,
  userId: string,
  passwordHash: string,
): Promise<void> {
  await sqlExec(env)(
    "UPDATE users SET password_hash = ? WHERE id = ?",
    passwordHash,
    userId,
  );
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
  const exec = sqlExec(env);
  await exec(
    "INSERT INTO sessions (id, user_id, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)",
    session.id,
    session.userId,
    session.createdAt,
    session.expiresAt,
    session.userAgent,
  );
  await exec(
    "DELETE FROM sessions WHERE expires_at < ?",
    session.createdAt,
  ).catch(() => {});
}

export async function deleteSession(env: Env, id: string): Promise<void> {
  await sqlExec(env)("DELETE FROM sessions WHERE id = ?", id);
}

export async function deleteOtherSessions(
  env: Env,
  userId: string,
  keepSessionId: string,
): Promise<void> {
  await sqlExec(env)(
    "DELETE FROM sessions WHERE user_id = ? AND id != ?",
    userId,
    keepSessionId,
  );
}

export async function getSessionUser(
  env: Env,
  sessionId: string,
  now: number,
): Promise<UserRow | undefined> {
  const exec = sqlExec(env);
  const row = await first<UserRow & { session_expires_at: number }>(
    exec,
    "SELECT u.*, s.expires_at AS session_expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?",
    sessionId,
  );
  if (!row) return undefined;
  if (row.session_expires_at <= now) {
    await exec("DELETE FROM sessions WHERE id = ?", sessionId);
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
  return (await sqlExec(env)(
    "SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at DESC",
    userId,
  )) as unknown as PasskeyRow[];
}

export async function getPasskeyByCredentialId(
  env: Env,
  credentialId: string,
): Promise<PasskeyRow | undefined> {
  return first(
    sqlExec(env),
    "SELECT * FROM passkeys WHERE credential_id = ?",
    credentialId,
  );
}

export async function insertPasskey(env: Env, row: PasskeyRow): Promise<void> {
  await sqlExec(env)(
    `INSERT INTO passkeys
      (id, user_id, credential_id, public_key, counter, transports, name, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.user_id,
    row.credential_id,
    row.public_key,
    row.counter,
    row.transports,
    row.name,
    row.created_at,
    row.last_used_at,
  );
}

export async function updatePasskeyCounter(
  env: Env,
  id: string,
  counter: number,
  lastUsedAt: number,
): Promise<void> {
  await sqlExec(env)(
    "UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?",
    counter,
    lastUsedAt,
    id,
  );
}

export async function deletePasskey(
  env: Env,
  id: string,
  userId: string,
): Promise<boolean> {
  const rows = await sqlExec(env)(
    "DELETE FROM passkeys WHERE id = ? AND user_id = ? RETURNING id",
    id,
    userId,
  );
  return rows.length > 0;
}

// WebAuthn challenges

export async function storeChallenge(
  env: Env,
  row: ChallengeRow,
): Promise<void> {
  const exec = sqlExec(env);
  await exec(
    "INSERT INTO webauthn_challenges (id, challenge, user_id, kind, expires_at) VALUES (?, ?, ?, ?, ?)",
    row.id,
    row.challenge,
    row.user_id,
    row.kind,
    row.expires_at,
  );
  await exec(
    "DELETE FROM webauthn_challenges WHERE expires_at < ?",
    Date.now(),
  ).catch(() => {});
}

export async function consumeChallenge(
  env: Env,
  id: string,
  kind: string,
  now: number,
): Promise<ChallengeRow | undefined> {
  // Delete and read in one statement so a challenge can be used only once,
  // even by concurrent verify requests.
  const row = await first<ChallengeRow>(
    sqlExec(env),
    "DELETE FROM webauthn_challenges WHERE id = ? RETURNING *",
    id,
  );
  if (!row || row.kind !== kind || row.expires_at <= now) return undefined;
  return row;
}

// Tokens

export async function insertToken(env: Env, row: TokenRow): Promise<void> {
  await sqlExec(env)(
    `INSERT INTO tokens
      (id, user_id, name, prefix, hash, kind, created_at, expires_at, revoked_at, last_used_at, parent_id, scope)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
  );
}

export async function getTokenByHash(
  env: Env,
  hash: string,
): Promise<TokenAuthRow | undefined> {
  return first(
    sqlExec(env),
    `SELECT t.*, p.id AS parent_found, p.expires_at AS parent_expires_at,
            p.revoked_at AS parent_revoked_at, p.scope AS parent_scope
       FROM tokens t LEFT JOIN tokens p ON p.id = t.parent_id
      WHERE t.hash = ?`,
    hash,
  );
}

export async function getTokenById(
  env: Env,
  id: string,
): Promise<TokenRow | undefined> {
  return first(sqlExec(env), "SELECT * FROM tokens WHERE id = ?", id);
}

export async function listTokens(env: Env): Promise<TokenRow[]> {
  return (await sqlExec(env)(
    "SELECT * FROM tokens ORDER BY created_at DESC LIMIT 500",
  )) as unknown as TokenRow[];
}

export async function touchToken(
  env: Env,
  id: string,
  now: number,
): Promise<void> {
  await sqlExec(env)(
    "UPDATE tokens SET last_used_at = ? WHERE id = ?",
    now,
    id,
  );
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
    await sqlExec(env)(
      `UPDATE tokens SET ${sets.join(", ")} WHERE id = ?`,
      ...values,
      id,
    );
  }
  return getTokenById(env, id);
}

export async function deleteToken(env: Env, id: string): Promise<boolean> {
  const rows = await sqlExec(env)(
    "DELETE FROM tokens WHERE id = ? RETURNING id",
    id,
  );
  return rows.length > 0;
}

// Login rate limiting

export async function loginAttemptCount(
  env: Env,
  key: string,
  now: number,
): Promise<number> {
  const row = await first<{ count: number; reset_at: number }>(
    sqlExec(env),
    "SELECT count, reset_at FROM login_failures WHERE key = ?",
    key,
  );
  if (!row || row.reset_at <= now) return 0;
  return row.count;
}

export async function recordLoginFailure(
  env: Env,
  key: string,
  now: number,
  windowMs: number,
): Promise<void> {
  // A failure inside the window adds one; after it, a new window starts.
  await sqlExec(env)(
    `INSERT INTO login_failures (key, count, reset_at) VALUES (?, 1, ?)
     ON CONFLICT (key) DO UPDATE SET
       count = CASE WHEN login_failures.reset_at > ? THEN login_failures.count + 1 ELSE 1 END,
       reset_at = CASE WHEN login_failures.reset_at > ? THEN login_failures.reset_at ELSE excluded.reset_at END`,
    key,
    now + windowMs,
    now,
    now,
  );
}

export async function clearLoginFailures(env: Env, key: string): Promise<void> {
  await sqlExec(env)("DELETE FROM login_failures WHERE key = ?", key);
}
