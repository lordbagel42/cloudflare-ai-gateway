<script lang="ts">
import { ENDPOINTS, PERIODS, type ScopeDraft } from "#lib/scope";

let {
  draft = $bindable(),
  models = [],
  upstreams = [],
}: { draft: ScopeDraft; models?: string[]; upstreams?: string[] } = $props();

const chosen = $derived(
  new Set(
    draft.models
      .split(/[\s,]+/)
      .map((m) => m.trim())
      .filter(Boolean),
  ),
);

function toggleModel(model: string) {
  const next = new Set(chosen);
  if (next.has(model)) next.delete(model);
  else next.add(model);
  draft.models = [...next].join(", ");
}

function toggle(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}
</script>

<div class="scope-editor">
  <label class="check observe-grant">
    <input type="checkbox" bind:checked={draft.observability} />
    <span><strong>Reads logs</strong> <span class="faint">· logs, runs, traces, and stats for the gw CLI, the MCP server, and debugging agents. Includes captured prompts and audio.</span></span>
  </label>
  <label class="check observe-grant">
    <input type="checkbox" bind:checked={draft.admin} />
    <span><strong>Admin</strong> <span class="faint">· also manages API keys and prices, as gw tokens and gw prices do. Treat this key like your password.</span></span>
  </label>
  <label class="field">
    <span class="field-label">Reports metrics as host <span class="faint">· for gw agent on a model machine, such as legion; leave empty otherwise</span></span>
    <input class="input mono" placeholder="Not a host agent" bind:value={draft.host} />
  </label>
  <label class="field">
    <span class="field-label">Models <span class="faint">· ids or patterns like qwen3-*; empty allows all</span></span>
    <input class="input" placeholder="Any model" bind:value={draft.models} />
  </label>
  {#if models.length > 0}
    <div class="chips">
      {#each models as model}
        <button type="button" class={["chip", "chip-toggle", { on: chosen.has(model) }]} onclick={() => toggleModel(model)}>{model}</button>
      {/each}
    </div>
  {/if}

  <div class="scope-grid">
    <fieldset class="field">
      <legend class="field-label">Endpoints <span class="faint">· none checked allows all</span></legend>
      <div class="check-grid">
        {#each ENDPOINTS as endpoint}
          <label class="check">
            <input type="checkbox" checked={draft.endpoints.includes(endpoint.value)} onchange={() => (draft.endpoints = toggle(draft.endpoints, endpoint.value))} />
            {endpoint.label}
          </label>
        {/each}
      </div>
    </fieldset>
    <fieldset class="field">
      <legend class="field-label">Hosts <span class="faint">· none checked allows all</span></legend>
      <div class="check-grid">
        {#each upstreams as upstream}
          <label class="check">
            <input type="checkbox" checked={draft.upstreams.includes(upstream)} onchange={() => (draft.upstreams = toggle(draft.upstreams, upstream))} />
            <span class="mono">{upstream}</span>
          </label>
        {/each}
      </div>
    </fieldset>
  </div>

  <div class="form-row scope-limits">
    <label class="field">
      <span class="field-label">Token budget</span>
      <input class="input" inputmode="numeric" placeholder="Unlimited" bind:value={draft.budgetTokens} />
    </label>
    <label class="field">
      <span class="field-label">Request budget</span>
      <input class="input" inputmode="numeric" placeholder="Unlimited" bind:value={draft.budgetRequests} />
    </label>
    <label class="field">
      <span class="field-label">Budget window</span>
      <select class="select" bind:value={draft.period}>
        {#each PERIODS as period}<option value={period.value}>{period.label}</option>{/each}
      </select>
    </label>
  </div>
  <div class="form-row scope-limits">
    <label class="field">
      <span class="field-label">Requests per minute</span>
      <input class="input" inputmode="numeric" placeholder="Unlimited" bind:value={draft.rpm} />
    </label>
    <label class="field">
      <span class="field-label">Max output tokens</span>
      <input class="input" inputmode="numeric" placeholder="No cap" bind:value={draft.maxOutput} />
    </label>
    <label class="field">
      <span class="field-label">Allowed IPs</span>
      <input class="input" placeholder="Any, or 1.2.3.4, 10.0.0.0/8" bind:value={draft.ips} />
    </label>
  </div>
</div>
