<script lang="ts">
import { onDestroy, onMount } from "svelte";
import {
  ApiError,
  api,
  formatMs,
  formatNumber,
  formatRelative,
  formatTokens,
  formatUsd,
  type StatsGroup,
  type StatsResponse,
  type UpstreamStatus,
} from "#lib/api";
import { fmt, stackSeries } from "#lib/charts";
import Icon from "#lib/components/Icon.svelte";
import LiveMetrics from "#lib/components/LiveMetrics.svelte";
import RangePicker from "#lib/components/RangePicker.svelte";
import TimeChart from "#lib/components/TimeChart.svelte";
import { setRange, timeRange } from "#lib/range.svelte";

let stats = $state<StatsResponse | null>(null);
let upstreams = $state<UpstreamStatus[]>([]);
let loading = $state(true);
let refreshing = $state(false);
let error = $state("");
let lastUpdated = $state(0);
let timer: ReturnType<typeof setInterval> | undefined;

async function load(options: { silent?: boolean } = {}) {
  if (!options.silent) refreshing = true;
  try {
    const tz = new Date().getTimezoneOffset();
    const [statsResult, upstreamResult] = await Promise.all([
      api<StatsResponse>(`/api/stats?range=${timeRange.value}&limit=1&tz=${tz}`),
      api<{ upstreams: UpstreamStatus[] }>("/api/upstreams"),
    ]);
    stats = statsResult;
    upstreams = upstreamResult.upstreams;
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
  }, 15_000);
});

onDestroy(() => {
  if (timer) clearInterval(timer);
});

const times = $derived(stats?.series.map((p) => p.t) ?? []);
const priced = $derived(Object.keys(stats?.prices ?? {}).length > 0);

function tps(group: StatsGroup): string {
  return group.avgTokensPerSec === null ? "—" : group.avgTokensPerSec.toFixed(1);
}
</script>

<svelte:head>
  <title>Overview · AI Gateway</title>
</svelte:head>

