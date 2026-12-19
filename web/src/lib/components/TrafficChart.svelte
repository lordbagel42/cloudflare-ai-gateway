<script lang="ts">
import { onMount } from "svelte";
import type { StatsPoint } from "#lib/api";
import { formatAxisTime, formatMs, formatNumber, formatTokens } from "#lib/api";

let {
  series,
  bucketMs,
  metric,
}: {
  series: StatsPoint[];
  bucketMs: number;
  metric: "requests" | "tokens" | "latency";
} = $props();

let containerEl: HTMLDivElement | undefined = $state();
let chartWidth = $state(760);

onMount(() => {
  if (!containerEl) return;
  const update = () => {
    if (containerEl)
      chartWidth = Math.max(280, Math.round(containerEl.clientWidth));
  };
  update();
  const observer = new ResizeObserver(update);
  observer.observe(containerEl);
  return () => observer.disconnect();
});

const width = $derived(chartWidth);
const height = 220;
const pad = { top: 14, right: 10, bottom: 26, left: 46 };
const plotW = $derived(width - pad.left - pad.right);
const plotH = height - pad.top - pad.bottom;

let hoverIndex = $state<number | null>(null);

const values = $derived.by(() => {
  if (metric === "requests") return series.map((p) => p.requests);
  if (metric === "tokens")
    return series.map((p) => p.inputTokens + p.outputTokens);
  return series.map((p) => p.avgMs);
});

const maxValue = $derived.by(() => {
  const max = Math.max(0, ...values);
  if (max <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(max));
  const step = magnitude / 2;
  return Math.ceil(max / step) * step;
});

const gridLines = $derived(
  [0, 0.25, 0.5, 0.75, 1].map((fraction) => ({
    y: pad.top + plotH - fraction * plotH,
    value: maxValue * fraction,
  })),
);

function barHeight(value: number): number {
  return Math.max(0, (value / maxValue) * plotH);
}

const bars = $derived.by(() => {
  if (series.length === 0) return [];
  const slot = plotW / series.length;
  const barWidth = Math.max(1, Math.min(slot * 0.68, 26));
  return series.map((point, index) => {
    const centerX = pad.left + slot * (index + 0.5);
    const x = centerX - barWidth / 2;
    const requests = barHeight(point.requests);
    const errors = Math.min(requests, barHeight(point.errors));
    const input = barHeight(point.inputTokens);
    const output = barHeight(point.outputTokens);
    const base = pad.top + plotH;
    return {
      index,
      x,
      width: barWidth,
      errorY: base - requests,
      errorHeight: errors,
      okY: base - requests + errors,
      okHeight: Math.max(0, requests - errors),
      inputY: base - input,
      inputHeight: input,
      outputY: base - input - output,
      outputHeight: output,
    };
  });
});

