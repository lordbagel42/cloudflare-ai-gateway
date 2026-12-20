<script lang="ts">
import type { HistogramBin } from "#lib/api";
import { binLabel, type Formatter, fmt, niceMax } from "#lib/charts";

let {
  bins,
  format = fmt.count,
  color = "#0070f3",
  height = 170,
}: {
  bins: HistogramBin[];
  format?: Formatter;
  color?: string;
  height?: number;
} = $props();

const total = $derived(bins.reduce((sum, bin) => sum + bin.count, 0));
const max = $derived(niceMax(Math.max(0, ...bins.map((bin) => bin.count))));
let hover = $state<number | null>(null);
</script>

<div class="histogram" style="height:{height}px">
  {#if total === 0}
    <div class="chart-empty">No data in this range</div>
  {/if}
  <div class="histogram-bars">
    {#each bins as bin, index}
      <div
        class="histogram-col"
        role="presentation"
        onpointerenter={() => (hover = index)}
        onpointerleave={() => (hover = null)}
      >
        <div class="histogram-count">{hover === index || bin.count === max ? bin.count : ""}</div>
        <div
          class="histogram-bar"
          style="height:{bin.count > 0 ? Math.max(2, (bin.count / max) * 100) : 0}%;background:{color};opacity:{hover === null || hover === index ? 1 : 0.5}"
          title="{binLabel(bin.lo, bin.hi, format)}: {bin.count} ({total > 0 ? Math.round((bin.count / total) * 100) : 0}%)"
        ></div>
      </div>
    {/each}
  </div>
  <div class="histogram-labels">
    {#each bins as bin, index}
      <span class={["histogram-label", { active: hover === index }]}>{bin.hi === null ? `${format(bin.lo)}+` : format(bin.lo)}</span>
    {/each}
  </div>
</div>
