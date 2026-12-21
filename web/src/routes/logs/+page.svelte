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
  type LogsResponse,
  type PayloadResponse,
  type StatsRecent,
  formatUsd,
} from "#lib/api";
import { fmt } from "#lib/charts";
import Icon from "#lib/components/Icon.svelte";
import RangePicker from "#lib/components/RangePicker.svelte";
import TimeChart from "#lib/components/TimeChart.svelte";
import TraceWaterfall from "#lib/components/TraceWaterfall.svelte";
import { setRange, timeRange } from "#lib/range.svelte";

const FILTERS = ["q", "status", "model", "upstream", "key", "endpoint", "stream", "minMs"] as const;
type FilterName = (typeof FILTERS)[number];

let filters = $state<Record<FilterName, string>>({
  q: "", status: "", model: "", upstream: "", key: "", endpoint: "", stream: "", minMs: "",
});
let data = $state<LogsResponse | null>(null);
let loading = $state(true);
let refreshing = $state(false);
let error = $state("");
let follow = $state(true);
let selectedId = $state<string | null>(null);
let timer: ReturnType<typeof setInterval> | undefined;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

function query(): string {
  const params = new URLSearchParams({ range: timeRange.value, limit: "500" });
  for (const name of FILTERS) if (filters[name]) params.set(name, filters[name]);
  return params.toString();
}

function syncUrl() {
  const params = new URLSearchParams();
  for (const name of FILTERS) if (filters[name]) params.set(name, filters[name]);
  if (selectedId) params.set("id", selectedId);
  const search = params.toString();
  history.replaceState(history.state, "", search ? `?${search}` : location.pathname);
}

async function load(options: { silent?: boolean } = {}) {
  if (!options.silent) refreshing = true;
  try {
    data = await api<LogsResponse>(`/api/logs?${query()}`);
    error = "";
  } catch (err) {
    error = err instanceof ApiError ? err.message : "Could not load logs.";
  } finally {
    loading = false;
    refreshing = false;
  }
}

function apply() {
  syncUrl();
  void load();
}

function onSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(apply, 250);
}

function reset() {
  for (const name of FILTERS) filters[name] = "";
  apply();
}

onMount(() => {
  const params = new URLSearchParams(location.search);
  for (const name of FILTERS) filters[name] = params.get(name) ?? "";
  selectedId = params.get("id");
  void load();
  timer = setInterval(() => {
    if (follow && !document.hidden) void load({ silent: true });
  }, 5_000);
});
onDestroy(() => {
  clearInterval(timer);
  clearTimeout(searchTimer);
});

let payload = $state<PayloadResponse | null>(null);
$effect(() => {
  const id = selectedId;
  payload = null;
  if (!id) return;
  api<PayloadResponse>(`/api/logs/${encodeURIComponent(id)}`)
    .then((result) => {
      if (selectedId === id) payload = result;
    })
    .catch(() => {});
});

