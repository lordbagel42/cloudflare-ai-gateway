<script lang="ts">
import { onDestroy, onMount } from "svelte";
import {
  ApiError,
  api,
  formatBytes,
  formatMs,
  formatNumber,
  formatRelative,
  formatTokens,
  formatUsd,
  type Price,
  type StatsGroup,
  type StatsResponse,
} from "#lib/api";
import { type BarItem, colorFor, fmt, OTHER_COLOR, stackSeries } from "#lib/charts";
import BarList from "#lib/components/BarList.svelte";
import Heatmap from "#lib/components/Heatmap.svelte";
import Histogram from "#lib/components/Histogram.svelte";
import Icon from "#lib/components/Icon.svelte";
import RangePicker from "#lib/components/RangePicker.svelte";
import Scatter from "#lib/components/Scatter.svelte";
import TimeChart from "#lib/components/TimeChart.svelte";
import { setRange, timeRange } from "#lib/range.svelte";

let stats = $state<StatsResponse | null>(null);
let loading = $state(true);
let refreshing = $state(false);
let error = $state("");
let lastUpdated = $state(0);
let timer: ReturnType<typeof setInterval> | undefined;

async function load(options: { silent?: boolean } = {}) {
  if (!options.silent) refreshing = true;
  try {
    const tz = new Date().getTimezoneOffset();
    stats = await api<StatsResponse>(
      `/api/stats?range=${timeRange.value}&limit=1&tz=${tz}`,
    );
    lastUpdated = Date.now();
    error = "";
  } catch (err) {
    error = err instanceof ApiError ? err.message : "Could not load analytics.";
  } finally {
    loading = false;
    refreshing = false;
  }
}

onMount(() => {
  void load();
  timer = setInterval(() => {
    if (!document.hidden) void load({ silent: true });
  }, 30_000);
});
onDestroy(() => timer && clearInterval(timer));

const times = $derived(stats?.series.map((p) => p.t) ?? []);
const series = $derived(stats?.series ?? []);

const modelColor = $derived.by(() => {
  const keys = stats?.stacks.model.keys ?? [];
  return (model: string | null) => {
    const index = keys.indexOf(model ?? "(none)");
    return index === -1 ? OTHER_COLOR : colorFor(keys[index] ?? "", index);
  };
});

function bars(groups: StatsGroup[], detail?: (g: StatsGroup) => string): BarItem[] {
  return groups.map((g) => ({ label: g.key, value: g.requests, detail: detail?.(g) }));
}

let editingPrices = $state(false);
let priceDraft = $state<Record<string, { input: string; cached: string; output: string }>>({});
let savingPrices = $state(false);

function openPrices() {
  if (!stats) return;
  const models = new Set([...stats.models.map((m) => m.key), ...Object.keys(stats.prices)]);
  models.delete("(none)");
  const draft: typeof priceDraft = {};
  for (const model of [...models].sort()) {
    const p = stats.prices[model];
    draft[model] = {
      input: p ? String(p.input) : "",
      cached: p ? String(p.cached) : "",
      output: p ? String(p.output) : "",
    };
  }
  priceDraft = draft;
  editingPrices = true;
}

async function savePrices() {
  savingPrices = true;
  const prices: Record<string, Price> = {};
  for (const [model, d] of Object.entries(priceDraft)) {
    if (!d.input && !d.cached && !d.output) continue;
    const input = Number(d.input) || 0;
    prices[model] = { input, cached: d.cached === "" ? input : Number(d.cached) || 0, output: Number(d.output) || 0 };
  }
  try {
    await api("/api/prices", { method: "PUT", body: JSON.stringify({ prices }) });
    editingPrices = false;
    await load();
  } catch (err) {
    error = err instanceof ApiError ? err.message : "Could not save prices.";
  } finally {
    savingPrices = false;
  }
}

const costByModel = $derived(
  (stats?.models ?? [])
    .filter((m) => m.costUsd > 0)
    .sort((a, b) => b.costUsd - a.costUsd)
    .map((m) => ({ label: m.key, value: m.costUsd, detail: `${formatTokens(m.inputTokens + m.outputTokens)} tok` })),
);
const priced = $derived(Object.keys(stats?.prices ?? {}).length > 0);

