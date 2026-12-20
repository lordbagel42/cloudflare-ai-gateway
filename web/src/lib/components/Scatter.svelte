<script lang="ts">
import { onMount } from "svelte";
import { type Formatter, niceMax, type ScatterDatum } from "#lib/charts";

let {
  points,
  xFormat,
  yFormat,
  xLabel,
  yLabel,
  height = 220,
}: {
  points: ScatterDatum[];
  xFormat: Formatter;
  yFormat: Formatter;
  xLabel: string;
  yLabel: string;
  height?: number;
} = $props();

let containerEl: HTMLDivElement | undefined = $state();
let width = $state(500);
let hover = $state<ScatterDatum | null>(null);

onMount(() => {
  if (!containerEl) return;
  const update = () => {
    if (containerEl) width = Math.max(240, Math.round(containerEl.clientWidth));
  };
  update();
  const observer = new ResizeObserver(update);
  observer.observe(containerEl);
  return () => observer.disconnect();
});

const pad = { top: 10, right: 10, bottom: 34, left: 48 };
const plotW = $derived(width - pad.left - pad.right);
const plotH = $derived(height - pad.top - pad.bottom);
const maxX = $derived(niceMax(Math.max(0, ...points.map((p) => p.x))));
const maxY = $derived(niceMax(Math.max(0, ...points.map((p) => p.y))));
const px = (x: number) => pad.left + (x / maxX) * plotW;
const py = (y: number) => pad.top + plotH - (y / maxY) * plotH;
const fractions = [0, 0.5, 1];
</script>

<div class="chart" bind:this={containerEl}>
  <svg viewBox="0 0 {width} {height}" style="height:{height}px" role="img" aria-label="{yLabel} by {xLabel}">
    {#each fractions as f}
      <line x1={pad.left} x2={width - pad.right} y1={py(maxY * f)} y2={py(maxY * f)} stroke="rgba(255,255,255,0.07)" />
      <text x={pad.left - 8} y={py(maxY * f) + 3.5} text-anchor="end" class="axis">{yFormat(maxY * f)}</text>
      <text x={px(maxX * f)} y={pad.top + plotH + 14} text-anchor={f === 0 ? "start" : f === 1 ? "end" : "middle"} class="axis">{xFormat(maxX * f)}</text>
    {/each}
    <text x={pad.left + plotW / 2} y={height - 3} text-anchor="middle" class="axis axis-title">{xLabel}</text>
    {#each points as p}
      <circle
        role="presentation"
        cx={px(p.x)}
        cy={py(p.y)}
        r={hover === p ? 5 : 3}
        fill={p.color}
        fill-opacity={hover === null || hover === p ? 0.75 : 0.3}
        stroke={hover === p ? "#ededed" : "none"}
        onpointerenter={() => (hover = p)}
        onpointerleave={() => (hover = null)}
      />
    {/each}
  </svg>
  {#if points.length === 0}
    <div class="chart-empty">No token-bearing requests in this range</div>
  {/if}
  {#if hover}
    <div class="chart-tooltip" style="left:{Math.min(85, Math.max(15, (px(hover.x) / width) * 100))}%">
      <div class="tt-title">{hover.title}</div>
      <div class="tt-row"><span>{xLabel}</span><span>{xFormat(hover.x)}</span></div>
      <div class="tt-row"><span>{yLabel}</span><span>{yFormat(hover.y)}</span></div>
    </div>
  {/if}
</div>
