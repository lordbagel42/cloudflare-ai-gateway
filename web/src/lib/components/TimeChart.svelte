<script lang="ts">
import { onMount } from "svelte";
import { formatAxisTime } from "#lib/api";
import { type Formatter, fmt, niceMax, type TimeSeries } from "#lib/charts";

let {
  times,
  bucketMs,
  series,
  mode = "stacked",
  format = fmt.count,
  height = 200,
  label = "Chart",
}: {
  times: number[];
  bucketMs: number;
  series: TimeSeries[];
  mode?: "stacked" | "line";
  format?: Formatter;
  height?: number;
  label?: string;
} = $props();

let containerEl: HTMLDivElement | undefined = $state();
let width = $state(600);
let hoverIndex = $state<number | null>(null);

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

const pad = { top: 10, right: 6, bottom: 22, left: 44 };
const plotW = $derived(width - pad.left - pad.right);
const plotH = $derived(height - pad.top - pad.bottom);
const slot = $derived(times.length > 0 ? plotW / times.length : plotW);
const center = (index: number) => pad.left + slot * (index + 0.5);

const totals = $derived(
  times.map((_, index) =>
    series.reduce((sum, s) => sum + (s.values[index] ?? 0), 0),
  ),
);
const max = $derived(
  niceMax(
    mode === "stacked"
      ? Math.max(0, ...totals)
      : Math.max(0, ...series.flatMap((s) => s.values.map((v) => v ?? 0))),
  ),
);
const y = (value: number) => pad.top + plotH - (value / max) * plotH;
// A line of zeros is data (0% errors); only stacked zeros mean no traffic.
const empty = $derived(
  series.every((s) =>
    s.values.every((v) => v === null || (mode === "stacked" && v === 0)),
  ),
);

const grid = $derived(
  [0, 0.5, 1].map((fraction) => ({ y: y(max * fraction), value: max * fraction })),
);

const barWidth = $derived(Math.max(1, Math.min(slot * 0.72, 22)));

const stacks = $derived(
  times.map((_, index) => {
    let base = 0;
    return series.map((s) => {
      const value = s.values[index] ?? 0;
      const rect = { y: y(base + value), h: (value / max) * plotH, color: s.color };
      base += value;
      return rect;
    });
  }),
);

const paths = $derived(
  series.map((s) => {
    let d = "";
    let open = false;
    s.values.forEach((value, index) => {
      if (value === null) {
        open = false;
        return;
      }
      d += `${open ? "L" : "M"}${center(index).toFixed(1)},${y(value).toFixed(1)}`;
      open = true;
    });
    return d;
  }),
);

const ticks = $derived.by(() => {
  if (times.length === 0) return [];
  const count = Math.min(width < 420 ? 3 : 5, times.length);
  const indices = new Set<number>();
  for (let i = 0; i < count; i++) {
    indices.add(count === 1 ? 0 : Math.round((i / (count - 1)) * (times.length - 1)));
  }
  return [...indices].map((index) => ({
    x: center(index),
    label: formatAxisTime(times[index] ?? 0, bucketMs),
  }));
});

function handleMove(event: PointerEvent) {
  const rect = (event.currentTarget as SVGSVGElement).getBoundingClientRect();
  if (rect.width <= 0 || times.length === 0) return;
  const svgX = ((event.clientX - rect.left) / rect.width) * width;
  const index = Math.floor((svgX - pad.left) / slot);
  hoverIndex = index >= 0 && index < times.length ? index : null;
}

const tooltipLeft = $derived(
  hoverIndex === null ? 0 : Math.min(85, Math.max(15, (center(hoverIndex) / width) * 100)),
);
</script>

<div class="chart" bind:this={containerEl}>
  <svg
    viewBox="0 0 {width} {height}"
    style="height:{height}px"
    preserveAspectRatio="none"
    role="img"
    aria-label={label}
    onpointermove={handleMove}
    onpointerleave={() => (hoverIndex = null)}
  >
    {#each grid as line}
      <line x1={pad.left} x2={width - pad.right} y1={line.y} y2={line.y} stroke="rgba(255,255,255,0.07)" />
      <text x={pad.left - 8} y={line.y + 3.5} text-anchor="end" class="axis">{format(line.value)}</text>
    {/each}
    {#each ticks as tick}
      <text x={tick.x} y={height - 6} text-anchor="middle" class="axis">{tick.label}</text>
    {/each}

    {#if hoverIndex !== null}
      <rect
        x={pad.left + slot * hoverIndex}
        y={pad.top}
        width={slot}
        height={plotH}
        fill="rgba(255,255,255,0.04)"
      />
    {/if}

    {#if mode === "stacked"}
      {#each stacks as column, index}
        {#each column as rect}
          {#if rect.h > 0}
            <rect
              x={center(index) - barWidth / 2}
              y={rect.y}
              width={barWidth}
              height={Math.max(1, rect.h)}
              fill={rect.color}
              opacity={hoverIndex === null || hoverIndex === index ? 1 : 0.55}
            />
          {/if}
        {/each}
      {/each}
    {:else}
      {#each series as s, index}
        <path
          d={paths[index]}
          fill="none"
          stroke={s.color}
          stroke-width="1.75"
          stroke-dasharray={s.dashed ? "4 3" : undefined}
          stroke-linejoin="round"
          stroke-linecap="round"
        />
        {#each s.values as value, i}
          {#if value !== null && (hoverIndex === i || (s.values[i - 1] ?? null) === null && (s.values[i + 1] ?? null) === null)}
            <circle cx={center(i)} cy={y(value)} r={hoverIndex === i ? 3.5 : 2} fill={s.color} stroke="#0a0a0a" stroke-width="1.5" />
          {/if}
        {/each}
      {/each}
    {/if}
  </svg>

  {#if empty}
    <div class="chart-empty">No data in this range</div>
  {/if}

  {#if hoverIndex !== null && !empty}
    <div class="chart-tooltip" style="left:{tooltipLeft}%">
      <div class="tt-title">
        {new Date(times[hoverIndex] ?? 0).toLocaleString("en-US", {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        })}
      </div>
      {#each series as s}
        <div class="tt-row">
          <span><span class="legend-swatch" style="background:{s.color};display:inline-block;margin-right:6px"></span>{s.label}</span>
          <span>{s.values[hoverIndex] === null ? "—" : format(s.values[hoverIndex] ?? 0)}</span>
        </div>
      {/each}
      {#if mode === "stacked" && series.length > 1}
        <div class="tt-row tt-total"><span>Total</span><span>{format(totals[hoverIndex] ?? 0)}</span></div>
      {/if}
    </div>
  {/if}

  <div class="chart-legend" style="margin-top:8px">
    {#each series as s}
      <span class="legend-item"><span class="legend-swatch" style="background:{s.color}"></span>{s.label}</span>
    {/each}
  </div>
</div>
