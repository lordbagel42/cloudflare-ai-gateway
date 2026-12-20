<script lang="ts">
import { RANGES, type Range } from "#lib/charts";

let { value, onchange }: { value: Range; onchange: (range: Range) => void } =
  $props();
</script>

<div class="segmented" role="group" aria-label="Time range">
  {#each RANGES as option}
    <button
      class={value === option.value ? "active" : ""}
      onclick={() => value !== option.value && onchange(option.value)}
    >
      {option.label}
    </button>
  {/each}
</div>
