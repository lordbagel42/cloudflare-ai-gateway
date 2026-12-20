<script lang="ts">
import { type BarItem, type Formatter, fmt } from "#lib/charts";

let {
  items,
  format = fmt.count,
  empty = "No data in this range",
  limit = 10,
}: {
  items: BarItem[];
  format?: Formatter;
  empty?: string;
  limit?: number;
} = $props();

const shown = $derived(items.slice(0, limit));
const max = $derived(Math.max(1, ...shown.map((item) => item.value)));
</script>

{#if shown.length === 0}
  <div class="chart-empty static">{empty}</div>
{:else}
  <ul class="bar-list">
    {#each shown as item}
      <li>
        <div class="bar-list-fill" style="width:{Math.max(1.5, (item.value / max) * 100)}%;{item.color ? `background:${item.color}26;border-left:2px solid ${item.color}` : ''}"></div>
        <span class="bar-list-label mono" title={item.label}>{item.label}</span>
        {#if item.detail}<span class="bar-list-detail">{item.detail}</span>{/if}
        <span class="bar-list-value">{format(item.value)}</span>
      </li>
    {/each}
  </ul>
{/if}
