<script lang="ts">
import "../app.css";
import { onMount } from "svelte";
import { auth, refreshAuth, signOut } from "#lib/auth.svelte";
import Icon from "#lib/components/Icon.svelte";
import { goto } from "$app/navigation";
import { page } from "$app/state";

let { children } = $props();
const pathname = $derived(page.url.pathname);
const isLogin = $derived(pathname === "/login");
let signingOut = $state(false);

onMount(async () => {
  const status = await refreshAuth();
  if (isLogin) {
    if (!status.needsSetup && status.authenticated) {
      await goto("/", { replaceState: true });
    }
  } else if (status.needsSetup || !status.authenticated) {
    await goto("/login", { replaceState: true });
  }
});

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

const navItems = [
  { href: "/", label: "Overview", icon: "overview" },
  { href: "/tokens", label: "Tokens", icon: "tokens" },
  { href: "/upstreams", label: "Upstreams", icon: "upstreams" },
  { href: "/account", label: "Account", icon: "account" },
];
</script>

<svelte:head>
  <title>AI Gateway</title>
</svelte:head>

{#if isLogin}
  {@render children()}
{:else if !auth.loaded || !auth.user}
  <div class="loading-screen">
    <div style="display:flex;align-items:center;gap:10px">
      <div class="spinner"></div>
      Checking session…
    </div>
  </div>
{:else}
  <div class="app-shell">
    <aside class="sidebar">
      <a class="brand" href="/">
        <div class="brand-mark">
          <Icon name="zap" size={16} />
        </div>
        <div class="brand-text">
          <span class="brand-title">AI Gateway</span>
          <span class="brand-sub">ai.raygen.dev</span>
        </div>
      </a>

      <nav class="nav" aria-label="Main navigation">
        <div class="nav-label">Gateway</div>
        {#each navItems as item}
          <a
            class="nav-link"
            href={item.href}
            aria-current={pathname === item.href ? "page" : undefined}
          >
            <Icon name={item.icon} size={16} />
            {item.label}
          </a>
        {/each}
      </nav>

      <div class="sidebar-footer">
        <a href="/docs" target="_blank" rel="noreferrer">
          <Icon name="docs" size={15} />
          API reference
          <span style="margin-left:auto;color:var(--text-faint)">↗</span>
        </a>
        <a href="/openapi.json" target="_blank" rel="noreferrer">
          <Icon name="external" size={15} />
          OpenAPI spec
        </a>
        <div class="divider" style="margin: 8px 0 4px"></div>
        <div class="sidebar-user">
          <span class="sidebar-user-email">{auth.user.email}</span>
        </div>
        <button
          class="nav-link nav-button"
          onclick={handleSignOut}
          disabled={signingOut}
        >
          <Icon name="logout" size={15} />
          {signingOut ? "Signing out…" : "Sign out"}
        </button>
        <div class="status-line">
          <span class="dot"></span>
          Gateway online
        </div>
      </div>
    </aside>

    <main class="main">
      {@render children()}
    </main>
  </div>
{/if}
