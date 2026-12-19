<script lang="ts">
import { onDestroy, onMount } from "svelte";
import {
  ApiError,
  api,
  formatBytes,
  formatDate,
  formatMs,
  formatNumber,
  formatRelative,
  formatTokens,
  type StatsGroup,
  type StatsRecent,
  type StatsResponse,
  type UpstreamStatus,
} from "#lib/api";
import Icon from "#lib/components/Icon.svelte";
import TrafficChart from "#lib/components/TrafficChart.svelte";

type Range = "24h" | "7d" | "30d" | "all";
type Metric = "requests" | "tokens" | "latency";

let range = $state<Range>("24h");
let metric = $state<Metric>("requests");
let stats = $state<StatsResponse | null>(null);
let upstreams = $state<UpstreamStatus[]>([]);
let loading = $state(true);
let refreshing = $state(false);
let error = $state("");
let lastUpdated = $state(0);
let errorsOnly = $state(false);
let autoRefresh = $state(true);
let timer: ReturnType<typeof setInterval> | undefined;

const ranges: Array<{ value: Range; label: string }> = [
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "all", label: "All" },
];

const metrics: Array<{ value: Metric; label: string }> = [
  { value: "requests", label: "Requests" },
  { value: "tokens", label: "Tokens" },
  { value: "latency", label: "Latency" },
];

