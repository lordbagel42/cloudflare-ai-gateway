// System metrics pushed by `gw agent` on each model host: CPU, memory, GPUs
// (utilization, VRAM, temperature, power), disk, network, and the processes
// using the most memory. Charted values are kept for 30 days; the full
// report only for each host's latest sample.

import { HttpError } from "./http";
import type { SqlExec } from "./pg";

export const HOST_RETENTION_MS = 30 * 86_400_000;
/** Samples closer together than this are dropped, to bound storage writes. */
export const MIN_SAMPLE_GAP_MS = 10_000;
/** A host is online while its last sample is this recent. */
const ONLINE_MS = 120_000;

export const HOST_NAME = /^[a-z0-9][a-z0-9_.-]{0,62}$/i;

export interface GpuSample {
  name: string;
  /** 0–1 */
  util: number | null;
  vramUsed: number | null;
  vramTotal: number | null;
  /** °C */
  temp: number | null;
  /** Watts */
  power: number | null;
  powerLimit: number | null;
  /** 0–1 */
  fan: number | null;
}

export interface HostSample {
  ts: number;
  host: string;
  /** 0–1 across all cores */
  cpu: number | null;
  load1: number | null;
  cores: number | null;
  /** Hottest CPU sensor, °C */
  cpuTemp: number | null;
  memUsed: number | null;
  memTotal: number | null;
  swapUsed: number | null;
  swapTotal: number | null;
  diskUsed: number | null;
  diskTotal: number | null;
  /** Bytes per second */
  netRx: number | null;
  netTx: number | null;
  uptime: number | null;
  os: string | null;
  agent: string | null;
  gpus: GpuSample[];
  procs: Array<{ name: string; rss: number; cpu: number | null }>;
}

export const HOSTS_SCHEMA = `CREATE TABLE IF NOT EXISTS host_samples (
  ts BIGINT NOT NULL,
  host TEXT NOT NULL,
  cpu DOUBLE PRECISION,
  load1 DOUBLE PRECISION,
  cpu_temp DOUBLE PRECISION,
  mem_used DOUBLE PRECISION,
  mem_total DOUBLE PRECISION,
  swap_used DOUBLE PRECISION,
  gpu_util DOUBLE PRECISION,
  vram_used DOUBLE PRECISION,
  vram_total DOUBLE PRECISION,
  gpu_temp DOUBLE PRECISION,
  gpu_power DOUBLE PRECISION,
  disk_used DOUBLE PRECISION,
  disk_total DOUBLE PRECISION,
  net_rx DOUBLE PRECISION,
  net_tx DOUBLE PRECISION
);
CREATE INDEX IF NOT EXISTS host_samples_host ON host_samples (host, ts);
CREATE TABLE IF NOT EXISTS hosts (
  host TEXT PRIMARY KEY,
  ts BIGINT NOT NULL,
  data TEXT NOT NULL
);`;

function bad(message: string): never {
  throw new HttpError(400, message, { code: "invalid_sample" });
}

/** A finite number within [min, max], or null. */
function n(value: unknown, max = 1e15, min = 0): number | null {
  if (value === null || value === undefined) return null;
  const v = Number(value);
  if (!Number.isFinite(v)) return null;
  return Math.min(Math.max(v, min), max);
}

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value ? value.slice(0, max) : null;
}

/** Validates an agent's report; the host name comes from the key, not the body. */
export function parseSample(host: string, body: unknown): HostSample {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    bad("Body must be a JSON object");
  }
  const raw = body as Record<string, unknown>;
  const gpus = Array.isArray(raw.gpus) ? raw.gpus.slice(0, 16) : [];
  const procs = Array.isArray(raw.procs) ? raw.procs.slice(0, 10) : [];
  return {
    ts: Date.now(),
    host,
    cpu: n(raw.cpu, 1),
    load1: n(raw.load1, 1e4),
    cores: n(raw.cores, 4096),
    cpuTemp: n(raw.cpuTemp, 200, -50),
    memUsed: n(raw.memUsed),
    memTotal: n(raw.memTotal),
    swapUsed: n(raw.swapUsed),
    swapTotal: n(raw.swapTotal),
    diskUsed: n(raw.diskUsed),
    diskTotal: n(raw.diskTotal),
    netRx: n(raw.netRx),
    netTx: n(raw.netTx),
    uptime: n(raw.uptime),
    os: text(raw.os, 120),
    agent: text(raw.agent, 40),
    gpus: gpus.map((item) => {
      const g = (item ?? {}) as Record<string, unknown>;
      return {
        name: text(g.name, 120) ?? "GPU",
        util: n(g.util, 1),
        vramUsed: n(g.vramUsed),
        vramTotal: n(g.vramTotal),
        temp: n(g.temp, 200, -50),
        power: n(g.power, 5000),
        powerLimit: n(g.powerLimit, 5000),
        fan: n(g.fan, 1),
      };
    }),
    procs: procs.map((item) => {
      const p = (item ?? {}) as Record<string, unknown>;
      return {
        name: text(p.name, 80) ?? "?",
        rss: n(p.rss) ?? 0,
        cpu: n(p.cpu, 1024),
      };
    }),
  };
}

const sum = (values: Array<number | null>) =>
  values.some((v) => v !== null)
    ? values.reduce<number>((total, v) => total + (v ?? 0), 0)
    : null;
const max = (values: Array<number | null>) => {
  const present = values.filter((v): v is number => v !== null);
  return present.length ? Math.max(...present) : null;
};

/**
 * Stores one `gw agent` report; false when it came within MIN_SAMPLE_GAP_MS
 * of the host's last one.
 */
