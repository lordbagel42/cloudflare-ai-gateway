<script lang="ts">
import {
  type AuthenticationResponseJSON,
  startAuthentication,
} from "@simplewebauthn/browser";
import { onMount } from "svelte";
import { ApiError, api, type User } from "#lib/api";
import { auth, refreshAuth, setSignedIn } from "#lib/auth.svelte";
import Icon from "#lib/components/Icon.svelte";
import { goto } from "$app/navigation";

let email = $state("");
let password = $state("");
let confirmPassword = $state("");
let setupToken = $state("");
let error = $state("");
let loading = $state(false);
let passkeyLoading = $state(false);
let checking = $state(true);
let webAuthnSupported = $state(true);

const needsSetup = $derived(auth.needsSetup);

onMount(async () => {
  webAuthnSupported =
    typeof window !== "undefined" &&
    typeof window.PublicKeyCredential !== "undefined";
  if (!auth.loaded) await refreshAuth();
  if (!auth.needsSetup && auth.user) {
    await goto("/", { replaceState: true });
  }
  checking = false;
});

function messageFrom(errorValue: unknown): string {
  if (errorValue instanceof ApiError) return errorValue.message;
  if (errorValue instanceof Error) {
    if (errorValue.name === "NotAllowedError") {
      return "Passkey prompt was cancelled or timed out.";
    }
    return errorValue.message;
  }
  return "Something went wrong.";
}

async function handleSubmit(event: SubmitEvent) {
  event.preventDefault();
  error = "";
  if (needsSetup && password !== confirmPassword) {
    error = "Passwords do not match.";
    return;
  }
  loading = true;
  try {
    const path = needsSetup ? "/api/auth/setup" : "/api/auth/login";
    const result = await api<{ user: User }>(path, {
      method: "POST",
      body: JSON.stringify(
        needsSetup ? { email, password, setupToken } : { email, password },
      ),
    });
    setSignedIn(result.user);
    await goto("/", { replaceState: true });
  } catch (err) {
    error = messageFrom(err);
  } finally {
    loading = false;
  }
}

async function handlePasskeyLogin() {
  error = "";
  if (!webAuthnSupported) {
    error = "This browser does not support passkeys.";
    return;
  }
  passkeyLoading = true;
  try {
    const optionsResponse = await api<{ challengeId: string; options: never }>(
      "/api/auth/passkeys/login/options",
      {
        method: "POST",
        body: JSON.stringify({ email: email.trim() || undefined }),
      },
    );
    const response: AuthenticationResponseJSON = await startAuthentication({
      optionsJSON: optionsResponse.options,
    });
    const verified = await api<{ user: User }>(
      "/api/auth/passkeys/login/verify",
      {
        method: "POST",
        body: JSON.stringify({
          challengeId: optionsResponse.challengeId,
          response,
        }),
      },
    );
    setSignedIn(verified.user);
    await goto("/", { replaceState: true });
  } catch (err) {
    error = messageFrom(err);
  } finally {
    passkeyLoading = false;
  }
}
</script>

<svelte:head>
  <title>{needsSetup ? "Set up" : "Sign in"} · AI Gateway</title>
</svelte:head>

<div class="auth-shell">
  <div class="auth-card">
    <div class="auth-brand">
      <Icon name="zap" size={32} />
    </div>

    {#if checking}
      <div style="display:flex;align-items:center;gap:10px;color:var(--text-faint);font-size:13px">
        <div class="spinner"></div>
        Checking gateway state…
      </div>
    {:else}
      <h1 class="auth-title">
        {needsSetup ? "Create your account" : "Welcome back"}
      </h1>
      <p class="auth-subtitle">
        {needsSetup
          ? "First-run setup. This account controls tokens, passkeys, and analytics for the gateway."
          : "Sign in to manage tokens and monitor your private model hosts."}
      </p>

      {#if error}
        <div class="notice notice-err" style="margin-top:16px" role="alert">
          <Icon name="alert" size={15} />
          <span>{error}</span>
        </div>
      {/if}

      <form class="auth-form" onsubmit={handleSubmit}>
        <label class="field">
          <span class="field-label">Email</span>
          <input
            class="input"
            type="email"
            name="email"
            autocomplete="username"
            placeholder="you@example.com"
            required
            bind:value={email}
          />
        </label>
        <label class="field">
          <span class="field-label">Password</span>
          <input
            class="input"
            type="password"
            name="password"
            autocomplete={needsSetup ? "new-password" : "current-password"}
            placeholder={needsSetup ? "At least 8 characters" : "Your password"}
            required
            minlength={needsSetup ? 8 : undefined}
            bind:value={password}
          />
        </label>
        {#if needsSetup}
          <label class="field">
            <span class="field-label">Confirm password</span>
            <input
              class="input"
              type="password"
              name="confirmPassword"
              autocomplete="new-password"
              placeholder="Repeat your password"
              required
              bind:value={confirmPassword}
            />
          </label>
          <label class="field">
            <span class="field-label">Setup token</span>
            <input
              class="input"
              type="password"
              name="setupToken"
              autocomplete="off"
              placeholder="The SETUP_TOKEN secret"
              required
              bind:value={setupToken}
            />
          </label>
        {/if}
        <button class="btn btn-primary" type="submit" disabled={loading}>
          {#if loading}
            <div class="spinner" style="width:13px;height:13px;border-top-color:#0a0a0a"></div>
          {/if}
          {needsSetup ? "Create account" : "Sign in"}
        </button>
      </form>

      {#if !needsSetup}
        <div class="auth-divider">or</div>
        <button
          class="btn"
          style="width:100%"
          onclick={handlePasskeyLogin}
          disabled={passkeyLoading || !webAuthnSupported}
        >
          <Icon name="shield" size={15} />
          {passkeyLoading ? "Waiting for passkey…" : "Sign in with a passkey"}
        </button>
        {#if !webAuthnSupported}
          <p style="margin-top:8px;font-size:11.5px;color:var(--text-faint);text-align:center">
            Passkeys need a browser with WebAuthn support over HTTPS or localhost.
          </p>
        {/if}
      {/if}

      <div class="auth-footer">
        <a class="link" href="/docs" target="_blank" rel="noreferrer">API reference</a>
        <span style="margin: 0 6px; opacity: 0.4">·</span>
        <a class="link" href="/openapi.json" target="_blank" rel="noreferrer">OpenAPI</a>
      </div>
    {/if}
  </div>
</div>
