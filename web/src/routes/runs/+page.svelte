<script lang="ts">
import { onDestroy, onMount } from "svelte";
import {
  ApiError,
  api,
  formatDate,
  formatMs,
  formatNumber,
  formatRelative,
  formatTokens,
  formatUsd,
  type RunDetail,
  type RunRow,
  type RunStep,
  type RunsResponse,
} from "#lib/api";
import { colorFor, fmt } from "#lib/charts";
import Icon from "#lib/components/Icon.svelte";
import RangePicker from "#lib/components/RangePicker.svelte";
import TimeChart from "#lib/components/TimeChart.svelte";
import { setRange, timeRange } from "#lib/range.svelte";

let list = $state<RunsResponse | null>(null);
const runCost = $derived((list?.runs ?? []).some((run) => run.costUsd > 0));
let detail = $state<RunDetail | null>(null);
let runId = $state<string | null>(null);
let q = $state("");
let key = $state("");
let loading = $state(true);
let refreshing = $state(false);
let error = $state("");
let follow = $state(true);
let timer: ReturnType<typeof setInterval> | undefined;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

function readUrl() {
  const params = new URLSearchParams(location.search);
  runId = params.get("id");
  q = params.get("q") ?? "";
  key = params.get("key") ?? "";
}

function syncUrl() {
  const params = new URLSearchParams();
  if (runId) params.set("id", runId);
  else {
    if (q) params.set("q", q);
    if (key) params.set("key", key);
  }
  const search = params.toString();
  history.pushState(history.state, "", search ? `?${search}` : location.pathname);
}

async function load(options: { silent?: boolean } = {}) {
  if (!options.silent) refreshing = true;
  try {
    if (runId) {
      detail = await api<RunDetail>(`/api/runs/${encodeURIComponent(runId)}`);
    } else {
      const params = new URLSearchParams({ range: timeRange.value });
      if (q) params.set("q", q);
      if (key) params.set("key", key);
      list = await api<RunsResponse>(`/api/runs?${params}`);
    }
    error = "";
  } catch (err) {
    error = err instanceof ApiError ? err.message : "Could not load runs.";
  } finally {
    loading = false;
    refreshing = false;
  }
}

function open(id: string | null) {
  runId = id;
  detail = null;
  loading = true;
  syncUrl();
  window.scrollTo({ top: 0 });
  void load();
}

function onSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    syncUrl();
    void load();
  }, 250);
}

function onPop() {
  readUrl();
  loading = true;
  void load();
}

onMount(() => {
  readUrl();
  void load();
  window.addEventListener("popstate", onPop);
  timer = setInterval(() => {
    const live = runId ? detail?.run.status === "active" : true;
    if (follow && live && !document.hidden) void load({ silent: true });
  }, 5_000);
});
onDestroy(() => {
  clearInterval(timer);
  clearTimeout(searchTimer);
  if (typeof window !== "undefined") window.removeEventListener("popstate", onPop);
});

function title(run: RunRow): string {
  return run.name ?? run.title ?? run.session ?? run.runId;
}

function pretty(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

const times = $derived((list?.series ?? []).map((p) => p.t));

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? null;
}

/** Output tokens over generation time across the run, plus per-step spread. */
const speed = $derived.by(() => {
  const steps = (detail?.steps ?? []).filter((s) => s.tokensPerSec && s.outputTokens > 0);
  const tokens = steps.reduce((sum, s) => sum + s.outputTokens, 0);
  const seconds = steps.reduce((sum, s) => sum + s.outputTokens / (s.tokensPerSec ?? 1), 0);
  const rates = steps.map((s) => s.tokensPerSec ?? 0);
  return {
    overall: seconds > 0 ? tokens / seconds : null,
    p50: median(rates),
    max: rates.length ? Math.max(...rates) : null,
    ttft: median((detail?.steps ?? []).flatMap((s) => (s.ttftMs === null ? [] : [s.ttftMs]))),
  };
});

/** Steps grouped by the user turn they answer. */
const turns = $derived.by(() => {
  const groups: Array<{ turn: number | null; steps: Array<{ step: RunStep; index: number }> }> = [];
  for (const [index, step] of (detail?.steps ?? []).entries()) {
    const last = groups.at(-1);
    if (last && last.turn === step.turn) last.steps.push({ step, index });
    else groups.push({ turn: step.turn, steps: [{ step, index }] });
  }
  return groups;
});

