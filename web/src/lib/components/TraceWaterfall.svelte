<script lang="ts">
import { formatMs, type Span } from "#lib/api";
import { colorFor } from "#lib/charts";

let { spans, selectedId = $bindable(null) }: { spans: Span[]; selectedId?: string | null } = $props();

/** Spans in tree order (parent before children), each with its depth. */
const rows = $derived.by(() => {
  const ids = new Set(spans.map((s) => s.spanId));
  const children = new Map<string, Span[]>();
  const roots: Span[] = [];
  for (const span of spans) {
    if (span.parentSpanId && ids.has(span.parentSpanId)) {
      const list = children.get(span.parentSpanId) ?? [];
      list.push(span);
      children.set(span.parentSpanId, list);
    } else {
      roots.push(span);
    }
  }
  const out: Array<{ span: Span; depth: number }> = [];
  const walk = (span: Span, depth: number) => {
    out.push({ span, depth });
    for (const child of (children.get(span.spanId) ?? []).sort((a, b) => a.start - b.start)) {
      walk(child, depth + 1);
    }
  };
  for (const root of roots.sort((a, b) => a.start - b.start)) walk(root, 0);
  return out;
});

const start = $derived(Math.min(...spans.map((s) => s.start)));
const total = $derived(Math.max(1, Math.max(...spans.map((s) => s.end)) - start));
const services = $derived([...new Set(spans.map((s) => s.service))]);
const color = (span: Span) =>
  span.status === "error" ? "#ff6166" : colorFor(span.service, services.indexOf(span.service));
const pct = (t: number) => `${((t - start) / total) * 100}%`;
const selected = $derived(spans.find((s) => s.spanId === selectedId) ?? null);
</script>

<div class="trace">
  <div class="trace-head"><span>Span</span><span>{formatMs(total)}</span></div>
  {#each rows as { span, depth } (span.spanId)}
    <button
      type="button"
      class={["trace-row", { active: span.spanId === selectedId }]}
      onclick={() => (selectedId = selectedId === span.spanId ? null : span.spanId)}
    >
      <span class="trace-name" style="padding-left:{depth * 12}px" title="{span.service} · {span.name}">
        {#if services.length > 1}<span class="trace-service" style="color:{color(span)}">{span.service}</span>{/if}
        {span.name}
      </span>
      <span class="trace-track">
        <span class="trace-bar" style="left:{pct(span.start)};width:max(2px, {((span.end - span.start) / total) * 100}%);background:{color(span)}"></span>
        {#each span.events as event}
          <span class="trace-event" style="left:{pct(event.time)}" title={event.name}></span>
        {/each}
      </span>
      <span class="trace-ms">{formatMs(span.end - span.start) === "—" ? "0ms" : formatMs(span.end - span.start)}</span>
    </button>
  {/each}

  {#if selected}
    <dl class="trace-attrs">
      <dt>span</dt><dd class="mono">{selected.spanId}</dd>
      <dt>service</dt><dd>{selected.service}</dd>
      {#if selected.statusMessage}<dt>status</dt><dd style="color:var(--red)">{selected.statusMessage}</dd>{/if}
      {#each Object.entries(selected.attributes) as [key, value]}
        <dt>{key}</dt><dd class="mono">{String(value)}</dd>
      {/each}
      {#each selected.events as event}
        <dt>event</dt><dd>{event.name} at +{formatMs(event.time - start)}{event.attributes ? ` ${JSON.stringify(event.attributes)}` : ""}</dd>
      {/each}
    </dl>
  {/if}
</div>

<style>
  .trace { display: flex; flex-direction: column; gap: 2px; }
  .trace-head { display: flex; justify-content: space-between; font-size: 11px; color: var(--text-faint); margin-bottom: 4px; }
  .trace-row {
    display: grid;
    grid-template-columns: minmax(120px, 38%) 1fr 64px;
    gap: 10px;
    align-items: center;
    height: 26px;
    padding: 0 6px;
    border: 0;
    border-radius: 5px;
    background: none;
    color: var(--text);
    font: inherit;
    font-size: 12px;
    text-align: left;
    cursor: pointer;
  }
  .trace-row:hover, .trace-row.active { background: var(--panel-3); }
  .trace-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--mono); font-size: 11.5px; }
  .trace-service { margin-right: 6px; font-size: 10.5px; }
  .trace-track { position: relative; height: 10px; }
  .trace-bar { position: absolute; top: 0; height: 10px; border-radius: 3px; opacity: 0.85; }
  .trace-event { position: absolute; top: -2px; width: 2px; height: 14px; background: var(--text); border-radius: 1px; }
  .trace-ms { text-align: right; font-family: var(--mono); font-size: 11px; color: var(--text-muted); }
  .trace-attrs {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 3px 12px;
    margin: 8px 0 0;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 6px;
    font-size: 11.5px;
  }
  .trace-attrs dt { color: var(--text-faint); }
  .trace-attrs dd { margin: 0; overflow-wrap: anywhere; }
</style>
