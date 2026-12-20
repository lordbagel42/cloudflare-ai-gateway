<script lang="ts">
let {
  values,
  color = "#0070f3",
  max,
  height = 36,
  label,
}: {
  values: number[];
  color?: string;
  max?: number;
  height?: number;
  label: string;
} = $props();

const W = 120;
const top = $derived(Math.max(max ?? 0, ...values, 1e-9));
const points = $derived(
  values.map((v, i) => {
    const x = values.length > 1 ? (i / (values.length - 1)) * W : W;
    const y = height - 2 - (Math.max(0, v) / top) * (height - 4);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }),
);
</script>

<svg class="sparkline" viewBox="0 0 {W} {height}" preserveAspectRatio="none" role="img" aria-label={label} style="height:{height}px">
  {#if points.length > 1}
    <polygon points="0,{height} {points.join(' ')} {W},{height}" fill={color} fill-opacity="0.12" />
    <polyline points={points.join(" ")} fill="none" stroke={color} stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-linejoin="round" />
  {/if}
</svg>