/** Waterfall geometry: each step's start, model time, and the gap after it. */
const waterfall = $derived.by(() => {
  if (!detail || detail.steps.length === 0) return [];
  const start = detail.run.startedAt;
  const span = Math.max(1, detail.run.durationMs);
  return detail.steps.map((step, index) => {
    const begin = step.ts - step.ms - start;
    const next = detail?.steps[index + 1];
    const gap = next ? Math.max(0, next.ts - next.ms - step.ts) : 0;
    return {
      step,
      left: (begin / span) * 100,
      width: Math.max(0.4, (step.ms / span) * 100),
      ttft: step.ttftMs !== null && step.ms > 0 ? Math.min(100, (step.ttftMs / step.ms) * 100) : 0,
      gapLeft: ((step.ts - start) / span) * 100,
      gapWidth: (gap / span) * 100,
      gap,
    };
  });
});

function statusClass(status: number): string {
  if (status >= 500 || status === 0) return "badge-err";
  if (status >= 400) return "badge-warn";
  return "badge-ok";
}
</script>

<svelte:head>
  <title>{detail ? `${title(detail.run)} · ` : ""}Agent Runs · AI Gateway</title>
</svelte:head>

<div class="page">
  {#if runId}
    <div class="page-header">
      <div style="min-width:0">
        <button class="link-button back" onclick={() => open(null)}>← Agent Runs</button>
        <h1 class="page-title run-title">{detail ? title(detail.run) : runId}</h1>
        {#if detail}
          <p class="page-subtitle">
            <span class={["badge", detail.run.status === "active" ? "badge-ok" : ""]}>{detail.run.status}</span>
            {detail.run.models.join(", ") || "unknown model"} · {detail.run.client ?? "unknown client"} · token {detail.run.keyName ?? "—"} · started {formatDate(detail.run.startedAt)}
          </p>
        {/if}
      </div>
      <div class="header-actions">
        <label class="follow-toggle" title="Refresh every 5 seconds while the run is active">
          <input type="checkbox" bind:checked={follow} style="accent-color:#ededed" />
          Live
        </label>
        <button class="btn btn-icon" onclick={() => load()} disabled={refreshing} title="Refresh" aria-label="Refresh run">
          {#if refreshing}<div class="spinner"></div>{:else}<Icon name="refresh" size={15} />{/if}
        </button>
      </div>
    </div>
  {:else}
    <div class="page-header">
      <div>
        <h1 class="page-title">Agent Runs</h1>
        <p class="page-subtitle">Each agent session through the gateway, with every step, message, reasoning, tool call, and token.</p>
      </div>
      <div class="header-actions">
        <RangePicker value={timeRange.value} onchange={(r) => { setRange(r); void load(); }} />
        <label class="follow-toggle" title="Refresh every 5 seconds">
          <input type="checkbox" bind:checked={follow} style="accent-color:#ededed" />
          Live
        </label>
        <button class="btn btn-icon" onclick={() => load()} disabled={refreshing} title="Refresh" aria-label="Refresh runs">
          {#if refreshing}<div class="spinner"></div>{:else}<Icon name="refresh" size={15} />{/if}
        </button>
      </div>
    </div>
  {/if}

  {#if error}
    <div class="notice notice-err" role="alert"><Icon name="alert" size={15} /><span>{error}</span></div>
  {/if}

  {#if loading}
    <div class="loading-screen" style="min-height:200px">
      <div style="display:flex;align-items:center;gap:10px"><div class="spinner"></div>Loading runs…</div>
    </div>
  {:else if runId && detail}
    <div class="stat-grid run-stats">
      <div class="stat-card">
        <div class="stat-top"><span>Steps</span><span class="stat-icon"><Icon name="activity" size={15} /></span></div>
        <div class="stat-value">{detail.run.steps}</div>
        <div class="stat-foot"><span>{detail.run.turns} {detail.run.turns === 1 ? "turn" : "turns"}</span><span class="sep">·</span><span>{detail.run.toolCalls} tool calls</span>{#if detail.run.errors > 0}<span class="sep">·</span><span style="color:var(--red)">{detail.run.errors} failed</span>{/if}</div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>Cost equivalent</span><span class="stat-icon"><Icon name="tokens" size={15} /></span></div>
        <div class="stat-value">{detail.run.costUsd > 0 ? formatUsd(detail.run.costUsd) : "—"}</div>
        <div class="stat-foot">{#if detail.run.costUsd > 0}<span>{formatUsd(detail.run.costUsd / Math.max(1, detail.run.steps))} per step</span>{:else}<a href="/settings/pricing">Set prices to see cost</a>{/if}</div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>Tokens</span><span class="stat-icon"><Icon name="tokens" size={15} /></span></div>
        <div class="stat-value">{formatTokens(detail.run.inputTokens + detail.run.outputTokens)}</div>
        <div class="stat-foot"><span>{formatTokens(detail.run.inputTokens)} in</span><span class="sep">·</span><span>{formatTokens(detail.run.cachedTokens)} cached</span><span class="sep">·</span><span>{formatTokens(detail.run.outputTokens)} out</span></div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>Duration</span><span class="stat-icon"><Icon name="clock" size={15} /></span></div>
        <div class="stat-value">{fmt.duration(detail.run.durationMs)}</div>
        <div class="stat-foot"><span>{fmt.duration(detail.run.modelMs)} model</span><span class="sep">·</span><span>{fmt.duration(Math.max(0, detail.run.durationMs - detail.run.modelMs))} tools</span></div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>Generation speed</span><span class="stat-icon"><Icon name="activity" size={15} /></span></div>
        <div class="stat-value">{speed.overall ? speed.overall.toFixed(1) : "—"}<small>tok/s</small></div>
        <div class="stat-foot">
          {#if speed.p50 !== null}<span title="Median step">p50 {speed.p50.toFixed(0)}</span><span class="sep">·</span><span title="Fastest step">max {speed.max?.toFixed(0)}</span>{/if}
          {#if speed.ttft !== null}{#if speed.p50 !== null}<span class="sep">·</span>{/if}<span title="Median time to first token">ttft {formatMs(speed.ttft)}</span>{/if}
        </div>
      </div>
    </div>

    {#if detail.parentRunId || detail.children.length > 0 || detail.run.session}
      <div class="card run-links">
        {#if detail.run.session}<div><span class="faint">Session</span> <span class="mono">{detail.run.session}</span></div>{/if}
        {#if detail.parentRunId}<div><span class="faint">Parent run</span> <button class="link-button" onclick={() => open(detail?.parentRunId ?? null)}>{detail.parentRunId}</button></div>{/if}
        {#if detail.children.length > 0}
          <div><span class="faint">Subagents</span>
            {#each detail.children as child}
              <button class="link-button" onclick={() => open(child.runId)}>{title(child)}</button>
              <span class="faint">({child.steps} steps)</span>
            {/each}
          </div>
        {/if}
      </div>
    {/if}

    <div class="card">
      <div class="card-header">
        <div><div class="card-title">Timeline</div><div class="card-subtitle">Model calls in blue (first token in purple); gaps in amber are tool runs and client time</div></div>
      </div>
      <div class="waterfall">
        {#each waterfall as bar, index}
          <div class="wf-row">
            <a class="wf-label" href="#step-{index + 1}">
              <span class="mono">#{index + 1}</span>
              <span class="wf-model">{bar.step.toolNames ? bar.step.toolNames.replaceAll(/:1(?=,|$)/g, "").replaceAll(":", " ×").replaceAll(",", ", ") : (bar.step.stopReason ?? bar.step.model ?? "")}</span>
            </a>
            <div class="wf-track">
              <span class={["wf-bar", { "wf-err": bar.step.status >= 400 || bar.step.status === 0 }]} style="left:{bar.left}%;width:{bar.width}%" title="{formatMs(bar.step.ms)} model call">
                {#if bar.ttft > 0}<span class="wf-ttft" style="width:{bar.ttft}%"></span>{/if}
              </span>
              {#if bar.gap > 0}
                <span class="wf-gap" style="left:{bar.gapLeft}%;width:{bar.gapWidth}%" title="{formatMs(bar.gap)} until the next step"></span>
              {/if}
            </div>
            <div class="wf-time mono">{formatMs(bar.step.ms)}{#if bar.gap > 0}<span class="faint"> +{formatMs(bar.gap)}</span>{/if}</div>
          </div>
        {/each}
      </div>
    </div>

    {#if detail.system || detail.tools.length > 0 || Object.keys(detail.params).length > 0}
      <div class="card">
        <div class="card-title" style="margin-bottom:10px">Context</div>
        {#if detail.system}
          <details class="fold"><summary>System prompt <span class="faint">{formatNumber(detail.system.length)} chars</span></summary><pre class="content">{detail.system}</pre></details>
        {/if}
        {#if detail.tools.length > 0}
          <details class="fold"><summary>Tools <span class="faint">{detail.tools.length}</span></summary>
            <ul class="tool-list">
              {#each detail.tools as tool}<li><span class="mono">{tool.name}</span>{#if tool.description}<span class="faint"> · {tool.description}</span>{/if}</li>{/each}
            </ul>
          </details>
        {/if}
        {#if Object.keys(detail.params).length > 0}
          <details class="fold"><summary>Request parameters</summary><pre class="content">{JSON.stringify(detail.params, null, 2)}</pre></details>
        {/if}
      </div>
    {/if}

    {#each turns as group}
      <div class="section-label turn-label">{group.turn ? `Turn ${group.turn}` : "Steps"}</div>
      {#each group.steps as { step, index }}
        <div class="card step" id="step-{index + 1}">
          <div class="step-head">
            <span class="mono step-num">#{index + 1}</span>
            <span class="badge {statusClass(step.status)}">{step.status || "ERR"}</span>
            <span class="mono" style="font-size:12px">{step.model ?? step.path}</span>
            <span class="faint step-meta">
              {formatMs(step.ms)}{#if step.ttftMs !== null} · ttft {formatMs(step.ttftMs)}{/if}
              · {formatNumber(step.inputTokens)} in{#if step.cachedTokens > 0} ({formatNumber(step.cachedTokens)} cached){/if} · {formatNumber(step.outputTokens)} out{step.costUsd > 0 ? ` · ${formatUsd(step.costUsd)}` : ""}
              {#if step.tokensPerSec} · {step.tokensPerSec.toFixed(1)} tok/s{/if}
              {#if step.stopReason} · {step.stopReason}{/if}
            </span>
            <a class="link step-raw" href="/logs?q={step.requestId}&id={step.requestId}">Raw</a>
          </div>

          {#each step.input as message}
            <div class="msg">
              <div class="msg-role">{message.role === "tool" ? `tool result${message.toolCallId ? ` · ${message.toolCallId}` : ""}` : message.role}</div>
              {#if message.reasoning}<details class="fold"><summary>Reasoning</summary><pre class="content reasoning">{message.reasoning}</pre></details>{/if}
              {#if message.content}<pre class="content">{message.content}</pre>{/if}
              {#each message.toolCalls ?? [] as call}
                <div class="call-line"><span class="mono">{call.name}</span> <span class="faint mono">{call.arguments.length > 160 ? `${call.arguments.slice(0, 160)}…` : call.arguments}</span></div>
              {/each}
            </div>
          {/each}

          {#if step.output}
            <div class="msg msg-out">
              <div class="msg-role">assistant</div>
              {#if step.output.reasoning}
                <details class="fold" open><summary>Reasoning <span class="faint">{formatNumber(step.output.reasoning.length)} chars</span></summary><pre class="content reasoning">{step.output.reasoning}</pre></details>
              {/if}
              {#if step.output.content}<pre class="content">{step.output.content}</pre>{/if}
              {#each step.output.toolCalls as call}
                <div class="tool-call">
                  <div class="tool-call-head"><Icon name="zap" size={13} /><span class="mono">{call.name}</span>{#if call.id}<span class="faint mono" style="font-size:11px">{call.id}</span>{/if}</div>
                  <pre class="content">{pretty(call.arguments)}</pre>
                  {#if call.result !== null}
                    <details class="fold"><summary>Result <span class="faint">{formatNumber(call.result.length)} chars</span></summary><pre class="content">{call.result}</pre></details>
                  {/if}
                </div>
              {/each}
            </div>
          {:else if step.rawResponse}
            <div class="msg msg-out"><div class="msg-role">response</div><pre class="content">{pretty(step.rawResponse)}</pre></div>
          {/if}
          {#if step.truncated}<div class="faint" style="font-size:11.5px;margin-top:8px">Captured body was cut at 3M characters.</div>{/if}
        </div>
      {/each}
    {/each}
  {:else if list}
    <div class="stat-grid">
      <div class="stat-card">
        <div class="stat-top"><span>Runs</span><span class="stat-icon"><Icon name="activity" size={15} /></span></div>
        <div class="stat-value">{formatNumber(list.summary.runs)}</div>
        <div class="stat-foot"><span>{list.summary.active} active</span><span class="sep">·</span><span>avg {fmt.duration(list.summary.avgDurationMs)}</span>{#if list.summary.errors > 0}<span class="sep">·</span><span style="color:var(--red)">{list.summary.errors} failed steps</span>{/if}</div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>Steps</span><span class="stat-icon"><Icon name="overview" size={15} /></span></div>
        <div class="stat-value">{formatNumber(list.summary.steps)}</div>
        <div class="stat-foot"><span>{list.summary.avgSteps.toFixed(1)} per run</span><span class="sep">·</span><span>{formatNumber(list.summary.toolCalls)} tool calls</span></div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>Cost equivalent</span><span class="stat-icon"><Icon name="tokens" size={15} /></span></div>
        <div class="stat-value">{list.summary.costUsd > 0 ? formatUsd(list.summary.costUsd) : "—"}</div>
        <div class="stat-foot">{#if list.summary.costUsd > 0}<span>{formatUsd(list.summary.costUsd / Math.max(1, list.summary.runs))} per run</span>{:else}<a href="/settings/pricing">Set prices to see cost</a>{/if}</div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>Tokens</span><span class="stat-icon"><Icon name="tokens" size={15} /></span></div>
        <div class="stat-value">{formatTokens(list.summary.inputTokens + list.summary.outputTokens)}</div>
        <div class="stat-foot"><span>{formatTokens(list.summary.inputTokens)} in</span><span class="sep">·</span><span>{formatTokens(list.summary.cachedTokens)} cached</span><span class="sep">·</span><span>{formatTokens(list.summary.outputTokens)} out</span></div>
      </div>
    </div>

    <div class="grid-2">
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Runs</div><div class="card-subtitle">Runs started per bucket, by client</div></div>
          <div class="chart-figure">{formatNumber(list.summary.runs)}<small>runs</small></div>
        </div>
        <TimeChart label="Runs by client" {times} bucketMs={list.bucketMs} series={list.clients.keys.map((k, i) => ({ label: k, color: colorFor(k, i), values: list?.clients.runs[i] ?? [] }))} />
      </div>
      <div class="card chart-card">
        <div class="card-header">
          <div><div class="card-title">Token usage</div><div class="card-subtitle">Input, cached input, and output tokens in runs</div></div>
          <div class="chart-figure">{formatTokens(list.summary.inputTokens + list.summary.outputTokens)}<small>tokens</small></div>
        </div>
        <TimeChart label="Run token usage" {times} bucketMs={list.bucketMs} format={fmt.tokens} series={[
          { label: "Input", color: "#3e3e3e", values: list.series.map((p) => Math.max(0, p.inputTokens - p.cachedTokens)) },
          { label: "Cached", color: "#45d483", values: list.series.map((p) => p.cachedTokens) },
          { label: "Output", color: "#0070f3", values: list.series.map((p) => p.outputTokens) },
        ]} />
      </div>
    </div>

    <div class="filter-bar">
      <input class="input" style="flex:1;min-width:200px" type="search" placeholder="Search run, session, name, model, client…" bind:value={q} oninput={onSearch} />
      <select bind:value={key} onchange={() => { syncUrl(); void load(); }} aria-label="Token">
        <option value="">Any token</option>
        {#each list.facets.keys as option}<option value={option}>{option}</option>{/each}
      </select>
    </div>

    <div class="card card-flush">
      {#if list.runs.length === 0}
        <div class="empty">
          <strong>No agent runs yet</strong>
          Chat and Responses requests show up here grouped by session. Agents that send a session header (OpenCode, Codex, Claude Code, pi) group exactly; others group by conversation. Send <span class="mono">x-agent-run-id</span> and <span class="mono">x-agent-run-name</span> to set them yourself.
        </div>
      {:else}
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>Run</th><th>Status</th><th class="hide-mobile">Client</th>
                <th class="num">Steps</th><th class="num hide-mobile">Turns</th><th class="num">Tools</th>
                <th class="num">Tokens</th>{#if runCost}<th class="num">Cost</th>{/if}<th class="num hide-mobile">Duration</th><th class="num">Last</th>
              </tr>
            </thead>
            <tbody>
              {#each list.runs as run (run.runId)}
                <tr class="log-row" onclick={() => open(run.runId)}>
                  <td style="max-width:320px">
                    <div class="run-name">{title(run)}{#if run.parentSession}<span class="badge badge-purple" style="margin-left:6px;padding:1px 5px;font-size:10px">subagent</span>{/if}</div>
                    <div class="faint mono" style="font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{run.models.join(", ")}{#if run.session && title(run) !== run.session} · {run.session}{/if}</div>
                  </td>
                  <td><span class={["badge", run.status === "active" ? "badge-ok" : ""]}>{run.status}</span>{#if run.errors > 0} <span class="badge badge-err">{run.errors} err</span>{/if}</td>
                  <td class="hide-mobile" style="font-size:12px">{run.client ?? "—"}<div class="faint" style="font-size:11px">{run.keyName ?? ""}</div></td>
                  <td class="num">{run.steps}</td>
                  <td class="num hide-mobile">{run.turns}</td>
                  <td class="num">{run.toolCalls}</td>
                  <td class="num">{formatTokens(run.inputTokens)} → {formatTokens(run.outputTokens)}</td>
                  {#if runCost}<td class="num">{run.costUsd > 0 ? formatUsd(run.costUsd) : "—"}</td>{/if}
                  <td class="num hide-mobile">{fmt.duration(run.durationMs)}</td>
                  <td class="num muted" title={formatDate(run.lastAt)}>{formatRelative(run.lastAt)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .back { font-size: 12.5px; margin-bottom: 6px; color: var(--text-muted); }
  .run-title { overflow-wrap: anywhere; }
  .page-subtitle .badge { margin-right: 6px; }
  .run-name { font-weight: 550; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .run-links { display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; }
  .run-links .link-button { margin-left: 6px; }
  .waterfall { display: flex; flex-direction: column; gap: 4px; }
  .wf-row { display: grid; grid-template-columns: 180px minmax(0, 1fr) 110px; gap: 10px; align-items: center; font-size: 12px; }
  .wf-label { display: flex; gap: 8px; color: var(--text-muted); text-decoration: none; min-width: 0; }
  .wf-label:hover { color: var(--text); }
  .wf-model { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .wf-track { position: relative; height: 14px; background: var(--panel-3); border-radius: 3px; }
  .wf-bar { position: absolute; top: 0; bottom: 0; background: #0070f3; border-radius: 3px; overflow: hidden; }
  .wf-bar.wf-err { background: #ff6166; }
  .wf-ttft { position: absolute; left: 0; top: 0; bottom: 0; background: #bf7af0; }
  .wf-gap { position: absolute; top: 5px; height: 4px; background: #f5a524; opacity: 0.7; border-radius: 2px; }
  .wf-time { text-align: right; font-size: 11.5px; }
  .turn-label { margin-top: 8px; }
  .step { display: flex; flex-direction: column; gap: 10px; scroll-margin-top: 130px; }
  .step-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .step-num { color: var(--text-muted); font-size: 12px; }
  .step-meta { font-size: 11.5px; }
  @media (min-width: 1121px) {
    .run-stats { grid-template-columns: repeat(5, minmax(0, 1fr)); }
  }
  .step-raw { margin-left: auto; font-size: 12px; }
  .msg { border-left: 2px solid var(--border); padding-left: 12px; display: flex; flex-direction: column; gap: 6px; }
  .msg-out { border-left-color: #0070f3; }
  .msg-role { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-faint); }
  .content { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--mono); font-size: 12px; line-height: 1.5; max-height: 420px; overflow: auto; background: var(--panel-2, #0a0a0a); border: 1px solid var(--border); border-radius: 6px; padding: 10px 12px; }
  .reasoning { color: var(--text-muted); font-style: italic; }
  .fold summary { cursor: pointer; font-size: 12px; color: var(--text-muted); padding: 2px 0; }
  .fold[open] summary { margin-bottom: 6px; }
  .fold + .fold { margin-top: 6px; }
  .tool-call { border: 1px solid var(--border); border-radius: 8px; padding: 10px; display: flex; flex-direction: column; gap: 6px; }
  .tool-call-head { display: flex; align-items: center; gap: 6px; font-size: 12.5px; color: #f5a524; }
  .tool-call-head .mono { color: var(--text); }
  .call-line { font-size: 12px; overflow-wrap: anywhere; }
  .tool-list { margin: 0; padding-left: 18px; font-size: 12px; display: flex; flex-direction: column; gap: 3px; }
  @media (max-width: 720px) {
    .wf-row { grid-template-columns: 90px minmax(0, 1fr) 70px; }
  }
</style>
