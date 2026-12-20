<script lang="ts">
import { onDestroy, onMount } from "svelte";
import {
  ApiError,
  api,
  formatDate,
  formatMs,
  formatNumber,
  formatRelative,
  type TraceDetail,
  type TracesResponse,
} from "#lib/api";
import Icon from "#lib/components/Icon.svelte";
import RangePicker from "#lib/components/RangePicker.svelte";
import TraceWaterfall from "#lib/components/TraceWaterfall.svelte";
import { setRange, timeRange } from "#lib/range.svelte";

let q = $state("");
let service = $state("");
let errorsOnly = $state(false);
let data = $state<TracesResponse | null>(null);
let detail = $state<TraceDetail | null>(null);
let selectedId = $state<string | null>(null);
let loading = $state(true);
let error = $state("");
let timer: ReturnType<typeof setInterval> | undefined;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

async function load() {
  const params = new URLSearchParams({ range: timeRange.value, limit: "200" });
  if (q) params.set("q", q);
  if (service) params.set("service", service);
  if (errorsOnly) params.set("errors", "true");
  try {
    data = await api<TracesResponse>(`/api/traces?${params}`);
    error = "";
  } catch (err) {
    error = err instanceof ApiError ? err.message : "Could not load traces.";
  } finally {
    loading = false;
  }
}

function open(id: string | null) {
  selectedId = id;
  const params = new URLSearchParams(location.search);
  if (id) params.set("id", id);
  else params.delete("id");
  const search = params.toString();
  history.replaceState(history.state, "", search ? `?${search}` : location.pathname);
}

$effect(() => {
  const id = selectedId;
  detail = null;
  if (!id) return;
  api<TraceDetail>(`/api/traces/${encodeURIComponent(id)}`)
    .then((result) => {
      if (selectedId === id) detail = result;
    })
    .catch(() => {});
});

onMount(() => {
  const params = new URLSearchParams(location.search);
  q = params.get("q") ?? "";
  selectedId = params.get("id");
  void load();
  timer = setInterval(() => {
    if (!document.hidden) void load();
  }, 10_000);
});
onDestroy(() => {
  clearInterval(timer);
  clearTimeout(searchTimer);
});

const services = $derived([...new Set((data?.traces ?? []).flatMap((t) => t.services))].sort());
</script>

<svelte:head>
  <title>Traces · AI Gateway</title>
</svelte:head>

<div class="page">
  <div class="page-header">
    <div>
      <h1 class="page-title">Traces</h1>
      <p class="page-subtitle">
        Every request as OpenTelemetry spans. Clients that send <span class="mono">traceparent</span> and
        export to <span class="mono">POST /v1/traces</span> appear in the same trace.
      </p>
    </div>
    <div class="header-actions">
      <RangePicker value={timeRange.value} onchange={(r) => { setRange(r); void load(); }} />
    </div>
  </div>

  <div class="filter-bar">
    <input class="input" placeholder="Search span names, attributes, trace or request ID" bind:value={q} oninput={() => { clearTimeout(searchTimer); searchTimer = setTimeout(load, 250); }} />
    <select class="select" style="max-width:200px" bind:value={service} onchange={load}>
      <option value="">All services</option>
      {#each services as name}<option value={name}>{name}</option>{/each}
    </select>
    <label class="check"><input type="checkbox" bind:checked={errorsOnly} onchange={load} /> Errors only</label>
  </div>

  {#if error}
    <div class="notice notice-err" role="alert"><Icon name="alert" size={15} /><span>{error}</span></div>
  {/if}

  <div class={["trace-layout", { "with-detail": selectedId !== null }]}>
    <div class="card card-flush">
      {#if loading}
        <div class="empty">Loading traces…</div>
      {:else if (data?.traces.length ?? 0) === 0}
        <div class="empty"><strong>No traces in this range</strong>Requests through the gateway are traced automatically.</div>
      {:else}
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr><th>Time</th><th>Root</th>{#if !selectedId}<th class="hide-mobile">Services</th>{/if}<th class="num">Spans</th><th class="num">Duration</th></tr>
            </thead>
            <tbody>
              {#each data?.traces ?? [] as trace (trace.traceId)}
                <tr class={["log-row", { selected: trace.traceId === selectedId }]} onclick={() => open(selectedId === trace.traceId ? null : trace.traceId)}>
                  <td class="muted" title={formatDate(trace.start)}>{formatRelative(trace.start)}</td>
                  <td class="mono" style="font-size:12px">
                    {trace.root}
                    {#if trace.errors > 0}<span class="badge badge-err" style="margin-left:6px">{trace.errors} err</span>{/if}
                    {#if trace.models.length}<div class="faint" style="font-size:11px">{trace.models.join(", ")}</div>{/if}
                  </td>
                  {#if !selectedId}<td class="hide-mobile faint" style="font-size:12px">{trace.services.join(", ")}</td>{/if}
                  <td class="num">{formatNumber(trace.spans)}</td>
                  <td class="num">{formatMs(trace.durationMs)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </div>

    {#if selectedId}
      <aside class="card detail-panel" aria-label="Trace details">
        <div class="card-header" style="margin-bottom:10px">
          <div>
            <div class="card-title" style="font-size:14px">Trace</div>
            <div class="card-subtitle mono">{selectedId}</div>
          </div>
          <button class="btn btn-icon" onclick={() => open(null)} aria-label="Close trace">✕</button>
        </div>
        {#if detail}
          <TraceWaterfall spans={detail.spans} />
          {#if detail.requests.length}
            <div class="trace-requests">
              <div class="faint">Requests in this trace</div>
              {#each detail.requests as request}
                <a class="link mono" href="/logs?id={request.requestId}">{request.requestId}</a>
                <span class="faint">{request.status} · {request.model ?? request.path} · {formatMs(request.ms)}</span>
              {/each}
            </div>
          {/if}
        {:else}
          <div class="empty">Loading…</div>
        {/if}
      </aside>
    {/if}
  </div>
</div>

<style>
  .filter-bar { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  .filter-bar .input { flex: 1; min-width: 220px; }
  .trace-layout { display: grid; grid-template-columns: 1fr; gap: 16px; align-items: start; }
  .trace-layout.with-detail { grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr); }
  .trace-requests { display: grid; grid-template-columns: auto 1fr; gap: 4px 10px; margin-top: 14px; font-size: 12px; }
  .trace-requests > .faint:first-child { grid-column: 1 / -1; margin-bottom: 2px; }
  @media (max-width: 900px) { .trace-layout.with-detail { grid-template-columns: 1fr; } }
</style>