async function load(options: { silent?: boolean } = {}) {
  if (!options.silent) refreshing = true;
  try {
    const [statsResult, upstreamResult] = await Promise.all([
      api<StatsResponse>(`/api/stats?range=${range}&limit=60`),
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

function selectRange(value: Range) {
  if (range === value) return;
  range = value;
  void load();
}

onMount(() => {
  void load();
  timer = setInterval(() => {
    if (autoRefresh && !document.hidden) void load({ silent: true });
  }, 15_000);
});

onDestroy(() => {
  if (timer) clearInterval(timer);
});

const recent = $derived.by(() => {
  const rows = stats?.recent ?? [];
  return errorsOnly ? rows.filter((row) => row.status >= 400) : rows;
});

const maxModelRequests = $derived(
  Math.max(1, ...(stats?.models ?? []).map((m) => m.requests)),
);

function statusClass(status: number): string {
  if (status >= 500) return "badge-err";
  if (status >= 400) return "badge-warn";
  return "badge-ok";
}

function keyLabel(row: StatsRecent): string {
  return row.keyName ?? "—";
}

function shareWidth(group: StatsGroup, max: number): string {
  return `${Math.max(2, Math.round((group.requests / max) * 100))}%`;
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
        Traffic, token usage, and latency across every private upstream.
      </p>
    </div>
    <div class="header-actions">
      <div class="segmented" role="group" aria-label="Time range">
        {#each ranges as option}
          <button
            class={range === option.value ? "active" : ""}
            onclick={() => selectRange(option.value)}
          >
            {option.label}
          </button>
        {/each}
      </div>
      <button
        class="btn btn-icon"
        onclick={() => load()}
        disabled={refreshing}
        title="Refresh analytics"
        aria-label="Refresh analytics"
      >
        {#if refreshing}
          <div class="spinner"></div>
        {:else}
          <Icon name="refresh" size={15} />
        {/if}
      </button>
    </div>
  </div>

  {#if error}
    <div class="notice notice-err" role="alert">
      <Icon name="alert" size={15} />
      <span>{error}</span>
    </div>
  {/if}

  {#if upstreams.length > 0}
    <div class="upstream-mini-grid">
      {#each upstreams as upstream}
        <a class="upstream-mini" href="/upstreams">
          <span class={upstream.health.ok ? "dot" : "dot err"}></span>
          <div style="min-width:0;flex:1">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <span style="font-weight:550;font-size:13px">{upstream.name}</span>
              {#if upstream.default}
                <span class="badge badge-accent">default</span>
              {/if}
              {#if upstream.audio}
                <span class="badge badge-purple">audio</span>
              {/if}
            </div>
            <div style="font-size:11.5px;color:var(--text-faint);margin-top:2px">
              {upstream.models.length} models · {upstream.bindingConfigured
                ? "VPC binding"
                : upstream.binding
                  ? "binding missing"
                  : "direct URL"}
            </div>
          </div>
          <div style="text-align:right;font-size:11.5px;color:var(--text-muted);font-family:var(--mono)">
            {#if upstream.health.ok}
              {upstream.health.latencyMs}ms
            {:else}
              offline
            {/if}
          </div>
        </a>
      {/each}
    </div>
  {/if}

  {#if loading}
    <div class="loading-screen" style="min-height:200px">
      <div style="display:flex;align-items:center;gap:10px">
        <div class="spinner"></div>
        Loading analytics…
      </div>
    </div>
  {:else if stats}
    <div class="stat-grid">
      <div class="stat-card">
        <div class="stat-top">
          <span>Requests</span>
          <span class="stat-icon"><Icon name="activity" size={15} /></span>
        </div>
        <div class="stat-value">{formatNumber(stats.summary.requests)}</div>
        <div class="stat-foot">
          {#if stats.summary.errors > 0}
            <span style="color:var(--red)">{stats.summary.errors} errors</span>
            <span class="sep">·</span>
            <span>{(stats.summary.errorRate * 100).toFixed(1)}%</span>
          {:else}
            <span>No errors</span>
          {/if}
        </div>
      </div>

      <div class="stat-card">
        <div class="stat-top">
          <span>Tokens</span>
          <span class="stat-icon"><Icon name="tokens" size={15} /></span>
        </div>
        <div class="stat-value">{formatNumber(stats.summary.totalTokens)}</div>
        <div class="stat-foot">
          <span>{formatTokens(stats.summary.inputTokens)} in</span>
          <span class="sep">·</span>
          <span>{formatTokens(stats.summary.outputTokens)} out</span>
        </div>
      </div>

      <div class="stat-card">
        <div class="stat-top">
          <span>Latency</span>
          <span class="stat-icon"><Icon name="clock" size={15} /></span>
        </div>
        <div class="stat-value">{formatMs(stats.summary.p50Ms)}</div>
        <div class="stat-foot">
          <span>p95 {formatMs(stats.summary.p95Ms)}</span>
          <span class="sep">·</span>
          <span>avg {formatMs(stats.summary.avgMs)}</span>
        </div>
      </div>

      <div class="stat-card">
        <div class="stat-top">
          <span>Generation</span>
          <span class="stat-icon"><Icon name="zap" size={15} /></span>
        </div>
        <div class="stat-value">
          {stats.summary.avgTokensPerSec > 0
            ? stats.summary.avgTokensPerSec.toFixed(1)
            : "—"}<small>tok/s</small>
        </div>
        <div class="stat-foot">
          <span>TTFT p50 {formatMs(stats.summary.p50TtftMs)}</span>
          <span class="sep">·</span>
          <span>p95 {formatMs(stats.summary.p95TtftMs)}</span>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <div class="card-title">Traffic over time</div>
          <div class="card-subtitle">
            {#if metric === "requests"}
              Requests per bucket, with errors highlighted
            {:else if metric === "tokens"}
              Input and output tokens per bucket
            {:else}
              Average request latency per bucket
            {/if}
            · updated {formatRelative(lastUpdated)}
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <div class="segmented" role="group" aria-label="Chart metric">
            {#each metrics as option}
              <button
                class={metric === option.value ? "active" : ""}
                onclick={() => (metric = option.value)}
              >
                {option.label}
              </button>
            {/each}
          </div>
        </div>
      </div>
      <TrafficChart series={stats.series} bucketMs={stats.bucketMs} {metric} />
      <div class="chart-legend" style="margin-top:10px">
        {#if metric === "requests"}
          <span class="legend-item"><span class="legend-swatch" style="background:#0070f3"></span>Requests</span>
          <span class="legend-item"><span class="legend-swatch" style="background:#ff6166"></span>Errors</span>
        {:else if metric === "tokens"}
          <span class="legend-item"><span class="legend-swatch" style="background:#3e3e3e"></span>Input tokens</span>
          <span class="legend-item"><span class="legend-swatch" style="background:#0070f3"></span>Output tokens</span>
        {:else}
          <span class="legend-item"><span class="legend-swatch" style="background:#f5a524"></span>Avg latency</span>
        {/if}
      </div>
    </div>

    <div class="grid-2">
      <div class="card card-flush">
        <div class="card-header" style="padding: 18px 20px 0; margin-bottom: 10px">
          <div>
            <div class="card-title">Models</div>
            <div class="card-subtitle">Usage by routed model</div>
          </div>
        </div>
        {#if stats.models.length === 0}
          <div class="empty"><strong>No model traffic yet</strong>Requests will show up here after they hit the gateway.</div>
        {:else}
          <div class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th class="num">Req</th>
                  <th class="num">Tokens</th>
                  <th class="num">Avg</th>
                  <th class="num">TTFT</th>
                </tr>
              </thead>
              <tbody>
                {#each stats.models as model}
                  <tr>
                    <td>
                      <div class="mono" style="font-size:12px">{model.key === "(none)" ? "—" : model.key}</div>
                      <div class="bar-track" style="margin-top:6px;width:120px">
                        <div class="bar-fill" style="width: {shareWidth(model, maxModelRequests)}"></div>
                      </div>
                    </td>
                    <td class="num">{model.requests}</td>
                    <td class="num">{formatTokens(model.inputTokens + model.outputTokens)}</td>
                    <td class="num">{formatMs(model.avgMs)}</td>
                    <td class="num">{formatMs(model.avgTtftMs)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </div>

      <div class="card card-flush">
        <div class="card-header" style="padding: 18px 20px 0; margin-bottom: 10px">
          <div>
            <div class="card-title">Tokens</div>
            <div class="card-subtitle">Usage by API token</div>
          </div>
        </div>
        {#if stats.keys.length === 0}
          <div class="empty"><strong>No token usage yet</strong>Create a token to start routing requests.</div>
        {:else}
          <div class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>Token</th>
                  <th class="num">Req</th>
                  <th class="num">Tokens</th>
                  <th class="num">Avg</th>
                </tr>
              </thead>
              <tbody>
                {#each stats.keys as key}
                  <tr>
                    <td>{key.key === "(unauthenticated)" ? "—" : key.key}</td>
                    <td class="num">{key.requests}</td>
                    <td class="num">{formatTokens(key.inputTokens + key.outputTokens)}</td>
                    <td class="num">{formatMs(key.avgMs)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </div>
    </div>

    <div class="grid-2">
      <div class="card card-flush">
        <div class="card-header" style="padding: 18px 20px 0; margin-bottom: 10px">
          <div>
            <div class="card-title">Upstreams</div>
            <div class="card-subtitle">Requests routed to each host</div>
          </div>
        </div>
        {#if stats.upstreams.length === 0}
          <div class="empty">No upstream traffic yet.</div>
        {:else}
          <div class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>Upstream</th>
                  <th class="num">Req</th>
                  <th class="num">Errors</th>
                  <th class="num">Tokens</th>
                  <th class="num">Avg</th>
                </tr>
              </thead>
              <tbody>
                {#each stats.upstreams as upstream}
                  <tr>
                    <td class="mono">{upstream.key}</td>
                    <td class="num">{upstream.requests}</td>
                    <td class="num" style={upstream.errors > 0 ? "color:var(--red)" : ""}>{upstream.errors}</td>
                    <td class="num">{formatTokens(upstream.inputTokens + upstream.outputTokens)}</td>
                    <td class="num">{formatMs(upstream.avgMs)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </div>

      <div class="card card-flush">
        <div class="card-header" style="padding: 18px 20px 0; margin-bottom: 10px">
          <div>
            <div class="card-title">Endpoints</div>
            <div class="card-subtitle">Inference and native route activity</div>
          </div>
        </div>
        {#if stats.endpoints.length === 0}
          <div class="empty">No endpoint traffic yet.</div>
        {:else}
          <div class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>Endpoint</th>
                  <th class="num">Req</th>
                  <th class="num">Errors</th>
                  <th class="num">Avg</th>
                </tr>
              </thead>
              <tbody>
                {#each stats.endpoints as endpoint}
                  <tr>
                    <td class="mono" style="font-size:11.5px">{endpoint.key}</td>
                    <td class="num">{endpoint.requests}</td>
                    <td class="num" style={endpoint.errors > 0 ? "color:var(--red)" : ""}>{endpoint.errors}</td>
                    <td class="num">{formatMs(endpoint.avgMs)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </div>
    </div>

    <div class="card card-flush">
      <div class="card-header" style="padding: 18px 20px 12px; margin-bottom: 0; border-bottom: 1px solid var(--border)">
        <div>
          <div class="card-title">Recent requests</div>
          <div class="card-subtitle">
            Metadata only — prompts and completions are never logged
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <div class="segmented" role="group" aria-label="Request filter">
            <button class={!errorsOnly ? "active" : ""} onclick={() => (errorsOnly = false)}>All</button>
            <button class={errorsOnly ? "active" : ""} onclick={() => (errorsOnly = true)}>
              Errors ({stats.summary.errors})
            </button>
          </div>
          <label style="display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--text-faint);cursor:pointer">
            <input
              type="checkbox"
              bind:checked={autoRefresh}
              style="accent-color:#ededed"
            />
            Auto-refresh
          </label>
        </div>
      </div>

      {#if recent.length === 0}
        <div class="empty">
          <strong>{errorsOnly ? "No errors in this range" : "No requests yet"}</strong>
          {errorsOnly
            ? "Everything succeeded so far."
            : "Point an OpenAI client at /v1 with a token to see live requests here."}
        </div>
      {:else}
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Status</th>
                <th>Endpoint</th>
                <th class="hide-mobile">Model</th>
                <th class="hide-mobile">Route</th>
                <th class="num hide-mobile">Latency</th>
                <th class="num hide-mobile">Tokens</th>
                <th class="num hide-mobile">Size</th>
              </tr>
            </thead>
            <tbody>
              {#each recent as row (row.requestId)}
                <tr title={row.requestId}>
                  <td class="muted" title={formatDate(row.ts)}>{formatRelative(row.ts)}</td>
                  <td>
                    <span class="badge {statusClass(row.status)}">
                      {row.status}
                    </span>
                    {#if row.errorType}
                      <div class="faint" style="font-size:10.5px;margin-top:2px;max-width:120px;overflow:hidden;text-overflow:ellipsis">{row.errorType}</div>
                    {/if}
                  </td>
                  <td class="mono endpoint-cell" style="font-size:11.5px">
                    <span class="faint">{row.method}</span> {row.path}
                    {#if row.stream}
                      <span class="badge" style="margin-left:4px;padding:1px 5px;font-size:10px">stream</span>
                    {/if}
                  </td>
                  <td class="mono hide-mobile" style="font-size:11.5px">{row.model ?? "—"}</td>
                  <td class="hide-mobile">
                    <div style="font-size:12px">{row.upstream}</div>
                    <div class="faint" style="font-size:10.5px;margin-top:1px">{keyLabel(row)}</div>
                  </td>
                  <td class="num hide-mobile">
                    <div>{formatMs(row.ms)}</div>
                    {#if row.ttftMs !== null}
                      <div class="faint" style="font-size:10.5px;margin-top:1px">ttft {formatMs(row.ttftMs)}</div>
                    {/if}
                  </td>
                  <td class="num hide-mobile">
                    {#if row.totalTokens > 0}
                      <div>{row.inputTokens}/{row.outputTokens}</div>
                      {#if row.tokensPerSec}
                        <div class="faint" style="font-size:10.5px;margin-top:1px">{row.tokensPerSec.toFixed(1)} t/s</div>
                      {/if}
                    {:else if row.audioSeconds}
                      {row.audioSeconds.toFixed(1)}s audio
                    {:else}
                      —
                    {/if}
                  </td>
                  <td class="num hide-mobile">{formatBytes(row.responseBytes)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </div>
  {/if}
</div>
