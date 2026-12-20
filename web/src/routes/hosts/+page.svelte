<script lang="ts">
import { onDestroy, onMount } from "svelte";
import {
  ApiError,
  api,
  formatBytes,
  formatDate,
  formatRelative,
  type HostReport,
  type HostsResponse,
} from "#lib/api";
import { fmt, type Range } from "#lib/charts";
import Icon from "#lib/components/Icon.svelte";
import RangePicker from "#lib/components/RangePicker.svelte";
import TimeChart from "#lib/components/TimeChart.svelte";

let range = $state<Range>("1h");
let data = $state<HostsResponse | null>(null);
let loading = $state(true);
let error = $state("");
let timer: ReturnType<typeof setInterval> | undefined;

async function load() {
  try {
    data = await api<HostsResponse>(`/api/hosts?range=${range}`);
    error = "";
  } catch (err) {
    error = err instanceof ApiError ? err.message : "Could not load hosts.";
  } finally {
    loading = false;
  }
}

onMount(() => {
  void load();
  timer = setInterval(() => {
    if (!document.hidden) void load();
  }, 30_000);
});
onDestroy(() => clearInterval(timer));

const pct = (v: number | null | undefined) =>
  v == null ? "—" : `${Math.round(v * 100)}%`;
const share = (used: number | null | undefined, total: number | null | undefined) =>
  used != null && total ? Math.min(1, used / total) : null;
const deg = (v: number | null | undefined) => (v == null ? "—" : `${Math.round(v)}°`);
const level = (v: number | null, warn: number, err: number) =>
  v == null ? "" : v >= err ? "hot" : v >= warn ? "warm" : "";

function vram(host: HostReport) {
  const gpus = host.latest.gpus;
  const used = gpus.reduce((s, g) => s + (g.vramUsed ?? 0), 0);
  const total = gpus.reduce((s, g) => s + (g.vramTotal ?? 0), 0);
  return { used, total };
}
const hottestGpu = (host: HostReport) =>
  host.latest.gpus.reduce<number | null>(
    (m, g) => (g.temp != null && (m == null || g.temp > m) ? g.temp : m),
    null,
  );
const busiestGpu = (host: HostReport) =>
  host.latest.gpus.reduce<number | null>(
    (m, g) => (g.util != null && (m == null || g.util > m) ? g.util : m),
    null,
  );
const gpuPower = (host: HostReport) => {
  const draws = host.latest.gpus.filter((g) => g.power != null);
  return draws.length ? draws.reduce((s, g) => s + (g.power ?? 0), 0) : null;
};
const has = (host: HostReport, key: string) =>
  (host.series[key] ?? []).some((v) => v != null);
const s = (host: HostReport, key: string) => host.series[key] ?? [];
const views = $derived(
  (data?.hosts ?? []).map((host) => ({
    host,
    now: host.latest,
    v: vram(host),
    gpuTemp: hottestGpu(host),
  })),
);
</script>

<svelte:head>
  <title>Hosts · AI Gateway</title>
</svelte:head>

