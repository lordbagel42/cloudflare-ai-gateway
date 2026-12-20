<script lang="ts">
import { onDestroy, onMount } from "svelte";
import { api, formatTokens, type LiveResponse, type LiveTarget } from "#lib/api";
import { fmt } from "#lib/charts";
import Sparkline from "#lib/components/Sparkline.svelte";

let { compact = false }: { compact?: boolean } = $props();

const POLL_MS = 3_000;
const KEEP = 60;

interface Sample {
  at: number;
  busy: number;
  decodeTps: number;
  promptTps: number;
  queued: number;
}

interface Row {
  key: string;
  target: LiveTarget;
  samples: Sample[];
}

let rows = $state<Row[]>([]);
let error = $state("");
let loaded = $state(false);
let timer: ReturnType<typeof setInterval> | undefined;
const previous = new Map<string, { at: number; target: LiveTarget }>();
const history = new Map<string, Sample[]>();

const m = (t: LiveTarget | undefined, name: string) => t?.metrics?.[name] ?? 0;

function sample(key: string, target: LiveTarget, at: number): Sample {
  const prev = previous.get(key);
  const slots = target.slots ?? [];
  const dt = prev ? (at - prev.at) / 1000 : 0;
  let decoded = 0;
  if (prev && dt > 0) {
    // Generated tokens since the last poll, from each slot's live counter;
    // the /metrics totals only move when a request finishes.
    for (const slot of slots) {
      if (!slot.processing) continue;
      const before = prev.target.slots?.find((s) => s.id === slot.id);
      const base = before?.processing && before.decoded <= slot.decoded ? before.decoded : 0;
      decoded += slot.decoded - base;
    }
  }
  const promptDelta = prev ? m(target, "prompt_tokens_total") - m(prev.target, "prompt_tokens_total") : 0;
  return {
    at,
    busy: slots.filter((s) => s.processing).length,
    decodeTps: dt > 0 ? decoded / dt : 0,
    promptTps: dt > 0 ? Math.max(0, promptDelta) / dt : 0,
    queued: m(target, "requests_deferred"),
  };
}

async function poll() {
  if (document.hidden) return;
  try {
    const live = await api<LiveResponse>("/api/live");
    const next: Row[] = [];
    for (const target of live.targets) {
      const key = `${target.upstream}/${target.model ?? ""}`;
      const prev = previous.get(key);
      if (prev && prev.at === live.at) continue;
      const list = history.get(key) ?? [];
      if (target.metrics) {
        list.push(sample(key, target, live.at));
        if (list.length > KEEP) list.shift();
        previous.set(key, { at: live.at, target });
      }
      history.set(key, list);
      next.push({ key, target, samples: [...list] });
    }
    if (next.length > 0) rows = next;
    error = "";
  } catch (err) {
    error = err instanceof Error ? err.message : "Could not load live metrics.";
  } finally {
    loaded = true;
  }
}

onMount(() => {
  void poll();
  timer = setInterval(poll, POLL_MS);
});
onDestroy(() => timer && clearInterval(timer));

const last = (row: Row) => row.samples.at(-1);
const acceptance = (t: LiveTarget) => {
  const drafted = m(t, "spec_decode_num_draft_tokens_total");
  return drafted > 0 ? m(t, "spec_decode_num_accepted_tokens_total") / drafted : null;
};
const cacheShare = (t: LiveTarget) => {
  const fresh = m(t, "prompt_tokens_total");
  const cached = m(t, "prompt_tokens_cached_total");
  return fresh + cached > 0 ? cached / (fresh + cached) : null;
};
const tps = (v: number | undefined) => (v && v > 0 ? v.toFixed(v < 10 ? 1 : 0) : "0");
</script>