function pretty(text: string | null): string {
  if (!text) return "";
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

const rows = $derived(data?.rows ?? []);
const showCost = $derived(rows.some((row) => row.costUsd > 0));
const selected = $derived(rows.find((row) => row.requestId === selectedId) ?? null);
const active = $derived(FILTERS.filter((name) => filters[name]).length);
const hasTokens = $derived((data?.series ?? []).some((p) => p.inputTokens + p.outputTokens > 0));

function select(row: StatsRecent) {
  selectedId = selectedId === row.requestId ? null : row.requestId;
  syncUrl();
}

function statusClass(status: number): string {
  if (status >= 500 || status === 0) return "badge-err";
  if (status >= 400) return "badge-warn";
  return "badge-ok";
}

function usage(row: StatsRecent): string {
  if (row.totalTokens > 0) return `${formatNumber(row.inputTokens)} → ${formatNumber(row.outputTokens)}`;
  if (row.audioSeconds) return `${row.audioSeconds.toFixed(1)}s audio`;
  return "—";
}

function download(kind: "csv" | "json") {
  let body: string;
  if (kind === "json") {
    body = JSON.stringify(rows, null, 2);
  } else {
    const columns = Object.keys(rows[0] ?? {}) as Array<keyof StatsRecent>;
    const cell = (value: unknown) => {
      const text = value === null || value === undefined ? "" : String(value);
      return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    };
    body = [columns.join(","), ...rows.map((row) => columns.map((c) => cell(row[c])).join(","))].join("\n");
  }
  const url = URL.createObjectURL(new Blob([body], { type: kind === "json" ? "application/json" : "text/csv" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `gateway-logs-${timeRange.value}.${kind}`;
  link.click();
  URL.revokeObjectURL(url);
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Clipboard blocked; the ID stays selectable in the panel.
  }
}
</script>

<svelte:head>
  <title>Logs · AI Gateway</title>
</svelte:head>

<div class="page">
  <div class="page-header">
    <div>
      <h1 class="page-title">Logs</h1>
      <p class="page-subtitle">Every request through the gateway, with its full request and response.</p>
    </div>
    <div class="header-actions">
      <RangePicker value={timeRange.value} onchange={(r) => { setRange(r); void load(); }} />
      <label class="follow-toggle" title="Refresh every 5 seconds">
        <input type="checkbox" bind:checked={follow} style="accent-color:#ededed" />
        Live
      </label>
      <button class="btn btn-icon" onclick={() => load()} disabled={refreshing} title="Refresh" aria-label="Refresh logs">
        {#if refreshing}<div class="spinner"></div>{:else}<Icon name="refresh" size={15} />{/if}
      </button>
    </div>
  </div>

  <div class="filter-bar">
    <input
      class="input"
      style="flex:1;min-width:200px"
      type="search"
      placeholder="Search request ID, model, route, token, client, error…"
      bind:value={filters.q}
      oninput={onSearch}
    />
    <select bind:value={filters.status} onchange={apply} aria-label="Status">
      <option value="">Any status</option>
      <option value="2xx">2xx</option>
      <option value="4xx">4xx</option>
      <option value="5xx">5xx</option>
      <option value="error">Errors</option>
    </select>
    {#each [{ name: "model", label: "Any model", options: data?.facets.models }, { name: "upstream", label: "Any upstream", options: data?.facets.upstreams }, { name: "key", label: "Any token", options: data?.facets.keys }, { name: "endpoint", label: "Any endpoint", options: data?.facets.endpoints }] as facet}
      <select bind:value={filters[facet.name as FilterName]} onchange={apply} aria-label={facet.label}>
        <option value="">{facet.label}</option>
        {#each facet.options ?? [] as option}<option value={option}>{option}</option>{/each}
      </select>
    {/each}
    <select bind:value={filters.stream} onchange={apply} aria-label="Response mode">
      <option value="">Stream or not</option>
      <option value="true">Streamed</option>
      <option value="false">Buffered</option>
    </select>
    <select bind:value={filters.minMs} onchange={apply} aria-label="Minimum duration">
      <option value="">Any duration</option>
      <option value="1000">≥ 1s</option>
      <option value="5000">≥ 5s</option>
      <option value="30000">≥ 30s</option>
    </select>
    {#if active > 0}
      <button class="btn" onclick={reset}>Reset ({active})</button>
    {/if}
  </div>

  {#if error}
    <div class="notice notice-err" role="alert"><Icon name="alert" size={15} /><span>{error}</span></div>
  {/if}

  {#if loading}
    <div class="loading-screen" style="min-height:200px">
      <div style="display:flex;align-items:center;gap:10px"><div class="spinner"></div>Loading logs…</div>
    </div>
  {:else if data}
    <div class="card chart-card">
      <div class="card-header">
        <div>
          <div class="card-title">{hasTokens ? "Token volume" : "Request volume"}</div>
          <div class="card-subtitle">Matching requests under the current filters</div>
        </div>
        <div class="chart-figure">{formatNumber(data.total)}<small>requests</small></div>
      </div>
      {#if hasTokens}
        <TimeChart label="Token volume" height={140} times={data.series.map((p) => p.t)} bucketMs={data.bucketMs} format={fmt.tokens} series={[
          { label: "Input", color: "#3e3e3e", values: data.series.map((p) => p.inputTokens) },
          { label: "Output", color: "#0070f3", values: data.series.map((p) => p.outputTokens) },
        ]} />
      {:else}
        <TimeChart label="Request volume" height={140} times={data.series.map((p) => p.t)} bucketMs={data.bucketMs} series={[
          { label: "Succeeded", color: "#0070f3", values: data.series.map((p) => p.requests - p.errors) },
          { label: "Failed", color: "#ff6166", values: data.series.map((p) => p.errors) },
        ]} />
      {/if}
    </div>

    <div class={["log-layout", { "with-detail": selected !== null }]}>
      <div class="card card-flush">
        <div class="card-header" style="padding:14px 20px;margin-bottom:0;border-bottom:1px solid var(--border)">
          <div class="card-subtitle" style="margin:0">
            Showing {rows.length} of {formatNumber(data.total)}{data.total > rows.length ? " (newest first)" : ""}
          </div>
          <div style="display:flex;gap:6px">
            <button class="btn btn-sm" onclick={() => download("csv")} disabled={rows.length === 0}>Export CSV</button>
            <button class="btn btn-sm" onclick={() => download("json")} disabled={rows.length === 0}>Export JSON</button>
          </div>
        </div>
        {#if rows.length === 0}
          <div class="empty">
            <strong>No matching requests</strong>
            {active > 0 ? "Try removing a filter." : "Requests show up here as soon as they reach the gateway."}
          </div>
        {:else}
          <div class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>Time</th><th>Status</th><th>Model</th><th class="hide-mobile">Upstream</th>
                  <th class="num">Usage</th>{#if showCost}<th class="num">Cost</th>{/if}<th class="num">Duration</th><th class="hide-mobile">Token</th>
                </tr>
              </thead>
              <tbody>
                {#each rows as row (row.requestId)}
                  <tr class={["log-row", { selected: row.requestId === selectedId }]} onclick={() => select(row)}>
                    <td class="muted" title={formatDate(row.ts)}>{formatRelative(row.ts)}</td>
                    <td><span class="badge {statusClass(row.status)}">{row.status || "ERR"}</span></td>
                    <td class="mono" style="font-size:11.5px">
                      {row.model ?? row.path}
                      {#if row.stream}<span class="badge" style="margin-left:4px;padding:1px 5px;font-size:10px">stream</span>{/if}
                    </td>
                    <td class="hide-mobile" style="font-size:12px">{row.upstream}</td>
                    <td class="num">{usage(row)}</td>
                    {#if showCost}<td class="num">{row.costUsd > 0 ? formatUsd(row.costUsd) : "—"}</td>{/if}
                    <td class="num">
                      <div>{formatMs(row.ms)}</div>
                      {#if row.ttftMs !== null}<div class="faint" style="font-size:10.5px">ttft {formatMs(row.ttftMs)}</div>{/if}
                    </td>
                    <td class="hide-mobile faint" style="font-size:12px">{row.keyName ?? row.authKind}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </div>

      {#if selected}
        <aside class="card detail-panel" aria-label="Request details">
          <div class="card-header" style="margin-bottom:6px">
            <div>
              <div class="card-title" style="font-size:14px">Request details</div>
              <div class="card-subtitle">{formatDate(selected.ts)}</div>
            </div>
            <button class="btn btn-icon" onclick={() => { selectedId = null; syncUrl(); }} aria-label="Close details">✕</button>
          </div>

          {#if selected.ttftMs !== null && selected.ms > 0}
            <div class="timing-bar" title="Waiting for first token, then generating">
              <span class="timing-seg" style="width:{Math.min(100, (selected.ttftMs / selected.ms) * 100)}%;background:#bf7af0"></span>
              <span class="timing-seg" style="flex:1;background:#0070f3"></span>
            </div>
            <div class="chart-legend" style="margin-bottom:12px">
              <span class="legend-item"><span class="legend-swatch" style="background:#bf7af0"></span>First token {formatMs(selected.ttftMs)}</span>
              <span class="legend-item"><span class="legend-swatch" style="background:#0070f3"></span>Generation {formatMs(selected.ms - selected.ttftMs)}</span>
            </div>
          {/if}

          <dl class="detail-list">
            <dt>Request ID</dt>
            <dd><button class="link-button" onclick={() => copy(selected.requestId)} title="Copy">{selected.requestId}</button></dd>
            <dt>Status</dt><dd><span class="badge {statusClass(selected.status)}">{selected.status || "ERR"}</span></dd>
            {#if selected.errorType}<dt>Error</dt><dd style="color:var(--red)">{selected.errorType}</dd>{/if}
            <dt>Route</dt><dd>{selected.method} {selected.path}</dd>
            <dt>Endpoint</dt><dd>{selected.endpointKind}</dd>
            <dt>Model</dt><dd>{selected.model ?? "—"}</dd>
            <dt>Upstream</dt><dd>{selected.upstream}</dd>
            <dt>Token</dt><dd>{selected.keyName ?? "—"}</dd>
            <dt>Auth</dt><dd>{selected.authKind}</dd>
            <dt>Client</dt><dd>{selected.client ?? "—"}</dd>
            <dt>Mode</dt><dd>{selected.stream ? "streamed" : "buffered"}</dd>
            <dt>Stop reason</dt><dd>{selected.stopReason ?? "—"}</dd>
            <dt>Duration</dt><dd>{formatMs(selected.ms)}</dd>
            <dt>TTFT</dt><dd>{formatMs(selected.ttftMs)}</dd>
            <dt>Speed</dt><dd>{selected.tokensPerSec ? `${selected.tokensPerSec.toFixed(1)} tok/s` : "—"}</dd>
            <dt>Input tokens</dt><dd>{formatNumber(selected.inputTokens)}</dd>
            <dt>Cached tokens</dt><dd>{formatNumber(selected.cachedTokens)}{selected.inputTokens > 0 && selected.cachedTokens > 0 ? ` (${fmt.percent(Math.min(1, selected.cachedTokens / selected.inputTokens))})` : ""}</dd>
            <dt>Output tokens</dt><dd>{formatNumber(selected.outputTokens)}</dd>
            {#if selected.reasoningTokens}<dt>Reasoning tokens</dt><dd>{formatNumber(selected.reasoningTokens)}</dd>{/if}
            {#if selected.messages !== null}<dt>Messages</dt><dd>{selected.messages}</dd>{/if}
            {#if selected.thinking}<dt>Thinking</dt><dd>{selected.thinking}</dd>{/if}
            {#if selected.effort}<dt>Effort</dt><dd>{selected.effort}</dd>{/if}
            {#if selected.toolCalls > 0}<dt>Tool calls</dt><dd>{selected.toolNames?.split(",").map((t) => t.replace(":", " ×")).join(", ") ?? selected.toolCalls}</dd>{/if}
            {#if selected.costUsd > 0}<dt>Cost equivalent</dt><dd>{formatUsd(selected.costUsd)}</dd>{/if}
            {#if selected.audioSeconds}<dt>Audio</dt><dd>{selected.audioSeconds.toFixed(2)}s</dd>{/if}
            <dt>Request size</dt><dd>{formatBytes(selected.requestBytes)}</dd>
            <dt>Response size</dt><dd>{formatBytes(selected.responseBytes)}</dd>
            {#if selected.runId}<dt>Agent run</dt><dd><a class="link" href="/runs?id={selected.runId}">{selected.runId}</a></dd>{/if}
            {#if selected.traceId}<dt>Trace</dt><dd><a class="link mono" href="/traces?id={selected.traceId}">{selected.traceId.slice(0, 16)}…</a></dd>{/if}
          </dl>

          {#each selected.audio ?? [] as clip (clip.key)}
            <div class="audio-clip">
              <div class="faint">{clip.part === "response" ? "Generated audio" : "Audio sent"} · {formatBytes(clip.bytes)}</div>
              <audio controls preload="none" src="/api/logs/{encodeURIComponent(selected.requestId)}/audio/{clip.part}"></audio>
            </div>
          {/each}

          {#if payload?.trace}
            <div class="captured">
              <div class="trace-label">Trace</div>
              <TraceWaterfall spans={payload.trace.spans} />
            </div>
          {/if}

          {#if payload}
            {#each [{ label: "Request headers", text: payload.requestHeaders ? JSON.stringify(payload.requestHeaders, null, 2) : null }, { label: "Request body", text: pretty(payload.requestBody) }, { label: "Response body", text: pretty(payload.responseBody) }] as part}
              {#if part.text}
                <details class="captured" open={part.label !== "Request headers"}>
                  <summary>{part.label} <span class="faint">{formatNumber(part.text.length)} chars</span></summary>
                  <pre>{part.text}</pre>
                </details>
              {/if}
            {/each}
            {#if selected.truncated}<div class="faint" style="font-size:11.5px;margin-top:8px">Captured body was cut at 3M characters.</div>{/if}
          {/if}
        </aside>
      {/if}
    </div>
  {/if}
</div>

<style>
  .captured { margin-top: 12px; }
  .trace-label { font-size: 12px; color: var(--text-muted); margin-bottom: 6px; }
  .audio-clip { margin-top: 12px; font-size: 11.5px; display: flex; flex-direction: column; gap: 6px; }
  .audio-clip audio { width: 100%; height: 32px; }
  .captured summary { cursor: pointer; font-size: 12px; color: var(--text-muted); }
  .captured pre {
    margin: 6px 0 0;
    max-height: 320px;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-family: var(--mono);
    font-size: 11px;
    line-height: 1.45;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 8px 10px;
  }
</style>
