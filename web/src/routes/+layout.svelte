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
  { href: "/", label: "Overview" },
  { href: "/runs", label: "Agent Runs" },
  { href: "/analytics", label: "Analytics" },
  { href: "/logs", label: "Logs" },
  { href: "/traces", label: "Traces" },
  { href: "/hosts", label: "Hosts" },
  { href: "/tokens", label: "Tokens" },
  { href: "/upstreams", label: "Upstreams" },
  { href: "/account", label: "Account" },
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
    <header class="topbar">
      <div class="topbar-row">
        <a class="brand" href="/">
          <span class="brand-mark"><Icon name="zap" size={18} /></span>
          <span class="brand-title">AI Gateway</span>
        </a>
        <span class="brand-slash" aria-hidden="true">/</span>
        <span class="brand-sub">ai.raygen.dev</span>

        <div class="topbar-actions">
          <a class="topbar-link hide-mobile" href="/docs" target="_blank" rel="noreferrer">Docs</a>
          <a class="topbar-link hide-mobile" href="/openapi.json" target="_blank" rel="noreferrer">OpenAPI</a>
          <button
            class="topbar-link"
            onclick={handleSignOut}
            disabled={signingOut}
            title="Sign out"
          >
            <Icon name="logout" size={15} />
            <span class="hide-mobile">{signingOut ? "Signing out…" : "Sign out"}</span>
          </button>
          <span class="avatar" title={auth.user.email}></span>
        </div>
      </div>

      <nav class="tabs" aria-label="Main navigation">
        {#each navItems as item}
          <a
            class="tab"
            href={item.href}
            aria-current={pathname === item.href ? "page" : undefined}
          >
            <span>{item.label}</span>
          </a>
        {/each}
      </nav>
    </header>

    <main class="main">
      {@render children()}
    </main>
  </div>
{/if}