<div class="page">
  <div class="page-header">
    <div>
      <h1 class="page-title">Overview</h1>
      <p class="page-subtitle">
        Requests, tokens, cost, latency, and GPU time across every private upstream.
      </p>
    </div>
    <div class="header-actions">
      <RangePicker value={timeRange.value} onchange={(r) => { setRange(r); void load(); }} />
      <button
        class="btn btn-icon"
        onclick={() => load()}
        disabled={refreshing}
        title="Refresh"
        aria-label="Refresh analytics"
      >
        {#if refreshing}<div class="spinner"></div>{:else}<Icon name="refresh" size={15} />{/if}
      </button>
    </div>
  </div>

  {#if error}
    <div class="notice notice-err" role="alert"><Icon name="alert" size={15} /><span>{error}</span></div>
  {/if}

  {#if upstreams.length > 0}
    <div class="upstream-mini-grid">
      {#each upstreams as upstream}
        <a class="upstream-mini" href="/settings/upstreams">
          <span class={upstream.health.ok ? "dot" : "dot err"}></span>
          <div style="min-width:0;flex:1">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <span style="font-weight:550;font-size:13px">{upstream.name}</span>
              {#if upstream.default}<span class="badge badge-accent">default</span>{/if}
              {#if upstream.audio}<span class="badge badge-purple">audio</span>{/if}
            </div>
            <div style="font-size:11.5px;color:var(--text-faint);margin-top:2px">
              {upstream.models.length} {upstream.models.length === 1 ? "model" : "models"} · {upstream.bindingConfigured ? "VPC binding" : upstream.binding ? "binding missing" : "direct URL"}
            </div>
          </div>
          <div style="text-align:right;font-size:11.5px;color:var(--text-muted);font-family:var(--mono)">
            {upstream.health.ok ? `${upstream.health.latencyMs}ms` : "offline"}
          </div>
        </a>
      {/each}
    </div>
  {/if}

  {#if loading}
    <div class="loading-screen" style="min-height:200px">
      <div style="display:flex;align-items:center;gap:10px"><div class="spinner"></div>Loading analytics…</div>
    </div>
  {:else if stats}
    <div class="stat-grid">
      <div class="stat-card">
        <div class="stat-top"><span>Requests</span><span class="stat-icon"><Icon name="activity" size={15} /></span></div>
        <div class="stat-value">{formatNumber(stats.summary.requests)}</div>
        <div class="stat-foot">
          {#if stats.summary.errors > 0}
            <span style="color:var(--red)">{stats.summary.errors} errors</span><span class="sep">·</span><span>{fmt.percent(stats.summary.successRate)} ok</span>
          {:else}<span>No errors</span>{/if}
        </div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>Tokens</span><span class="stat-icon"><Icon name="tokens" size={15} /></span></div>
        <div class="stat-value">{formatTokens(stats.summary.totalTokens)}</div>
        <div class="stat-foot">
          <span>{formatTokens(stats.summary.inputTokens)} in</span><span class="sep">·</span><span>{formatTokens(stats.summary.outputTokens)} out</span>
        </div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>Time to first token</span><span class="stat-icon"><Icon name="zap" size={15} /></span></div>
        <div class="stat-value">{formatMs(stats.summary.p50TtftMs)}</div>
        <div class="stat-foot"><span>p50</span><span class="sep">·</span><span>p95 {formatMs(stats.summary.p95TtftMs)}</span></div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>Duration</span><span class="stat-icon"><Icon name="clock" size={15} /></span></div>
        <div class="stat-value">{formatMs(stats.summary.p50Ms)}</div>
        <div class="stat-foot"><span>p50</span><span class="sep">·</span><span>p95 {formatMs(stats.summary.p95Ms)}</span></div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>Generation speed</span><span class="stat-icon"><Icon name="activity" size={15} /></span></div>
        <div class="stat-value">{stats.summary.p50TokensPerSec > 0 ? stats.summary.p50TokensPerSec.toFixed(1) : "—"}<small>tok/s</small></div>
        <div class="stat-foot"><span>p50</span><span class="sep">·</span><span>avg {stats.summary.avgTokensPerSec > 0 ? stats.summary.avgTokensPerSec.toFixed(1) : "—"}</span></div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>Prompt cache</span><span class="stat-icon"><Icon name="check" size={15} /></span></div>
        <div class="stat-value">{stats.summary.inputTokens > 0 ? fmt.percent(stats.summary.cacheRate) : "—"}</div>
        <div class="stat-foot"><span>{formatTokens(stats.summary.cachedTokens)} cached input tokens</span></div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>GPU busy time</span><span class="stat-icon"><Icon name="upstreams" size={15} /></span></div>
        <div class="stat-value">{stats.summary.busyMs > 0 ? fmt.duration(stats.summary.busyMs) : "—"}</div>
        <div class="stat-foot"><span>Summed request duration</span></div>
      </div>
      <a class="stat-card stat-card-link" href={priced ? "/analytics#cost" : "/settings/pricing"}>
        <div class="stat-top"><span>Cost equivalent</span><span class="stat-icon"><Icon name="tokens" size={15} /></span></div>
        <div class="stat-value">{priced ? formatUsd(stats.summary.costUsd) : "—"}</div>
        <div class="stat-foot">
          {#if !priced}
            <span style="color:var(--accent)">Set prices to see cost</span>
          {:else if stats.summary.requests > 0}
            <span>{formatUsd(stats.summary.costUsd / stats.summary.requests)} per request</span>
          {:else}<span>No traffic</span>{/if}
        </div>
      </a>
    </div>

    <h2 class="section-title">Live</h2>
    <LiveMetrics compact />

    <div class="grid-2">
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Requests by model</div><div class="card-subtitle">Requests per bucket, top models</div></div>
          <div class="chart-figure">{formatNumber(stats.summary.requests)}<small>requests</small></div>
        </div>
        <TimeChart label="Requests by model" {times} bucketMs={stats.bucketMs} series={stackSeries(stats.stacks.model, "requests")} />
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Cost equivalent by model</div><div class="card-subtitle">What this traffic would cost at your prices</div></div>
          <div class="chart-figure">{priced ? formatUsd(stats.summary.costUsd) : "—"}<small>{priced ? "total" : "no prices set"}</small></div>
        </div>
        {#if priced}
          <TimeChart label="Cost equivalent by model" {times} bucketMs={stats.bucketMs} format={fmt.usd} series={stackSeries(stats.stacks.model, "cost")} />
        {:else}
          <div class="empty"><strong>No prices set</strong><a href="/settings/pricing">Set a price per million tokens</a> for each model to see what this traffic would cost.</div>
        {/if}
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Input and output tokens</div><div class="card-subtitle">Tokens per bucket</div></div>
          <div class="chart-figure">{formatTokens(stats.summary.totalTokens)}<small>tokens</small></div>
        </div>
        <TimeChart
          label="Input and output tokens"
          {times}
          bucketMs={stats.bucketMs}
          format={fmt.tokens}
          series={[
            { label: "Input", color: "#3e3e3e", values: stats.series.map((p) => p.inputTokens) },
            { label: "Output", color: "#0070f3", values: stats.series.map((p) => p.outputTokens) },
          ]}
        />
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">GPU busy time</div><div class="card-subtitle">Time each upstream spent serving requests</div></div>
          <div class="chart-figure">{stats.summary.busyMs > 0 ? fmt.duration(stats.summary.busyMs) : "0"}<small>busy</small></div>
        </div>
        <TimeChart label="GPU busy time by upstream" {times} bucketMs={stats.bucketMs} format={fmt.duration} series={stackSeries(stats.stacks.upstream, "busyMs")} />
      </div>
    </div>

    {#each [{ title: "Models", subtitle: "Usage by routed model", rows: stats.models, empty: "No model traffic yet" }, { title: "API keys", subtitle: "Usage by API key", rows: stats.keys, empty: "No API key usage yet" }] as table}
      <div class="card card-flush">
        <div class="card-header" style="padding:18px 20px 0;margin-bottom:10px">
          <div><div class="card-title">{table.title}</div><div class="card-subtitle">{table.subtitle}</div></div>
        </div>
        {#if table.rows.length === 0}
          <div class="empty"><strong>{table.empty}</strong>Requests show up here once they reach the gateway.</div>
        {:else}
          <div class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th class="num">Requests</th>
                  <th class="num hide-mobile">Errors</th>
                  <th class="num">Tokens</th>
                  <th class="num hide-mobile">Avg tok/s</th>
                  <th class="num hide-mobile">P50 duration</th>
                  <th class="num">P50 TTFT</th>
                  <th class="num hide-mobile">Busy</th>
                  {#if priced}<th class="num">Cost</th>{/if}
                  <th class="num hide-mobile">Last used</th>
                </tr>
              </thead>
              <tbody>
                {#each table.rows as row}
                  <tr>
                    <td class="mono" style="font-size:12px">{row.key}</td>
                    <td class="num">{formatNumber(row.requests)}</td>
                    <td class="num hide-mobile" style={row.errors > 0 ? "color:var(--red)" : ""}>{row.errors}</td>
                    <td class="num">{formatTokens(row.inputTokens + row.outputTokens)}</td>
                    <td class="num hide-mobile">{tps(row)}</td>
                    <td class="num hide-mobile">{formatMs(row.p50Ms)}</td>
                    <td class="num">{formatMs(row.p50TtftMs)}</td>
                    <td class="num hide-mobile">{fmt.duration(row.busyMs)}</td>
                    {#if priced}<td class="num">{formatUsd(row.costUsd)}</td>{/if}
                    <td class="num hide-mobile muted">{formatRelative(row.lastTs)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </div>
    {/each}

    <div class="overview-links">
      <a class="btn" href="/analytics"><Icon name="activity" size={14} />All analytics</a>
      <a class="btn" href="/logs"><Icon name="docs" size={14} />Request logs</a>
      <span class="faint" style="font-size:12px">Updated {formatRelative(lastUpdated)} · refreshes every 15s</span>
    </div>
  {/if}
</div>
