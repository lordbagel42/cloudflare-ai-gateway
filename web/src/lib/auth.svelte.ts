import { type AuthStatus, api, type User } from "./api";

export const auth = $state({
  user: null as User | null,
  needsSetup: false,
  loaded: false,
});

export async function refreshAuth(): Promise<AuthStatus> {
  try {
    const status = await api<AuthStatus>("/api/auth/status");
    auth.user = status.user ?? null;
    auth.needsSetup = status.needsSetup;
    auth.loaded = true;
    return status;
  } catch {
    auth.user = null;
    auth.loaded = true;
    return { needsSetup: false, authenticated: false };
  }
}

export function setSignedIn(user: User): void {
  auth.user = user;
  auth.needsSetup = false;
  auth.loaded = true;
}

export function setSignedOut(): void {
  auth.user = null;
}

export async function signOut(): Promise<void> {
  try {
    await api("/api/auth/logout", { method: "POST" });
  } finally {
    setSignedOut();
  }
}
