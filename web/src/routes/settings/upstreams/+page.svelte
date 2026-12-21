<script lang="ts">
import { onMount } from "svelte";
import { ApiError, api, formatRelative, type UpstreamStatus } from "#lib/api";
import Icon from "#lib/components/Icon.svelte";

let upstreams = $state<UpstreamStatus[]>([]);
let loading = $state(true);
let refreshing = $state(false);
let error = $state("");
let lastChecked = $state(0);

async function load(silent = false) {
  if (!silent) refreshing = true;
  try {
    const result = await api<{ upstreams: UpstreamStatus[] }>("/api/upstreams");
    upstreams = result.upstreams;
    lastChecked = Date.now();
    error = "";
  } catch (err) {
    error =
      err instanceof ApiError ? err.message : "Could not load upstream status.";
  } finally {
    loading = false;
    refreshing = false;
  }
}

onMount(() => {
  void load();
});
</script>

<svelte:head>
  <title>Upstreams · Settings · AI Gateway</title>
</svelte:head>

<div class="settings-pane">
  <div class="pane-header">
    <div>
      <h2 class="pane-title">Upstreams</h2>
      <p class="pane-subtitle">
        Private llama.cpp and audio hosts reached through Workers VPC. A request
        goes to the upstream whose model patterns match, then to live
        <span class="mono">/v1/models</span> discovery, then to the default. The list
        comes from <span class="mono">UPSTREAMS</span> in wrangler.jsonc, so a change needs a deploy.
      </p>
    </div>
    <div class="header-actions">
      <span style="font-size:11.5px;color:var(--text-faint)">
        {lastChecked ? `Checked ${formatRelative(lastChecked)}` : ""}
      </span>
      <button class="btn" onclick={() => load()} disabled={refreshing}>
        {#if refreshing}
          <div class="spinner"></div>
        {:else}
          <Icon name="refresh" size={15} />
        {/if}
        Refresh
      </button>
    </div>
  </div>

  {#if error}
    <div class="notice notice-err" role="alert">
      <Icon name="alert" size={15} />
      <span>{error}</span>
    </div>
  {/if}

  {#if loading}
    <div class="loading-screen" style="min-height:180px">Checking upstream health…</div>
  {:else if upstreams.length === 0}
    <div class="card">
      <div class="empty">
        <strong>No upstreams configured</strong>
        Set the <span class="mono">UPSTREAMS</span> variable in wrangler.jsonc.
      </div>
    </div>
  {:else}
    <div class="grid-2">
      {#each upstreams as upstream (upstream.name)}
        <div class="card upstream-card">
          <div class="upstream-head">
            <div>
              <div class="upstream-name">{upstream.name}</div>
              <div style="display:flex;gap:6px;margin-top:7px;flex-wrap:wrap">
                {#if upstream.default}
                  <span class="badge badge-accent">default route</span>
                {/if}
                {#if upstream.audio}
                  <span class="badge badge-purple">audio fallback</span>
                {/if}
                {#if upstream.bindingConfigured}
                  <span class="badge badge-ok">VPC bound</span>
                {:else if upstream.binding}
                  <span class="badge badge-warn">binding missing</span>
                {:else}
                  <span class="badge">direct URL</span>
                {/if}
              </div>
            </div>
            <span class="badge {upstream.health.ok ? 'badge-ok' : 'badge-err'}">
              <span class="dot {upstream.health.ok ? '' : 'err'}"></span>
              {upstream.health.ok ? "healthy" : "offline"}
            </span>
          </div>

          <div class="upstream-meta">
            <div>
              <div class="meta-label">Base URL</div>
              <div class="meta-value">{upstream.url}</div>
            </div>
            <div>
              <div class="meta-label">Binding</div>
              <div class="meta-value">{upstream.binding ?? "— (direct fetch)"}</div>
            </div>
            <div>
              <div class="meta-label">Health status</div>
              <div class="meta-value">
                {upstream.health.ok
                  ? `${upstream.health.status} · ${upstream.health.latencyMs}ms`
                  : upstream.health.error
                    ? upstream.health.error
                    : `${upstream.health.status} · ${upstream.health.latencyMs}ms`}
              </div>
            </div>
            <div>
              <div class="meta-label">Models</div>
              <div class="meta-value">{upstream.models.length} available</div>
            </div>
          </div>

          {#if upstream.discoveryError}
            <div class="notice" style="font-size:11.5px">
              <Icon name="alert" size={14} />
              <span>Model discovery failed: {upstream.discoveryError}</span>
            </div>
          {/if}

          {#if upstream.health.body}
            <div>
              <div class="meta-label" style="margin-bottom:5px">/health response</div>
              <div class="health-body">{upstream.health.body}</div>
            </div>
          {/if}

          <div>
            <div class="meta-label" style="margin-bottom:6px">Models</div>
            {#if upstream.models.length === 0}
              <span style="font-size:12px;color:var(--text-faint)">
                No models reported. Add explicit <span class="mono">models</span> patterns to this upstream or check its /v1/models endpoint.
              </span>
            {:else}
              <div class="chips">
                {#each upstream.models as model}
                  <span class="chip">{model}</span>
                {/each}
              </div>
            {/if}
          </div>
        </div>
      {/each}
    </div>

    <div class="notice">
      <Icon name="shield" size={15} />
      <span>
        Model hosts only need an outbound <span class="mono">cloudflared</span> tunnel and a Workers VPC service binding.
        Nothing is published to public DNS; the Worker reaches each host through <span class="mono">env.&lt;BINDING&gt;.fetch()</span>.
      </span>
    </div>
  {/if}
</div>