{#if error && rows.length === 0}
  <div class="chart-empty static">{error}</div>
{:else if !loaded}
  <div class="chart-empty static"><div class="spinner"></div></div>
{:else}
  <div class={["live-grid", { compact }]}>
    {#each rows as row (row.key)}
      {const t = $derived(row.target)}
      {const now = $derived(last(row))}
      {const slots = $derived(t.slots ?? [])}
      <div class="card live-card">
        <div class="live-head">
          <div style="min-width:0">
            <div class="live-model mono" title={t.model ?? t.upstream}>{t.model ?? t.upstream}</div>
            <div class="live-sub">{t.model ? `on ${t.upstream}` : t.metrics ? "single-model server" : t.ok ? "not a llama.cpp server" : t.error}</div>
          </div>
          {#if !t.ok}
            <span class="badge badge-err" title={t.error}>unreachable</span>
          {:else if !t.metrics}
            <span class="badge">{t.state ?? "idle"}</span>
          {:else if (now?.busy ?? 0) > 0}
            <span class="badge badge-ok"><span class="dot"></span>{now?.busy}/{slots.length} busy</span>
          {:else}
            <span class="badge">idle · {slots.length} {slots.length === 1 ? "slot" : "slots"}</span>
          {/if}
        </div>

        {#if t.metrics}
          <div class="live-stats">
            <div>
              <div class="meta-label">Generating</div>
              <div class="live-value">{tps(now?.decodeTps)}<small>tok/s</small></div>
              <Sparkline label="Generation tokens per second" values={row.samples.map((s) => s.decodeTps)} color="#45d483" />
            </div>
            <div>
              <div class="meta-label">Prefill</div>
              <div class="live-value">{tps(now?.promptTps)}<small>tok/s</small></div>
              <Sparkline label="Prompt tokens per second" values={row.samples.map((s) => s.promptTps)} color="#bf7af0" />
            </div>
            <div>
              <div class="meta-label">Slots busy</div>
              <div class="live-value">{now?.busy ?? 0}<small>/ {slots.length}{#if (now?.queued ?? 0) > 0} · {now?.queued} queued{/if}</small></div>
              <Sparkline label="Busy slots" values={row.samples.map((s) => s.busy)} max={Math.max(1, slots.length)} color="#f5a524" />
            </div>
          </div>

          {#if !compact && slots.length > 0}
            <div>
              <div class="meta-label" style="margin-bottom:6px">Context held per slot</div>
              <div class="slot-list">
                {#each slots as slot (slot.id)}
                  {const fill = $derived(slot.nCtx > 0 ? slot.contextTokens / slot.nCtx : 0)}
                  <div class="slot-row" title="{slot.promptTokens} prompt ({slot.cachedTokens} from cache) + {slot.decoded} generated">
                    <span class="slot-id">#{slot.id}</span>
                    <div class="slot-bar"><div class={["slot-fill", { active: slot.processing }]} style="width:{Math.max(slot.contextTokens > 0 ? 0.8 : 0, fill * 100)}%"></div></div>
                    <span class="slot-num">{formatTokens(slot.contextTokens)} / {formatTokens(slot.nCtx)}</span>
                  </div>
                {/each}
              </div>
            </div>

            <dl class="live-totals">
              <dt>Prompt processed</dt><dd>{formatTokens(m(t, "prompt_tokens_total"))}</dd>
              <dt>Prompt cache reuse</dt><dd>{cacheShare(t) === null ? "—" : fmt.percent(cacheShare(t) ?? 0)}</dd>
              <dt>Generated</dt><dd>{formatTokens(m(t, "tokens_predicted_total"))}</dd>
              <dt>Avg prefill / decode</dt><dd>{tps(m(t, "prompt_tokens_seconds"))} / {tps(m(t, "predicted_tokens_seconds"))} tok/s</dd>
              <dt>Largest context</dt><dd>{formatTokens(m(t, "n_tokens_max"))}</dd>
              <dt>Busy slots per decode</dt><dd>{m(t, "n_busy_slots_per_decode").toFixed(2)}</dd>
              {#if acceptance(t) !== null}
                <dt>Draft acceptance</dt><dd>{fmt.percent(acceptance(t) ?? 0)} of {formatTokens(m(t, "spec_decode_num_draft_tokens_total"))}</dd>
              {/if}
              <dt>KV preemptions</dt><dd>{m(t, "kv_preemptions_total")}</dd>
            </dl>
          {/if}
        {/if}
      </div>
    {/each}
  </div>
{/if}
