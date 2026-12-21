<script lang="ts">
import {
  type RegistrationResponseJSON,
  startRegistration,
} from "@simplewebauthn/browser";
import { onMount } from "svelte";
import {
  ApiError,
  api,
  formatDate,
  formatRelative,
  type Passkey,
} from "#lib/api";
import { auth, signOut } from "#lib/auth.svelte";
import Icon from "#lib/components/Icon.svelte";
import { goto } from "$app/navigation";

let passkeys = $state<Passkey[]>([]);
let passkeysLoading = $state(true);
let passkeyName = $state("");
let addingPasskey = $state(false);
let passkeyError = $state("");
let passkeyMessage = $state("");
let pendingDelete = $state<string | null>(null);
let busyId = $state<string | null>(null);
let webAuthnSupported = $state(true);

let currentPassword = $state("");
let newPassword = $state("");
let confirmPassword = $state("");
let changingPassword = $state(false);
let passwordError = $state("");
let passwordMessage = $state("");
let signingOut = $state(false);

async function loadPasskeys() {
  try {
    const result = await api<{ passkeys: Passkey[] }>("/api/auth/passkeys");
    passkeys = result.passkeys;
  } catch (err) {
    passkeyError =
      err instanceof ApiError ? err.message : "Could not load passkeys.";
  } finally {
    passkeysLoading = false;
  }
}

onMount(() => {
  webAuthnSupported =
    typeof window !== "undefined" &&
    typeof window.PublicKeyCredential !== "undefined";
  void loadPasskeys();
});

function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) {
    if (err.name === "NotAllowedError") {
      return "Passkey prompt was cancelled or timed out.";
    }
    return err.message;
  }
  return "Something went wrong.";
}

async function addPasskey() {
  if (addingPasskey) return;
  passkeyError = "";
  passkeyMessage = "";
  if (!webAuthnSupported) {
    passkeyError = "This browser does not support passkeys.";
    return;
  }
  addingPasskey = true;
  try {
    const optionsResponse = await api<{ challengeId: string; options: never }>(
      "/api/auth/passkeys/register/options",
      { method: "POST", body: JSON.stringify({}) },
    );
    const response: RegistrationResponseJSON = await startRegistration({
      optionsJSON: optionsResponse.options,
    });
    const result = await api<{ passkey: Passkey }>(
      "/api/auth/passkeys/register/verify",
      {
        method: "POST",
        body: JSON.stringify({
          challengeId: optionsResponse.challengeId,
          response,
          name: passkeyName.trim() || undefined,
        }),
      },
    );
    passkeys = [result.passkey, ...passkeys];
    passkeyName = "";
    passkeyMessage = "Passkey registered. You can use it to sign in next time.";
  } catch (err) {
    passkeyError = errorMessage(err);
  } finally {
    addingPasskey = false;
  }
}

async function deletePasskey(id: string) {
  if (busyId) return;
  busyId = id;
  passkeyError = "";
  passkeyMessage = "";
  try {
    await api(`/api/auth/passkeys/${id}`, { method: "DELETE" });
    passkeys = passkeys.filter((item) => item.id !== id);
    pendingDelete = null;
    passkeyMessage = "Passkey removed.";
  } catch (err) {
    passkeyError = errorMessage(err);
  } finally {
    busyId = null;
  }
}

