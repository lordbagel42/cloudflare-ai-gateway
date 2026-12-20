import {
  formatBytes,
  formatMs,
  formatNumber,
  formatTokens,
  formatUsd,
} from "#lib/api";

/** Category colors, in Geist order; the last one is reserved for "other". */
export const PALETTE = [
  "#0070f3",
  "#45d483",
  "#f5a524",
  "#bf7af0",
  "#ff6166",
  "#50e3c2",
  "#f97ac2",
];
export const OTHER_COLOR = "#4d4d4d";

export function colorFor(key: string, index: number): string {
  if (key === "other") return OTHER_COLOR;
  return PALETTE[index % PALETTE.length] ?? OTHER_COLOR;
}

/** Rounds a maximum up to a readable axis ceiling. */
export function niceMax(max: number): number {
  if (!Number.isFinite(max) || max <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(max));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (step * magnitude >= max) return step * magnitude;
  }
  return 10 * magnitude;
}

export type Formatter = (value: number) => string;

export const fmt = {
  count: (value: number) => formatNumber(value),
  tokens: (value: number) => formatTokens(value),
  ms: (value: number) => (value > 0 ? formatMs(value) : "0"),
  bytes: (value: number) => formatBytes(value),
  usd: (value: number) => formatUsd(value),
  percent: (value: number) => `${(value * 100).toFixed(value < 0.1 ? 1 : 0)}%`,
  celsius: (value: number) => `${Math.round(value)}°C`,
  watts: (value: number) => `${Math.round(value)} W`,
  rate: (value: number) => `${formatBytes(value)}/s`,
  tps: (value: number) => `${value.toFixed(value < 10 ? 1 : 0)}`,
  seconds: (value: number) =>
    value >= 3600
      ? `${(value / 3600).toFixed(1)}h`
      : value >= 60
        ? `${(value / 60).toFixed(1)}m`
        : `${value.toFixed(value < 10 ? 1 : 0)}s`,
  duration: (value: number) => {
    if (value <= 0) return "0";
    if (value >= 3_600_000) return `${(value / 3_600_000).toFixed(1)}h`;
    if (value >= 60_000) return `${(value / 60_000).toFixed(1)}m`;
    if (value >= 1_000)
      return `${(value / 1_000).toFixed(value < 10_000 ? 1 : 0)}s`;
    return `${Math.round(value)}ms`;
  },
} satisfies Record<string, Formatter>;

/** "100–250ms"-style label for a histogram bin. */
export function binLabel(lo: number, hi: number | null, format: Formatter) {
  return hi === null ? `${format(lo)}+` : `${format(lo)}–${format(hi)}`;
}

export type Range = "1h" | "24h" | "7d" | "30d" | "all";

export const RANGES: Array<{ value: Range; label: string }> = [
  { value: "1h", label: "1h" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "all", label: "All" },
];

/** Turns one dimension's per-bucket stack into chart series. */
export function stackSeries(
  stack: {
    keys: string[];
    requests: number[][];
    tokens: number[][];
    busyMs: number[][];
    cost: number[][];
  },
  metric: "requests" | "tokens" | "busyMs" | "cost",
) {
  return stack.keys.map((key, index) => ({
    label: key,
    color: colorFor(key, index),
    values: stack[metric][index] ?? [],
  }));
}

export interface BarItem {
  label: string;
  value: number;
  detail?: string;
  color?: string;
}

export interface TimeSeries {
  label: string;
  color: string;
  values: Array<number | null>;
  dashed?: boolean;
}

export interface ScatterDatum {
  x: number;
  y: number;
  color: string;
  title: string;
}