<div class="page">
  <div class="page-header">
    <div>
      <h1 class="page-title">Hosts</h1>
      <p class="page-subtitle">
        CPU, memory, GPU, VRAM, temperatures, and power from <span class="mono">gw agent</span> on each model machine, sampled every 30 seconds and kept 30 days.
      </p>
    </div>
    <div class="header-actions">
      <RangePicker value={range} onchange={(r) => { range = r; void load(); }} />
    </div>
  </div>

  {#if error}
    <div class="notice notice-err" role="alert"><Icon name="alert" size={15} /><span>{error}</span></div>
  {/if}

  {#if loading}
    <div class="card"><div class="empty">Loading hosts…</div></div>
  {:else if !data?.hosts.length}
    <div class="card">
      <div class="empty">
        <strong>No host has reported yet</strong>
        Create a token with "Reports metrics as host" set, then on the machine run
        <span class="mono">echo &lt;key&gt; | gw agent login</span> and keep <span class="mono">gw agent</span> running.
      </div>
    </div>
  {:else}
    {#each views as { host, now, v, gpuTemp } (host.host)}
      <section class="host">
        <div class="host-head">
          <div>
            <h2 class="host-name">
              <span class={["dot", { muted: !host.online }]}></span>{host.host}
              <span class={["badge", host.online ? "badge-ok" : "badge-err"]}>{host.online ? "online" : "offline"}</span>
            </h2>
            <div class="faint host-meta">
              {now.os ?? "unknown OS"} · up {fmt.seconds(now.uptime ?? 0)} · {now.cores ?? "?"} cores ·
              <span title={formatDate(now.ts)}>last report {formatRelative(now.ts)}</span>
            </div>
          </div>
        </div>

        <div class="stat-grid host-stats">
          <div class="stat-card">
            <div class="stat-top"><span>CPU</span><span class={["temp", level(now.cpuTemp, 80, 90)]}>{deg(now.cpuTemp)}</span></div>
            <div class="stat-value">{pct(now.cpu)}</div>
            <div class="bar-track"><div class="bar-fill" style="width:{(now.cpu ?? 0) * 100}%"></div></div>
            <div class="stat-foot">load {now.load1?.toFixed(2) ?? "—"}</div>
          </div>
          <div class="stat-card">
            <div class="stat-top"><span>Memory</span></div>
            <div class="stat-value">{formatBytes(now.memUsed ?? 0)}<small>of {formatBytes(now.memTotal ?? 0)}</small></div>
            <div class="bar-track"><div class="bar-fill" style="width:{(share(now.memUsed, now.memTotal) ?? 0) * 100}%"></div></div>
            <div class="stat-foot">swap {formatBytes(now.swapUsed ?? 0)}{now.swapTotal ? ` of ${formatBytes(now.swapTotal)}` : ""}</div>
          </div>
          {#if now.gpus.length}
            <div class="stat-card">
              <div class="stat-top"><span>GPU</span><span class={["temp", level(gpuTemp, 80, 90)]}>{deg(gpuTemp)}</span></div>
              <div class="stat-value">{pct(busiestGpu(host))}</div>
              <div class="bar-track"><div class="bar-fill" style="width:{(busiestGpu(host) ?? 0) * 100}%"></div></div>
              <div class="stat-foot">{gpuPower(host) != null ? `${Math.round(gpuPower(host) ?? 0)} W` : "power —"}</div>
            </div>
            <div class="stat-card">
              <div class="stat-top"><span>VRAM</span></div>
              <div class="stat-value">{formatBytes(v.used)}<small>of {formatBytes(v.total)}</small></div>
              <div class="bar-track"><div class="bar-fill" style="width:{(share(v.used, v.total) ?? 0) * 100}%"></div></div>
              <div class="stat-foot">{now.gpus.map((g) => g.name).join(", ")}</div>
            </div>
          {:else}
            <div class="stat-card">
              <div class="stat-top"><span>Disk</span></div>
              <div class="stat-value">{formatBytes(now.diskUsed ?? 0)}<small>of {formatBytes(now.diskTotal ?? 0)}</small></div>
              <div class="bar-track"><div class="bar-fill" style="width:{(share(now.diskUsed, now.diskTotal) ?? 0) * 100}%"></div></div>
              <div class="stat-foot">no GPU reported</div>
            </div>
            <div class="stat-card">
              <div class="stat-top"><span>Network</span></div>
              <div class="stat-value">{fmt.rate(now.netRx ?? 0)}</div>
              <div class="stat-foot">↓ in · ↑ {fmt.rate(now.netTx ?? 0)} out</div>
            </div>
          {/if}
        </div>

        <div class="grid-2 host-charts">
          <div class="card chart-card">
            <div class="card-header"><div><div class="card-title">Utilization</div><div class="card-subtitle">Average per interval; dashed is the peak</div></div></div>
            <TimeChart label="Utilization" mode="line" times={data.times} bucketMs={data.bucketMs} format={fmt.percent} series={[
              { label: "CPU", color: "#0a72ef", values: s(host, "cpu") },
              { label: "CPU peak", color: "#0a72ef", values: s(host, "cpuMax"), dashed: true },
              ...(has(host, "gpuUtil") ? [
                { label: "GPU", color: "#45d483", values: s(host, "gpuUtil") },
                { label: "GPU peak", color: "#45d483", values: s(host, "gpuUtilMax"), dashed: true },
              ] : []),
            ]} />
          </div>
          <div class="card chart-card">
            <div class="card-header"><div><div class="card-title">Memory</div><div class="card-subtitle">RAM and VRAM in use</div></div></div>
            <TimeChart label="Memory" mode="line" times={data.times} bucketMs={data.bucketMs} format={fmt.bytes} series={[
              { label: "RAM", color: "#0a72ef", values: s(host, "memUsed") },
              { label: "RAM total", color: "#4d4d4d", values: s(host, "memTotal"), dashed: true },
              ...(has(host, "vramUsed") ? [
                { label: "VRAM", color: "#a855f7", values: s(host, "vramUsed") },
                { label: "VRAM total", color: "#6b3fa0", values: s(host, "vramTotal"), dashed: true },
              ] : []),
              ...(has(host, "swapUsed") && s(host, "swapUsed").some((x) => (x ?? 0) > 0) ? [
                { label: "Swap", color: "#f5a524", values: s(host, "swapUsed") },
              ] : []),
            ]} />
          </div>
          {#if has(host, "cpuTemp") || has(host, "gpuTemp")}
            <div class="card chart-card">
              <div class="card-header"><div><div class="card-title">Temperatures</div><div class="card-subtitle">Hottest sensor; dashed is the peak</div></div></div>
              <TimeChart label="Temperatures" mode="line" times={data.times} bucketMs={data.bucketMs} format={fmt.celsius} series={[
                ...(has(host, "cpuTemp") ? [
                  { label: "CPU", color: "#0a72ef", values: s(host, "cpuTemp") },
                  { label: "CPU peak", color: "#0a72ef", values: s(host, "cpuTempMax"), dashed: true },
                ] : []),
                ...(has(host, "gpuTemp") ? [
                  { label: "GPU", color: "#ff6166", values: s(host, "gpuTemp") },
                  { label: "GPU peak", color: "#ff6166", values: s(host, "gpuTempMax"), dashed: true },
                ] : []),
              ]} />
            </div>
          {/if}
          {#if has(host, "gpuPower")}
            <div class="card chart-card">
              <div class="card-header"><div><div class="card-title">GPU power</div><div class="card-subtitle">Board power draw</div></div></div>
              <TimeChart label="GPU power" mode="line" times={data.times} bucketMs={data.bucketMs} format={fmt.watts} series={[
                { label: "Power", color: "#f5a524", values: s(host, "gpuPower") },
              ]} />
            </div>
          {/if}
          <div class="card chart-card">
            <div class="card-header"><div><div class="card-title">Network</div><div class="card-subtitle">Physical interfaces</div></div></div>
            <TimeChart label="Network" mode="line" times={data.times} bucketMs={data.bucketMs} format={fmt.rate} series={[
              { label: "In", color: "#0a72ef", values: s(host, "netRx") },
              { label: "Out", color: "#45d483", values: s(host, "netTx") },
            ]} />
          </div>
          <div class="card">
            <div class="card-header"><div><div class="card-title">Now</div><div class="card-subtitle">Each GPU, the disk, and the biggest processes</div></div></div>
            <dl class="now-list">
              {#each now.gpus as gpu}
                <dt>{gpu.name}</dt>
                <dd>{pct(gpu.util)} · {formatBytes(gpu.vramUsed ?? 0)} / {formatBytes(gpu.vramTotal ?? 0)} · {deg(gpu.temp)}{gpu.power != null ? ` · ${Math.round(gpu.power)}${gpu.powerLimit ? `/${Math.round(gpu.powerLimit)}` : ""} W` : ""}{gpu.fan != null ? ` · fan ${pct(gpu.fan)}` : ""}</dd>
              {/each}
              <dt>Disk /</dt>
              <dd>{formatBytes(now.diskUsed ?? 0)} / {formatBytes(now.diskTotal ?? 0)}</dd>
              {#each now.procs as proc}
                <dt class="mono">{proc.name}</dt>
                <dd>{formatBytes(proc.rss)}</dd>
              {/each}
            </dl>
          </div>
        </div>
      </section>
    {/each}
  {/if}
</div>

<style>
  .host { display: grid; gap: 16px; margin-bottom: 40px; }
  .host-name { display: flex; align-items: center; gap: 10px; font-size: 18px; font-weight: 600; margin: 0; }
  .host-meta { font-size: 12.5px; margin-top: 4px; }
  .host-stats .bar-track { margin-top: 10px; }
  .temp { font-variant-numeric: tabular-nums; }
  .temp.warm { color: #f5a524; }
  .temp.hot { color: #ff6166; }
  .now-list { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px 16px; margin: 0; font-size: 12.5px; }
  .now-list dt { color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .now-list dd { margin: 0; text-align: right; font-variant-numeric: tabular-nums; }
  @media (max-width: 900px) { .host-charts { grid-template-columns: 1fr; } }
</style>