const latencyLine = $derived.by(() => {
  if (metric !== "latency" || series.length === 0) return "";
  return series
    .map((point, index) => {
      const x =
        pad.left +
        (series.length === 1
          ? plotW / 2
          : (index / (series.length - 1)) * plotW);
      const y = pad.top + plotH - (point.avgMs / maxValue) * plotH;
      return `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
});

const latencyArea = $derived.by(() => {
  if (metric !== "latency" || series.length === 0) return "";
  const baseY = pad.top + plotH;
  const firstX = pad.left;
  const lastX = pad.left + (series.length === 1 ? plotW / 2 : plotW);
  return `${latencyLine} L${lastX.toFixed(1)},${baseY} L${firstX.toFixed(1)},${baseY} Z`;
});

const latencyHover = $derived.by(() => {
  if (
    metric !== "latency" ||
    hoverIndex === null ||
    hoverIndex < 0 ||
    series.length === 0
  ) {
    return null;
  }
  const point = series[hoverIndex];
  if (!point) return null;
  const x =
    pad.left +
    (series.length === 1
      ? plotW / 2
      : (hoverIndex / (series.length - 1)) * plotW);
  return {
    x,
    y: pad.top + plotH - (point.avgMs / maxValue) * plotH,
  };
});

const barHoverX = $derived.by(() => {
  if (hoverIndex === null || series.length === 0) return null;
  const slot = plotW / series.length;
  return pad.left + slot * (hoverIndex + 0.5);
});

const xLabels = $derived.by(() => {
  if (series.length === 0) return [];
  const maxTicks = width < 440 ? 3 : 5;
  const count = Math.min(maxTicks, series.length);
  const indices = new Set<number>();
  for (let i = 0; i < count; i++) {
    indices.add(
      count === 1 ? 0 : Math.round((i / (count - 1)) * (series.length - 1)),
    );
  }
  return [...indices].map((index) => {
    const point = series[index];
    const x =
      pad.left +
      (series.length === 1 ? plotW / 2 : (index / (series.length - 1)) * plotW);
    return {
      index,
      x,
      label: point ? formatAxisTime(point.t, bucketMs) : "",
    };
  });
});

function handleMove(event: PointerEvent) {
  const svg = event.currentTarget as SVGSVGElement;
  const rect = svg.getBoundingClientRect();
  if (rect.width <= 0 || series.length === 0) return;
  const svgX = ((event.clientX - rect.left) / rect.width) * width;
  const ratio = (svgX - pad.left) / plotW;
  const index = Math.round(ratio * Math.max(0, series.length - 1));
  hoverIndex = Math.max(0, Math.min(series.length - 1, index));
}

const hovered = $derived(
  hoverIndex !== null && hoverIndex >= 0 ? series[hoverIndex] : null,
);

const hoverLeft = $derived.by(() => {
  if (hoverIndex === null || series.length === 0) return 0;
  const x =
    pad.left +
    (series.length === 1
      ? plotW / 2
      : (hoverIndex / (series.length - 1)) * plotW);
  return (x / width) * 100;
});
</script>

<div class="chart" bind:this={containerEl}>
  {#if series.length === 0}
    <div class="empty">No data in this range yet.</div>
  {:else}
    <svg
      viewBox="0 0 {width} {height}"
      preserveAspectRatio="none"
      role="img"
      aria-label="Traffic chart"
      onpointermove={handleMove}
      onpointerleave={() => (hoverIndex = null)}
    >
      <defs>
        <linearGradient id="latency-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#fbbf24" stop-opacity="0.28" />
          <stop offset="100%" stop-color="#fbbf24" stop-opacity="0.01" />
        </linearGradient>
      </defs>

      {#each gridLines as line}
        <line
          x1={pad.left}
          x2={width - pad.right}
          y1={line.y}
          y2={line.y}
          stroke="rgba(255,255,255,0.06)"
          stroke-width="1"
        />
        <text
          x={pad.left - 8}
          y={line.y + 3.5}
          text-anchor="end"
          fill="#5f6b80"
          font-size="10"
          font-family="Geist Mono Variable, monospace"
        >
          {#if metric === "tokens"}
            {formatTokens(line.value)}
          {:else if metric === "latency"}
            {formatMs(line.value)}
          {:else}
            {formatNumber(line.value)}
          {/if}
        </text>
      {/each}

      {#each xLabels as tick}
        <text
          x={tick.x}
          y={height - 8}
          text-anchor="middle"
          fill="#5f6b80"
          font-size="10"
          font-family="Geist Mono Variable, monospace"
        >
          {tick.label}
        </text>
      {/each}

      {#if metric === "latency"}
        <path d={latencyArea} fill="url(#latency-fill)" />
        <path
          d={latencyLine}
          fill="none"
          stroke="#fbbf24"
          stroke-width="2"
          stroke-linejoin="round"
          stroke-linecap="round"
        />
        {#if latencyHover}
          <line
            x1={latencyHover.x}
            x2={latencyHover.x}
            y1={pad.top}
            y2={pad.top + plotH}
            stroke="rgba(255,255,255,0.15)"
            stroke-width="1"
          />
          <circle
            cx={latencyHover.x}
            cy={latencyHover.y}
            r="4"
            fill="#fbbf24"
            stroke="#0b0e14"
            stroke-width="2"
          />
        {/if}
      {:else}
        {#each bars as bar (bar.index)}
          {#if metric === "requests"}
            {#if bar.okHeight > 0}
              <rect
                x={bar.x}
                y={bar.okY}
                width={bar.width}
                height={bar.okHeight}
                rx="2"
                fill={bar.index === hoverIndex
                  ? "#7dd3fc"
                  : "rgba(56,189,248,0.62)"}
              />
            {/if}
            {#if bar.errorHeight > 0}
              <rect
                x={bar.x}
                y={bar.errorY}
                width={bar.width}
                height={bar.errorHeight}
                rx="2"
                fill="#fb7185"
              />
            {/if}
          {:else}
            {#if bar.inputHeight > 0}
              <rect
                x={bar.x}
                y={bar.inputY}
                width={bar.width}
                height={bar.inputHeight}
                rx="2"
                fill="rgba(125,211,252,0.34)"
              />
            {/if}
            {#if bar.outputHeight > 0}
              <rect
                x={bar.x}
                y={bar.outputY}
                width={bar.width}
                height={bar.outputHeight}
                rx="2"
                fill={bar.index === hoverIndex
                  ? "#a78bfa"
                  : "rgba(167,139,250,0.8)"}
              />
            {/if}
          {/if}
        {/each}
        {#if barHoverX !== null}
          <line
            x1={barHoverX}
            x2={barHoverX}
            y1={pad.top}
            y2={pad.top + plotH}
            stroke="rgba(255,255,255,0.15)"
            stroke-width="1"
          />
        {/if}
      {/if}
    </svg>

    {#if hovered && hoverIndex !== null}
      <div class="chart-tooltip" style="left: {hoverLeft}%">
        <div class="tt-title">
          {new Date(hovered.t).toLocaleString("en-US", {
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })}
        </div>
        {#if metric === "requests"}
          <div class="tt-row"><span>Requests</span><span>{hovered.requests}</span></div>
          <div class="tt-row"><span>Errors</span><span style="color:var(--red)">{hovered.errors}</span></div>
        {:else if metric === "tokens"}
          <div class="tt-row"><span>Input</span><span>{formatNumber(hovered.inputTokens)}</span></div>
          <div class="tt-row"><span>Output</span><span>{formatNumber(hovered.outputTokens)}</span></div>
        {:else}
          <div class="tt-row"><span>Avg latency</span><span>{formatMs(hovered.avgMs)}</span></div>
        {/if}
      </div>
    {/if}
  {/if}
</div>
