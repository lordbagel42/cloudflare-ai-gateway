<script lang="ts">
let { cells }: { cells: number[][] } = $props();

const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const max = $derived(Math.max(1, ...cells.flat()));
const total = $derived(cells.flat().reduce((sum, value) => sum + value, 0));
let hover = $state<{ day: number; hour: number } | null>(null);

function hourLabel(hour: number): string {
  if (hour === 0) return "12a";
  if (hour === 12) return "12p";
  return hour < 12 ? `${hour}a` : `${hour - 12}p`;
}
</script>

<div class="heatmap">
  <div class="heatmap-grid">
    {#each cells as row, day}
      <span class="heatmap-day">{days[day]}</span>
      {#each row as value, hour}
        <span
          class="heatmap-cell"
          role="presentation"
          style="background:{value > 0 ? `rgba(0,112,243,${0.12 + 0.88 * (value / max)})` : 'var(--panel-2)'}"
          title="{days[day]} {hourLabel(hour)}: {value} requests"
          onpointerenter={() => (hover = { day, hour })}
          onpointerleave={() => (hover = null)}
        ></span>
      {/each}
    {/each}
    <span></span>
    {#each Array.from({ length: 24 }, (_, hour) => hour) as hour}
      <span class="heatmap-hour">{hour % 3 === 0 ? hourLabel(hour) : ""}</span>
    {/each}
  </div>
  <div class="heatmap-foot">
    {#if hover}
      {days[hover.day]} {hourLabel(hover.hour)}–{hourLabel((hover.hour + 1) % 24)}:
      <strong>{cells[hover.day]?.[hover.hour] ?? 0}</strong> requests
    {:else if total === 0}
      No data in this range
    {:else}
      Busiest hour: {max} requests · local time
    {/if}
  </div>
</div>
