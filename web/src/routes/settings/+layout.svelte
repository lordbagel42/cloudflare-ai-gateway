<script lang="ts">
import Icon from "#lib/components/Icon.svelte";
import { page } from "$app/state";

let { children } = $props();

const sections = [
  { href: "/settings/keys", label: "API keys", icon: "key", hint: "Clients, limits, and access" },
  { href: "/settings/pricing", label: "Pricing", icon: "tokens", hint: "Cost per million tokens" },
  { href: "/settings/upstreams", label: "Upstreams", icon: "upstreams", hint: "Model hosts and routing" },
  { href: "/settings/cli", label: "CLI and API", icon: "docs", hint: "gw, MCP, and endpoints" },
  { href: "/settings/account", label: "Account", icon: "account", hint: "Sign-in, passkeys, password" },
] as const;
</script>

<div class="page settings-page">
  <div class="page-header">
    <div>
      <h1 class="page-title">Settings</h1>
      <p class="page-subtitle">Everything you can change about the gateway, in one place.</p>
    </div>
  </div>

  <div class="settings-layout">
    <nav class="settings-nav" aria-label="Settings sections">
      {#each sections as section}
        <a
          class="settings-link"
          href={section.href}
          aria-current={page.url.pathname.startsWith(section.href) ? "page" : undefined}
        >
          <Icon name={section.icon} size={15} />
          <span class="settings-link-text">
            <span>{section.label}</span>
            <small>{section.hint}</small>
          </span>
        </a>
      {/each}
    </nav>
    <div class="settings-content">
      {@render children()}
    </div>
  </div>
</div>
