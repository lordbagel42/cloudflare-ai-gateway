<script lang="ts">
import { onMount } from "svelte";
import {
  ApiError,
  api,
  formatTokens,
  formatUsd,
  type Price,
  type StatsGroup,
  type StatsResponse,
} from "#lib/api";
import Icon from "#lib/components/Icon.svelte";

interface Row {
  model: string;
  input: string;
  cached: string;
  output: string;
}

let rows = $state<Row[]>([]);
let saved = $state<Record<string, Price>>({});
let usage = $state<Record<string, StatsGroup>>({});
let loading = $state(true);
let saving = $state(false);
let error = $state("");
let message = $state("");
let newModel = $state("");

const toRow = (model: string, p?: Price): Row => ({
  model,
  input: p ? String(p.input) : "",
  cached: p && p.cached !== p.input ? String(p.cached) : "",
  output: p ? String(p.output) : "",
});

async function load() {
  try {
    const tz = new Date().getTimezoneOffset();
    const [priceResult, stats] = await Promise.all([
      api<{ prices: Record<string, Price> }>("/api/prices"),
      api<StatsResponse>(`/api/stats?range=30d&limit=1&tz=${tz}`),
    ]);
    saved = priceResult.prices;
    usage = Object.fromEntries(
      stats.models.filter((m) => m.key !== "(none)").map((m) => [m.key, m]),
    );
    const models = new Set([...Object.keys(usage), ...Object.keys(saved)]);
    rows = [...models]
      .sort((a, b) => (usage[b]?.requests ?? 0) - (usage[a]?.requests ?? 0) || a.localeCompare(b))
      .map((model) => toRow(model, saved[model]));
    error = "";
  } catch (err) {
    error = err instanceof ApiError ? err.message : "Could not load prices.";
  } finally {
    loading = false;
  }
}

onMount(() => {
  void load();
});

/** The price a row would save, or null when it is empty (free). */
function priceOf(row: Row): Price | null {
  if (!row.input.trim() && !row.cached.trim() && !row.output.trim()) return null;
  const input = Number(row.input) || 0;
  return {
    input,
    cached: row.cached.trim() === "" ? input : Number(row.cached) || 0,
    output: Number(row.output) || 0,
  };
}

const invalid = $derived(
  rows.flatMap((row) =>
    [row.input, row.cached, row.output].some(
      (v) => v.trim() !== "" && !(Number(v) >= 0),
    )
      ? [row.model]
      : [],
  ),
);

const draft = $derived(
  Object.fromEntries(
    rows.flatMap((row) => {
      const price = priceOf(row);
      return price ? [[row.model, price]] : [];
    }),
  ) as Record<string, Price>,
);
const sorted = (prices: Record<string, Price>) =>
  JSON.stringify(Object.entries(prices).sort(([a], [b]) => a.localeCompare(b)));
const dirty = $derived(sorted(draft) !== sorted(saved));

/** 30-day cost of a model's traffic at the price in its row. */
function projected(row: Row): number | null {
  const price = priceOf(row);
  const used = usage[row.model];
  if (!price || !used) return null;
  const cached = Math.min(used.cachedTokens, used.inputTokens);
  return (
    ((used.inputTokens - cached) * price.input +
      cached * price.cached +
      used.outputTokens * price.output) /
    1_000_000
  );
}

const total = $derived(rows.reduce((sum, row) => sum + (projected(row) ?? 0), 0));
const unpriced = $derived(rows.filter((row) => usage[row.model] && !priceOf(row)).length);

function addModel() {
  const model = newModel.trim();
  if (!model) return;
  if (!rows.some((row) => row.model === model)) rows = [...rows, toRow(model)];
  newModel = "";
}

function clearRow(model: string) {
  rows = usage[model]
    ? rows.map((row) => (row.model === model ? toRow(model) : row))
    : rows.filter((row) => row.model !== model);
}

async function save() {
  if (saving || invalid.length) return;
  saving = true;
  error = "";
  message = "";
  try {
    const result = await api<{ prices: Record<string, Price> }>("/api/prices", {
      method: "PUT",
      body: JSON.stringify({ prices: draft }),
    });
    saved = result.prices;
    message = "Prices saved. Every cost on the dashboard now uses them, including past traffic.";
  } catch (err) {
    error = err instanceof ApiError ? err.message : "Could not save prices.";
  } finally {
    saving = false;
  }
}
</script>

<svelte:head>
  <title>Pricing · Settings · AI Gateway</title>
</svelte:head>