async function changePassword(event: SubmitEvent) {
  event.preventDefault();
  if (changingPassword) return;
  passwordError = "";
  passwordMessage = "";
  if (newPassword !== confirmPassword) {
    passwordError = "New passwords do not match.";
    return;
  }
  changingPassword = true;
  try {
    await api("/api/auth/password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    currentPassword = "";
    newPassword = "";
    confirmPassword = "";
    passwordMessage = "Password updated. Other sessions have been signed out.";
  } catch (err) {
    passwordError = errorMessage(err);
  } finally {
    changingPassword = false;
  }
}

async function handleSignOut() {
  if (signingOut) return;
  signingOut = true;
  try {
    await signOut();
    await goto("/login", { replaceState: true });
  } finally {
    signingOut = false;
  }
}
</script>

<svelte:head>
  <title>Account · Settings · AI Gateway</title>
</svelte:head>

<div class="settings-pane">
  <div class="pane-header">
    <div>
      <h2 class="pane-title">Account</h2>
      <p class="pane-subtitle">
        Manage sign-in methods for this gateway. Passkeys work alongside your
        email and password.
      </p>
    </div>
    <button class="btn" onclick={handleSignOut} disabled={signingOut}>
      <Icon name="logout" size={15} />
      {signingOut ? "Signing out…" : "Sign out"}
    </button>
  </div>

  <div class="card">
    <div class="card-header">
      <div>
        <div class="card-title">Profile</div>
        <div class="card-subtitle">Single-admin account for ai.raygen.dev</div>
      </div>
      <Icon name="account" size={16} />
    </div>
    <div class="upstream-meta" style="grid-template-columns: repeat(3, minmax(0,1fr))">
      <div>
        <div class="meta-label">Email</div>
        <div class="meta-value">{auth.user?.email ?? "—"}</div>
      </div>
      <div>
        <div class="meta-label">User ID</div>
        <div class="meta-value">{auth.user?.id ?? "—"}</div>
      </div>
      <div>
        <div class="meta-label">Created</div>
        <div class="meta-value">{formatDate(auth.user?.createdAt)}</div>
      </div>
    </div>
  </div>

  <div class="grid-2">
    <div class="card">
      <div class="card-header">
        <div>
          <div class="card-title">Passkeys</div>
          <div class="card-subtitle">
            WebAuthn credentials bound to this domain
          </div>
        </div>
        <Icon name="shield" size={16} />
      </div>

      {#if passkeyError}
        <div class="notice notice-err" role="alert" style="margin-bottom:12px">
          <Icon name="alert" size={15} />
          <span>{passkeyError}</span>
        </div>
      {/if}
      {#if passkeyMessage}
        <div class="notice notice-ok" style="margin-bottom:12px">
          <Icon name="check" size={15} />
          <span>{passkeyMessage}</span>
        </div>
      {/if}

      <div class="form-row" style="margin-bottom:14px">
        <label class="field">
          <span class="field-label">Passkey name (optional)</span>
          <input
            class="input"
            placeholder="MacBook Touch ID"
            maxlength="64"
            bind:value={passkeyName}
          />
        </label>
        <button
          class="btn btn-primary"
          onclick={addPasskey}
          disabled={addingPasskey || !webAuthnSupported}
        >
          <Icon name="plus" size={15} />
          {addingPasskey ? "Waiting for passkey…" : "Add passkey"}
        </button>
      </div>

      {#if !webAuthnSupported}
        <div class="notice" style="margin-bottom:12px">
          <Icon name="alert" size={15} />
          <span>
            Passkeys require HTTPS or localhost in a WebAuthn-capable browser.
          </span>
        </div>
      {/if}

      {#if passkeysLoading}
        <div class="empty">Loading passkeys…</div>
      {:else if passkeys.length === 0}
        <div class="empty" style="padding:20px 10px">
          <strong>No passkeys registered</strong>
          Add one to sign in with Touch ID, Windows Hello, or a security key.
        </div>
      {:else}
        <div class="table-wrap" style="border:1px solid var(--border);border-radius:10px">
          <table class="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Created</th>
                <th>Last used</th>
                <th style="text-align:right">Action</th>
              </tr>
            </thead>
            <tbody>
              {#each passkeys as passkey (passkey.id)}
                <tr>
                  <td>
                    <div style="font-weight:500">{passkey.name}</div>
                    {#if passkey.transports.length > 0}
                      <div class="faint" style="font-size:11px;margin-top:2px">
                        {passkey.transports.join(", ")}
                      </div>
                    {/if}
                  </td>
                  <td class="muted" title={formatDate(passkey.createdAt)}>{formatRelative(passkey.createdAt)}</td>
                  <td class="muted">
                    {passkey.lastUsedAt ? formatRelative(passkey.lastUsedAt) : "Never"}
                  </td>
                  <td style="text-align:right">
                    {#if pendingDelete === passkey.id}
                      <button
                        class="btn btn-sm btn-danger"
                        onclick={() => deletePasskey(passkey.id)}
                        disabled={busyId === passkey.id}
                      >
                        Confirm
                      </button>
                      <button
                        class="btn btn-sm btn-ghost"
                        onclick={() => (pendingDelete = null)}
                      >
                        Cancel
                      </button>
                    {:else}
                      <button
                        class="btn btn-sm btn-ghost"
                        onclick={() => (pendingDelete = passkey.id)}
                        title="Delete passkey"
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    {/if}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <div class="card-title">Change password</div>
          <div class="card-subtitle">PBKDF2-SHA256 hashed; other sessions sign out</div>
        </div>
        <Icon name="key" size={16} />
      </div>

      {#if passwordError}
        <div class="notice notice-err" role="alert" style="margin-bottom:12px">
          <Icon name="alert" size={15} />
          <span>{passwordError}</span>
        </div>
      {/if}
      {#if passwordMessage}
        <div class="notice notice-ok" style="margin-bottom:12px">
          <Icon name="check" size={15} />
          <span>{passwordMessage}</span>
        </div>
      {/if}

      <form onsubmit={changePassword} style="display:flex;flex-direction:column;gap:12px">
        <label class="field">
          <span class="field-label">Current password</span>
          <input
            class="input"
            type="password"
            autocomplete="current-password"
            required
            bind:value={currentPassword}
          />
        </label>
        <label class="field">
          <span class="field-label">New password</span>
          <input
            class="input"
            type="password"
            autocomplete="new-password"
            minlength="8"
            placeholder="At least 8 characters"
            required
            bind:value={newPassword}
          />
        </label>
        <label class="field">
          <span class="field-label">Confirm new password</span>
          <input
            class="input"
            type="password"
            autocomplete="new-password"
            required
            bind:value={confirmPassword}
          />
        </label>
        <div>
          <button class="btn" type="submit" disabled={changingPassword}>
            {changingPassword ? "Updating…" : "Update password"}
          </button>
        </div>
      </form>
    </div>
  </div>
</div>
