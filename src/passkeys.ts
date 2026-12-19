import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { base64UrlDecode, base64UrlEncode, randomId } from "./crypto";
import {
  consumeChallenge,
  getPasskeyByCredentialId,
  getUserByEmail,
  getUserById,
  insertPasskey,
  listPasskeys,
  type PasskeyRow,
  storeChallenge,
  type UserRow,
  updatePasskeyCounter,
} from "./db";
import type { Env } from "./env";
import { HttpError } from "./http";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export interface PublicPasskey {
  id: string;
  credentialId: string;
  name: string;
  transports: string[];
  createdAt: number;
  lastUsedAt: number | null;
}

export function publicPasskey(row: PasskeyRow): PublicPasskey {
  let transports: string[] = [];
  try {
    const parsed = JSON.parse(row.transports) as unknown;
    if (Array.isArray(parsed)) {
      transports = parsed.filter(
        (item): item is string => typeof item === "string",
      );
    }
  } catch {
    transports = [];
  }
  return {
    id: row.id,
    credentialId: row.credential_id,
    name: row.name,
    transports,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

function relyingParty(
  env: Env,
  request: Request,
): {
  rpID: string;
  origin: string;
} {
  const url = new URL(request.url);
  return {
    rpID: env.RP_ID?.trim() || url.hostname,
    origin: env.RP_ORIGIN?.trim() || url.origin,
  };
}

export async function passkeyRegistrationOptions(
  env: Env,
  request: Request,
  user: UserRow,
): Promise<{ challengeId: string; options: unknown }> {
  const { rpID } = relyingParty(env, request);
  const existing = await listPasskeys(env, user.id);
  const options = await generateRegistrationOptions({
    rpName: "AI Gateway",
    rpID,
    userName: user.email,
    userID: new TextEncoder().encode(user.id),
    userDisplayName: user.email,
    attestationType: "none",
    excludeCredentials: existing.map((passkey) => ({
      id: passkey.credential_id,
      transports: publicPasskey(passkey).transports,
    })),
    authenticatorSelection: {
      residentKey: "preferred",
      userVerification: "preferred",
    },
  });
  const challengeId = randomId("chal");
  await storeChallenge(env, {
    id: challengeId,
    challenge: options.challenge,
    user_id: user.id,
    kind: "registration",
    expires_at: Date.now() + CHALLENGE_TTL_MS,
  });
  return { challengeId, options };
}

export async function verifyPasskeyRegistration(
  env: Env,
  request: Request,
  user: UserRow,
  body: {
    challengeId: string;
    response: RegistrationResponseJSON;
    name?: string;
  },
): Promise<PublicPasskey> {
  const { rpID, origin } = relyingParty(env, request);
  const challenge = await consumeChallenge(
    env,
    body.challengeId,
    "registration",
    Date.now(),
  );
  if (!challenge || challenge.user_id !== user.id) {
    throw new HttpError(400, "Registration challenge expired or invalid", {
      code: "challenge_invalid",
    });
  }
  let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
  try {
    verification = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    });
  } catch (error) {
    throw new HttpError(
      400,
      `Passkey registration failed: ${error instanceof Error ? error.message : "verification error"}`,
      { code: "passkey_verification_failed" },
    );
  }
  if (!verification.verified || !verification.registrationInfo) {
    throw new HttpError(400, "Passkey registration could not be verified", {
      code: "passkey_verification_failed",
    });
  }
  const credential = verification.registrationInfo.credential;
  const existingCount = (await listPasskeys(env, user.id)).length;
  const name = body.name?.trim().slice(0, 64) || `Passkey ${existingCount + 1}`;
  const row: PasskeyRow = {
    id: randomId("pkey"),
    user_id: user.id,
    credential_id: credential.id,
    public_key: base64UrlEncode(credential.publicKey),
    counter: credential.counter,
    transports: JSON.stringify(credential.transports ?? []),
    name,
    created_at: Date.now(),
    last_used_at: null,
  };
  await insertPasskey(env, row);
  return publicPasskey(row);
}

export async function passkeyAuthenticationOptions(
  env: Env,
  request: Request,
  email?: string,
): Promise<{ challengeId: string; options: unknown }> {
  const { rpID } = relyingParty(env, request);
  let user: UserRow | undefined;
  if (email) {
    user = await getUserByEmail(env, email.trim().toLowerCase());
  }
  const passkeys = user ? await listPasskeys(env, user.id) : [];
  const options = await generateAuthenticationOptions({
    rpID,
    allowCredentials:
      passkeys.length > 0
        ? passkeys.map((passkey) => ({
            id: passkey.credential_id,
            transports: publicPasskey(passkey).transports,
          }))
        : undefined,
    userVerification: "preferred",
  });
  const challengeId = randomId("chal");
  await storeChallenge(env, {
    id: challengeId,
    challenge: options.challenge,
    user_id: user?.id ?? null,
    kind: "authentication",
    expires_at: Date.now() + CHALLENGE_TTL_MS,
  });
  return { challengeId, options };
}

export async function verifyPasskeyAuthentication(
  env: Env,
  request: Request,
  body: { challengeId: string; response: AuthenticationResponseJSON },
): Promise<UserRow> {
  const { rpID, origin } = relyingParty(env, request);
  const challenge = await consumeChallenge(
    env,
    body.challengeId,
    "authentication",
    Date.now(),
  );
  if (!challenge) {
    throw new HttpError(400, "Authentication challenge expired or invalid", {
      code: "challenge_invalid",
    });
  }
  const credentialId = body.response?.id;
  if (typeof credentialId !== "string" || !credentialId) {
    throw new HttpError(400, "Missing passkey credential");
  }
  const passkey = await getPasskeyByCredentialId(env, credentialId);
  if (!passkey) {
    throw new HttpError(401, "Passkey is not registered", {
      code: "passkey_unknown",
    });
  }
  if (challenge.user_id && challenge.user_id !== passkey.user_id) {
    throw new HttpError(401, "Passkey does not match this account", {
      code: "passkey_mismatch",
    });
  }
  let transports: string[] = [];
  try {
    const parsed = JSON.parse(passkey.transports) as unknown;
    if (Array.isArray(parsed)) {
      transports = parsed.filter(
        (item): item is string => typeof item === "string",
      );
    }
  } catch {
    transports = [];
  }
  let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    verification = await verifyAuthenticationResponse({
      response: body.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: {
        id: passkey.credential_id,
        publicKey: base64UrlDecode(passkey.public_key),
        counter: passkey.counter,
        transports,
      },
      requireUserVerification: true,
    });
  } catch (error) {
    throw new HttpError(
      401,
      `Passkey authentication failed: ${error instanceof Error ? error.message : "verification error"}`,
      { code: "passkey_verification_failed" },
    );
  }
  if (!verification.verified) {
    throw new HttpError(401, "Passkey authentication could not be verified", {
      code: "passkey_verification_failed",
    });
  }
  const now = Date.now();
  await updatePasskeyCounter(
    env,
    passkey.id,
    verification.authenticationInfo.newCounter,
    now,
  );
  const user = await getUserById(env, passkey.user_id);
  if (!user) {
    throw new HttpError(401, "Account no longer exists", {
      code: "user_missing",
    });
  }
  return user;
}