<div class="settings-pane">
  <div class="pane-header">
    <div>
      <h2 class="pane-title">Pricing</h2>
      <p class="pane-subtitle">
        Set what each model would cost per million tokens, such as a hosted
        provider's list price. The dashboard, the logs, and agent runs show
        cost at these prices. Past traffic is repriced when you save.
      </p>
    </div>
    <button class="btn btn-primary" onclick={save} disabled={saving || loading || !dirty || invalid.length > 0}>
      {#if saving}<div class="spinner"></div>{:else}<Icon name="check" size={15} />{/if}
      Save prices
    </button>
  </div>

  {#if error}
    <div class="notice notice-err" role="alert"><Icon name="alert" size={15} /><span>{error}</span></div>
  {/if}
  {#if message}
    <div class="notice notice-ok" role="status"><Icon name="check" size={15} /><span>{message}</span></div>
  {/if}

  {#if loading}
    <div class="loading-screen" style="min-height:180px">Loading prices…</div>
  {:else}
    <div class="stat-grid stat-grid-3">
      <div class="stat-card">
        <div class="stat-top"><span>Last 30 days at these prices</span></div>
        <div class="stat-value">{formatUsd(total)}</div>
        <div class="stat-foot"><span>{dirty ? "Includes changes you have not saved" : "At the saved prices"}</span></div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>Priced models</span></div>
        <div class="stat-value">{Object.keys(draft).length}</div>
        <div class="stat-foot"><span>of {rows.length} in use or priced</span></div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>Models without a price</span></div>
        <div class="stat-value" style={unpriced ? "color:var(--amber)" : ""}>{unpriced}</div>
        <div class="stat-foot"><span>{unpriced ? "Their traffic counts as $0" : "All traffic has a price"}</span></div>
      </div>
    </div>

    <div class="card card-flush">
      <div class="table-wrap">
        <table class="table price-table">
          <thead>
            <tr>
              <th>Model</th>
              <th class="num">Input <span class="faint">$/1M</span></th>
              <th class="num">Cached input <span class="faint">$/1M</span></th>
              <th class="num">Output <span class="faint">$/1M</span></th>
              <th class="num hide-mobile">Tokens in → out</th>
              <th class="num">Cost, 30 days</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {#each rows as row (row.model)}
              {const cost = $derived(projected(row))}
              {const used = $derived(usage[row.model])}
              <tr class={{ "row-invalid": invalid.includes(row.model) }}>
                <td class="mono price-model" title={row.model}>
                  {row.model}
                  {#if !used}<span class="badge" style="margin-left:6px">no traffic</span>{/if}
                </td>
                <td class="num"><input class="input input-sm price-input" inputmode="decimal" placeholder="0" aria-label="{row.model} input price" bind:value={row.input} /></td>
                <td class="num"><input class="input input-sm price-input" inputmode="decimal" placeholder={row.input.trim() || "same as input"} aria-label="{row.model} cached input price" bind:value={row.cached} /></td>
                <td class="num"><input class="input input-sm price-input" inputmode="decimal" placeholder="0" aria-label="{row.model} output price" bind:value={row.output} /></td>
                <td class="num hide-mobile muted">
                  {#if used}{formatTokens(used.inputTokens)} → {formatTokens(used.outputTokens)}{:else}—{/if}
                </td>
                <td class="num">
                  {#if cost !== null}{formatUsd(cost)}{:else if used}<span style="color:var(--amber)">no price</span>{:else}—{/if}
                </td>
                <td class="num">
                  <button class="btn btn-sm btn-ghost btn-icon" title="Clear price" aria-label="Clear {row.model} price" onclick={() => clearRow(row.model)} disabled={!priceOf(row) && !!used}>
                    <Icon name="trash" size={14} />
                  </button>
                </td>
              </tr>
            {:else}
              <tr><td colspan="7"><div class="empty"><strong>No models yet</strong>Models show up here once they get traffic. You can also add one below.</div></td></tr>
            {/each}
          </tbody>
        </table>
      </div>
      <form class="price-add" onsubmit={(e) => { e.preventDefault(); addModel(); }}>
        <input class="input input-sm mono" placeholder="Add a model ID, such as qwen3-4b" bind:value={newModel} aria-label="Model ID to price" />
        <button class="btn btn-sm" type="submit" disabled={!newModel.trim()}><Icon name="plus" size={14} />Add model</button>
        <span class="faint">A model with no price counts as $0.</span>
      </form>
    </div>

    <p class="faint" style="font-size:12.5px">
      Cost = (uncached input × input price + cached input × cached price + output × output price) ÷ 1,000,000.
      You can also set prices from a terminal: <span class="mono">gw prices set &lt;model&gt; &lt;input&gt; &lt;output&gt;</span>.
    </p>
  {/if}
</div>