export async function insertSample(
  exec: SqlExec,
  sample: HostSample,
): Promise<boolean> {
  const values = [
    sample.cpu,
    sample.load1,
    sample.cpuTemp,
    sample.memUsed,
    sample.memTotal,
    sample.swapUsed,
    max(sample.gpus.map((g) => g.util)),
    sum(sample.gpus.map((g) => g.vramUsed)),
    sum(sample.gpus.map((g) => g.vramTotal)),
    max(sample.gpus.map((g) => g.temp)),
    sum(sample.gpus.map((g) => g.power)),
    sample.diskUsed,
    sample.diskTotal,
    sample.netRx,
    sample.netTx,
  ];
  const stored = await exec(
    `WITH latest AS (
       INSERT INTO hosts (host, ts, data) VALUES (?, ?, ?)
       ON CONFLICT (host) DO UPDATE SET ts = excluded.ts, data = excluded.data
       WHERE hosts.ts <= excluded.ts - ${MIN_SAMPLE_GAP_MS}
       RETURNING host, ts
     )
     INSERT INTO host_samples (host, ts, cpu, load1, cpu_temp, mem_used, mem_total,
       swap_used, gpu_util, vram_used, vram_total, gpu_temp, gpu_power,
       disk_used, disk_total, net_rx, net_tx)
     SELECT host, ts, ${values.map(() => "?::float8").join(", ")} FROM latest
     RETURNING 1`,
    sample.host,
    sample.ts,
    JSON.stringify(sample),
    ...values,
  );
  return stored.length > 0;
}

/** Finer buckets than request analytics, since samples arrive every 30 s. */
const RANGES: Record<string, { windowMs: number; bucketMs: number }> = {
  "1h": { windowMs: 3_600_000, bucketMs: 60_000 },
  "24h": { windowMs: 86_400_000, bucketMs: 15 * 60_000 },
  "7d": { windowMs: 7 * 86_400_000, bucketMs: 2 * 3_600_000 },
  "30d": { windowMs: 30 * 86_400_000, bucketMs: 8 * 3_600_000 },
};

/** Charted columns: averaged per bucket, plus the peak where it matters. */
const SERIES = {
  cpu: "cpu",
  load1: "load1",
  cpuTemp: "cpu_temp",
  memUsed: "mem_used",
  memTotal: "mem_total",
  swapUsed: "swap_used",
  gpuUtil: "gpu_util",
  vramUsed: "vram_used",
  vramTotal: "vram_total",
  gpuTemp: "gpu_temp",
  gpuPower: "gpu_power",
  diskUsed: "disk_used",
  netRx: "net_rx",
  netTx: "net_tx",
} as const;
const PEAKS = ["cpu", "gpuUtil", "gpuTemp", "cpuTemp", "memUsed", "vramUsed"];

export type HostSeries = Record<
  keyof typeof SERIES | `${string}Max`,
  Array<number | null>
>;

export interface HostReport {
  host: string;
  online: boolean;
  latest: HostSample;
  samples: number;
  series: HostSeries;
}

export interface HostsResponse {
  range: string;
  since: number;
  until: number;
  bucketMs: number;
  times: number[];
  hosts: HostReport[];
}

export async function collectHosts(
  exec: SqlExec,
  options: { range?: string; host?: string } = {},
): Promise<HostsResponse> {
  const now = Date.now();
  const asked = options.range === "all" ? "30d" : options.range;
  const name = asked && Object.hasOwn(RANGES, asked) ? asked : "1h";
  const config = RANGES[name] ?? { windowMs: 3_600_000, bucketMs: 60_000 };
  const { bucketMs } = config;
  // Align buckets so the newest one ends now.
  const first = Math.floor((now - config.windowMs) / bucketMs) * bucketMs;
  const count = Math.floor((now - first) / bucketMs) + 1;
  const times = Array.from({ length: count }, (_, i) => first + i * bucketMs);

  const hostFilter = options.host ? "AND host = ?" : "";
  const hostParams = options.host ? [options.host] : [];
  const latestRows = await exec(
    `SELECT host, ts, data FROM hosts WHERE ts >= ? ${hostFilter} ORDER BY host`,
    now - HOST_RETENTION_MS,
    ...hostParams,
  );
  const columns = Object.entries(SERIES)
    .map(([key, column]) => `AVG(${column}) AS "${key}"`)
    .concat(
      PEAKS.map(
        (key) => `MAX(${SERIES[key as keyof typeof SERIES]}) AS "${key}Max"`,
      ),
    )
    .join(", ");
  const bucketRows = await exec(
    `SELECT host, (ts - ?) / ? AS bucket, COUNT(*) AS n, ${columns}
     FROM host_samples WHERE ts >= ? ${hostFilter} GROUP BY 1, 2`,
    first,
    bucketMs,
    first,
    ...hostParams,
  );

  const keys = [...Object.keys(SERIES), ...PEAKS.map((key) => `${key}Max`)];
  const hosts: HostReport[] = latestRows.map((row) => {
    const host = String(row.host);
    const series = {} as HostSeries;
    for (const key of keys) {
      series[key as keyof HostSeries] = new Array(count).fill(null);
    }
    let samples = 0;
    for (const bucket of bucketRows) {
      if (bucket.host !== host) continue;
      const index = Number(bucket.bucket);
      if (index < 0 || index >= count) continue;
      samples += Number(bucket.n);
      for (const key of keys) {
        const value = bucket[key];
        const values = series[key as keyof HostSeries];
        if (values) {
          values[index] =
            value === null || value === undefined ? null : Number(value);
        }
      }
    }
    const latest = JSON.parse(String(row.data)) as HostSample;
    return {
      host,
      online: now - Number(row.ts) < ONLINE_MS,
      latest,
      samples,
      series,
    };
  });
  return { range: name, since: first, until: now, bucketMs, times, hosts };
}
