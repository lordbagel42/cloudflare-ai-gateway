import { RANGES, type Range } from "#lib/charts";

const KEY = "gateway.range";

function initial(): Range {
  if (typeof localStorage === "undefined") return "24h";
  const saved = localStorage.getItem(KEY);
  return RANGES.some((r) => r.value === saved) ? (saved as Range) : "24h";
}

/** Time range shared by Overview, Analytics, and Logs, kept across visits. */
export const timeRange = $state({ value: initial() });

export function setRange(value: Range) {
  timeRange.value = value;
  try {
    localStorage.setItem(KEY, value);
  } catch {
    // Private mode: keep the range for this session only.
  }
}