const errorPct = (g: StatsGroup) =>
  g.errors > 0 ? `${Math.round((g.errors / g.requests) * 100)}% err` : "";
</script>

<svelte:head>
  <title>Analytics · AI Gateway</title>
</svelte:head>

<div class="page">
  <div class="page-header">
    <div>
      <h1 class="page-title">Analytics</h1>
      <p class="page-subtitle">
        Every metric the gateway records, by time, distribution, and dimension.
        {#if lastUpdated}Updated {formatRelative(lastUpdated)}.{/if}
      </p>
    </div>
    <div class="header-actions">
      <RangePicker value={timeRange.value} onchange={(r) => { setRange(r); void load(); }} />
      <button class="btn btn-icon" onclick={() => load()} disabled={refreshing} title="Refresh" aria-label="Refresh analytics">
        {#if refreshing}<div class="spinner"></div>{:else}<Icon name="refresh" size={15} />{/if}
      </button>
    </div>
  </div>

  {#if error}
    <div class="notice notice-err" role="alert"><Icon name="alert" size={15} /><span>{error}</span></div>
  {/if}

  {#if loading}
    <div class="loading-screen" style="min-height:200px">
      <div style="display:flex;align-items:center;gap:10px"><div class="spinner"></div>Loading analytics…</div>
    </div>
  {:else if stats}

    <h2 class="section-title">Traffic</h2>
    <div class="grid-2">
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Requests by status</div><div class="card-subtitle">Successful, client errors, and upstream failures</div></div>
          <div class="chart-figure">{fmt.percent(stats.summary.successRate)}<small>success</small></div>
        </div>
        <TimeChart label="Requests by status" {times} bucketMs={stats.bucketMs} series={[
          { label: "2xx", color: "#45d483", values: series.map((p) => p.s2xx) },
          { label: "4xx", color: "#f5a524", values: series.map((p) => p.s4xx) },
          { label: "5xx", color: "#ff6166", values: series.map((p) => p.s5xx) },
        ]} />
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Error rate</div><div class="card-subtitle">Share of requests that failed</div></div>
          <div class="chart-figure">{fmt.percent(stats.summary.errorRate)}<small>{stats.summary.errors} errors</small></div>
        </div>
        <TimeChart label="Error rate" mode="line" {times} bucketMs={stats.bucketMs} format={fmt.percent} series={[
          { label: "Error rate", color: "#ff6166", values: series.map((p) => (p.requests > 0 ? p.errors / p.requests : null)) },
        ]} />
      </div>
      <div class="card chart-card">
        <div class="card-header"><div><div class="card-title">Requests by upstream</div><div class="card-subtitle">Which model host served each request</div></div></div>
        <TimeChart label="Requests by upstream" {times} bucketMs={stats.bucketMs} series={stackSeries(stats.stacks.upstream, "requests")} />
      </div>
      <div class="card chart-card">
        <div class="card-header"><div><div class="card-title">Requests by endpoint</div><div class="card-subtitle">Chat, audio, decisions, and native llama.cpp routes</div></div></div>
        <TimeChart label="Requests by endpoint" {times} bucketMs={stats.bucketMs} series={stackSeries(stats.stacks.endpoint, "requests")} />
      </div>
      <div class="card chart-card">
        <div class="card-header"><div><div class="card-title">Requests by API token</div><div class="card-subtitle">Which client sent each request</div></div></div>
        <TimeChart label="Requests by API token" {times} bucketMs={stats.bucketMs} series={stackSeries(stats.stacks.key, "requests")} />
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Streaming</div><div class="card-subtitle">Streamed versus buffered responses</div></div>
          <div class="chart-figure">{fmt.percent(stats.summary.streamRate)}<small>streamed</small></div>
        </div>
        <TimeChart label="Streaming" {times} bucketMs={stats.bucketMs} series={[
          { label: "Streamed", color: "#0070f3", values: series.map((p) => p.streamed) },
          { label: "Buffered", color: "#3e3e3e", values: series.map((p) => p.requests - p.streamed) },
        ]} />
      </div>
    </div>

    <h2 class="section-title">Latency</h2>
    <div class="grid-2">
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Request duration</div><div class="card-subtitle">p50, p95, and average per bucket</div></div>
          <div class="chart-figure">{formatMs(stats.summary.p50Ms)}<small>p50 · p99 {formatMs(stats.summary.p99Ms)} · max {formatMs(stats.summary.maxMs)}</small></div>
        </div>
        <TimeChart label="Request duration" mode="line" {times} bucketMs={stats.bucketMs} format={fmt.ms} series={[
          { label: "p50", color: "#0070f3", values: series.map((p) => (p.requests > 0 ? p.p50Ms : null)) },
          { label: "p95", color: "#bf7af0", dashed: true, values: series.map((p) => (p.requests > 0 ? p.p95Ms : null)) },
          { label: "avg", color: "#707070", values: series.map((p) => (p.requests > 0 ? p.avgMs : null)) },
        ]} />
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Time to first token</div><div class="card-subtitle">p50 and p95 per bucket</div></div>
          <div class="chart-figure">{formatMs(stats.summary.p50TtftMs)}<small>p50 · p99 {formatMs(stats.summary.p99TtftMs)}</small></div>
        </div>
        <TimeChart label="Time to first token" mode="line" {times} bucketMs={stats.bucketMs} format={fmt.ms} series={[
          { label: "p50", color: "#0070f3", values: series.map((p) => p.p50TtftMs) },
          { label: "p95", color: "#bf7af0", dashed: true, values: series.map((p) => p.p95TtftMs) },
        ]} />
      </div>
      <div class="card chart-card">
        <div class="card-header"><div><div class="card-title">Duration distribution</div><div class="card-subtitle">How long requests took</div></div></div>
        <Histogram bins={stats.histograms.latency} format={fmt.duration} />
      </div>
      <div class="card chart-card">
        <div class="card-header"><div><div class="card-title">TTFT distribution</div><div class="card-subtitle">How long until the first token arrived</div></div></div>
        <Histogram bins={stats.histograms.ttft} format={fmt.duration} color="#bf7af0" />
      </div>
    </div>

    <h2 class="section-title">Throughput and capacity</h2>
    <div class="grid-2">
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Generation speed</div><div class="card-subtitle">Median output tokens per second</div></div>
          <div class="chart-figure">{stats.summary.p50TokensPerSec > 0 ? stats.summary.p50TokensPerSec.toFixed(1) : "—"}<small>tok/s p50</small></div>
        </div>
        <TimeChart label="Generation speed" mode="line" {times} bucketMs={stats.bucketMs} format={fmt.tps} series={[
          { label: "tok/s", color: "#45d483", values: series.map((p) => p.p50TokensPerSec) },
        ]} />
      </div>
      <div class="card chart-card">
        <div class="card-header"><div><div class="card-title">Speed distribution</div><div class="card-subtitle">Output tokens per second per request</div></div></div>
        <Histogram bins={stats.histograms.tokensPerSec} format={fmt.tps} color="#45d483" />
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Tokens by model</div><div class="card-subtitle">Input plus output tokens</div></div>
          <div class="chart-figure">{formatTokens(stats.summary.totalTokens)}<small>tokens</small></div>
        </div>
        <TimeChart label="Tokens by model" {times} bucketMs={stats.bucketMs} format={fmt.tokens} series={stackSeries(stats.stacks.model, "tokens")} />
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Prompt cache</div><div class="card-subtitle">Input tokens reused from the KV cache</div></div>
          <div class="chart-figure">{stats.summary.inputTokens > 0 ? fmt.percent(stats.summary.cacheRate) : "—"}<small>hit rate</small></div>
        </div>
        <TimeChart label="Prompt cache" {times} bucketMs={stats.bucketMs} format={fmt.tokens} series={[
          { label: "Cached", color: "#45d483", values: series.map((p) => Math.min(p.cachedTokens, p.inputTokens)) },
          { label: "Processed", color: "#3e3e3e", values: series.map((p) => Math.max(0, p.inputTokens - p.cachedTokens)) },
        ]} />
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Peak concurrency</div><div class="card-subtitle">Most requests in flight at once</div></div>
          <div class="chart-figure">{stats.summary.peakConcurrency}<small>max</small></div>
        </div>
        <TimeChart label="Peak concurrency" {times} bucketMs={stats.bucketMs} series={[
          { label: "In flight", color: "#f5a524", values: series.map((p) => p.peakConcurrency) },
        ]} />
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">GPU busy time by model</div><div class="card-subtitle">Time spent serving each model</div></div>
          <div class="chart-figure">{stats.summary.busyMs > 0 ? fmt.duration(stats.summary.busyMs) : "0"}<small>busy</small></div>
        </div>
        <TimeChart label="GPU busy time by model" {times} bucketMs={stats.bucketMs} format={fmt.duration} series={stackSeries(stats.stacks.model, "busyMs")} />
      </div>
    </div>

    <h2 class="section-title">Agents and cost</h2>
    <div class="grid-2">
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Cost equivalent by model</div><div class="card-subtitle">What this traffic would cost at the prices you set</div></div>
          <div class="chart-head-actions">
            <div class="chart-figure">{priced ? formatUsd(stats.summary.costUsd) : "—"}<small>{priced ? "equivalent" : "no prices set"}</small></div>
            <button class="btn btn-sm" onclick={openPrices}>Prices</button>
          </div>
        </div>
        {#if editingPrices}
          <div class="price-editor">
            <div class="price-row price-head"><span>Model</span><span>Input</span><span>Cached</span><span>Output</span></div>
            {#each Object.keys(priceDraft) as model}
              <div class="price-row">
                <span class="mono price-model" title={model}>{model}</span>
                <input class="input input-sm" inputmode="decimal" placeholder="0" aria-label="{model} input price" bind:value={priceDraft[model].input} />
                <input class="input input-sm" inputmode="decimal" placeholder="= input" aria-label="{model} cached price" bind:value={priceDraft[model].cached} />
                <input class="input input-sm" inputmode="decimal" placeholder="0" aria-label="{model} output price" bind:value={priceDraft[model].output} />
              </div>
            {:else}
              <div class="chart-empty static">No models yet</div>
            {/each}
            <div class="price-actions">
              <span class="muted">USD per million tokens. Empty rows are free.</span>
              <button class="btn btn-sm" onclick={() => (editingPrices = false)}>Cancel</button>
              <button class="btn btn-sm btn-primary" onclick={savePrices} disabled={savingPrices}>Save</button>
            </div>
          </div>
        {:else}
          <TimeChart label="Cost equivalent by model" {times} bucketMs={stats.bucketMs} format={fmt.usd} series={stackSeries(stats.stacks.model, "cost")} />
        {/if}
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Tool calls</div><div class="card-subtitle">Function calls the models emitted</div></div>
          <div class="chart-figure">{formatNumber(stats.summary.toolCalls)}<small>in {formatNumber(stats.summary.toolRequests)} requests</small></div>
        </div>
        <TimeChart label="Tool calls" {times} bucketMs={stats.bucketMs} series={[
          { label: "Tool calls", color: "#f5a524", values: series.map((p) => p.toolCalls) },
        ]} />
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Tools</div><div class="card-subtitle">Calls per tool, and how many requests used it</div></div>
          <div class="chart-figure">{stats.summary.avgMessages > 0 ? stats.summary.avgMessages.toFixed(1) : "—"}<small>msgs/request · max {stats.summary.maxMessages}</small></div>
        </div>
        <BarList items={stats.tools.map((t) => ({ label: t.name, value: t.calls, detail: `${t.requests} req` }))} empty="No tool calls in this range" />
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Reasoning</div><div class="card-subtitle">Thinking mode and requested effort</div></div>
          <div class="chart-figure">{fmt.percent(stats.summary.thinkingRate)}<small>thought{#if stats.summary.reasoningTokens > 0}&nbsp;· {formatTokens(stats.summary.reasoningTokens)} reasoning tokens{/if}</small></div>
        </div>
        <div class="split-lists">
          <div><div class="list-label">Thinking</div><BarList items={bars(stats.thinking)} empty="Not reported" limit={4} /></div>
          <div><div class="list-label">Effort</div><BarList items={bars(stats.efforts)} empty="Not requested" limit={6} /></div>
        </div>
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Cost by model</div><div class="card-subtitle">Equivalent spend per model</div></div>
        </div>
        <BarList items={costByModel} format={fmt.usd} empty={priced ? "No priced traffic in this range" : "Set prices to see cost by model"} />
      </div>
      <div class="card chart-card">
        <div class="card-header"><div><div class="card-title">Cost by API token</div><div class="card-subtitle">Equivalent spend per client</div></div></div>
        <BarList items={stats.keys.filter((k) => k.costUsd > 0).sort((a, b) => b.costUsd - a.costUsd).map((k) => ({ label: k.key, value: k.costUsd, detail: `${formatNumber(k.requests)} req` }))} format={fmt.usd} empty={priced ? "No priced traffic in this range" : "Set prices to see cost by token"} />
      </div>
    </div>

    <h2 class="section-title">Payloads</h2>
    <div class="grid-2">
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Bandwidth</div><div class="card-subtitle">Request and response bytes through the tunnel</div></div>
          <div class="chart-figure">{formatBytes(stats.summary.requestBytes + stats.summary.responseBytes)}<small>{formatBytes(stats.summary.requestBytes)} up · {formatBytes(stats.summary.responseBytes)} down</small></div>
        </div>
        <TimeChart label="Bandwidth" {times} bucketMs={stats.bucketMs} format={fmt.bytes} series={[
          { label: "Request", color: "#3e3e3e", values: series.map((p) => p.requestBytes) },
          { label: "Response", color: "#0070f3", values: series.map((p) => p.responseBytes) },
        ]} />
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Audio</div><div class="card-subtitle">Seconds of speech transcribed or generated</div></div>
          <div class="chart-figure">{fmt.seconds(stats.summary.audioSeconds)}<small>audio</small></div>
        </div>
        <TimeChart label="Audio seconds" {times} bucketMs={stats.bucketMs} format={fmt.seconds} series={[
          { label: "Audio", color: "#bf7af0", values: series.map((p) => p.audioSeconds) },
        ]} />
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Prompt size</div><div class="card-subtitle">Input tokens per request</div></div>
          <div class="chart-figure">{formatTokens(stats.summary.avgInputTokens)}<small>avg</small></div>
        </div>
        <Histogram bins={stats.histograms.inputTokens} format={fmt.tokens} color="#707070" />
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Completion size</div><div class="card-subtitle">Output tokens per request</div></div>
          <div class="chart-figure">{formatTokens(stats.summary.avgOutputTokens)}<small>avg</small></div>
        </div>
        <Histogram bins={stats.histograms.outputTokens} format={fmt.tokens} />
      </div>
    </div>

    <h2 class="section-title">Correlations</h2>
    <div class="grid-2">
      <div class="card chart-card">
        <div class="card-header"><div><div class="card-title">Prompt size vs. TTFT</div><div class="card-subtitle">Prefill cost; colored by model</div></div></div>
        <Scatter
          xLabel="Input tokens"
          yLabel="TTFT"
          xFormat={fmt.tokens}
          yFormat={fmt.ms}
          points={stats.scatter.filter((p) => p.ttftMs !== null).map((p) => ({ x: p.inputTokens, y: p.ttftMs ?? 0, color: modelColor(p.model), title: `${p.model ?? "—"} · ${p.status}` }))}
        />
      </div>
      <div class="card chart-card">
        <div class="card-header"><div><div class="card-title">Completion size vs. duration</div><div class="card-subtitle">Decode cost; colored by model</div></div></div>
        <Scatter
          xLabel="Output tokens"
          yLabel="Duration"
          xFormat={fmt.tokens}
          yFormat={fmt.duration}
          points={stats.scatter.map((p) => ({ x: p.outputTokens, y: p.ms, color: modelColor(p.model), title: `${p.model ?? "—"} · ${p.status}` }))}
        />
      </div>
    </div>

    <h2 class="section-title">When</h2>
    <div class="card chart-card">
      <div class="card-header"><div><div class="card-title">Activity by weekday and hour</div><div class="card-subtitle">Requests in your local time zone</div></div></div>
      <Heatmap cells={stats.heatmap} />
    </div>

    <h2 class="section-title">Breakdowns</h2>
    <div class="grid-3">
      <div class="card chart-card">
        <div class="card-header"><div><div class="card-title">Status codes</div></div></div>
        <BarList items={stats.statuses.map((x) => ({ label: String(x.status), value: x.count, color: x.status >= 500 || x.status === 0 ? "#ff6166" : x.status >= 400 ? "#f5a524" : "#45d483" }))} />
      </div>
      <div class="card chart-card">
        <div class="card-header"><div><div class="card-title">Error types</div></div></div>
        <BarList items={bars(stats.errorTypes).map((x) => ({ ...x, color: "#ff6166" }))} empty="No errors in this range" />
      </div>
      <div class="card chart-card">
        <div class="card-header"><div><div class="card-title">Stop reasons</div></div></div>
        <BarList items={bars(stats.stopReasons)} empty="No finished generations" />
      </div>
      <div class="card chart-card">
        <div class="card-header"><div><div class="card-title">Clients</div></div></div>
        <BarList items={bars(stats.clients, errorPct)} />
      </div>
      <div class="card chart-card">
        <div class="card-header"><div><div class="card-title">Routes</div></div></div>
        <BarList items={bars(stats.paths, (g) => formatMs(g.p50Ms))} />
      </div>
      <div class="card chart-card">
        <div class="card-header"><div><div class="card-title">Auth methods</div></div></div>
        <BarList items={bars(stats.authKinds)} />
      </div>
    </div>

    {#each [{ title: "Upstreams", rows: stats.upstreams }, { title: "Endpoints", rows: stats.endpoints }, { title: "Models", rows: stats.models }] as table}
      <div class="card card-flush">
        <div class="card-header" style="padding:18px 20px 0;margin-bottom:10px">
          <div><div class="card-title">{table.title}</div></div>
        </div>
        {#if table.rows.length === 0}
          <div class="empty">No traffic in this range.</div>
        {:else}
          <div class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>Name</th><th class="num">Req</th><th class="num">Errors</th>
                  <th class="num hide-mobile">Input</th><th class="num hide-mobile">Output</th><th class="num hide-mobile">Cached</th>
                  <th class="num">P50</th><th class="num hide-mobile">P95</th><th class="num hide-mobile">P50 TTFT</th>
                  <th class="num hide-mobile">tok/s</th><th class="num hide-mobile">Busy</th>
                  <th class="num hide-mobile">Tools</th>{#if priced}<th class="num hide-mobile">Cost</th>{/if}
                </tr>
              </thead>
              <tbody>
                {#each table.rows as row}
                  <tr>
                    <td class="mono" style="font-size:12px">{row.key}</td>
                    <td class="num">{formatNumber(row.requests)}</td>
                    <td class="num" style={row.errors > 0 ? "color:var(--red)" : ""}>{row.errors}</td>
                    <td class="num hide-mobile">{formatTokens(row.inputTokens)}</td>
                    <td class="num hide-mobile">{formatTokens(row.outputTokens)}</td>
                    <td class="num hide-mobile">{formatTokens(row.cachedTokens)}</td>
                    <td class="num">{formatMs(row.p50Ms)}</td>
                    <td class="num hide-mobile">{formatMs(row.p95Ms)}</td>
                    <td class="num hide-mobile">{formatMs(row.p50TtftMs)}</td>
                    <td class="num hide-mobile">{row.avgTokensPerSec === null ? "—" : row.avgTokensPerSec.toFixed(1)}</td>
                    <td class="num hide-mobile">{fmt.duration(row.busyMs)}</td>
                    <td class="num hide-mobile">{row.toolCalls || "—"}</td>
                    {#if priced}<td class="num hide-mobile">{formatUsd(row.costUsd)}</td>{/if}
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </div>
    {/each}
  {/if}
</div>
