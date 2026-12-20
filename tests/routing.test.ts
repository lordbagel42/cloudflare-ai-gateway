import { describe, expect, it } from "vitest";
import { defaultUpstream, findUpstream, parseUpstreams } from "../src/env";
import {
  histogram,
  peakConcurrency,
  percentile,
  rangeConfig,
  round,
} from "../src/stats";
import { modelMatches } from "../src/upstreams";

describe("upstream config", () => {
  it("parses upstreams, defaults the first, and validates names", () => {
    const upstreams = parseUpstreams({
      AUTH: {} as never,
      STATS: {} as never,
      UPSTREAMS: JSON.stringify([
        { name: "laptop", url: "http://127.0.0.1:8080/", binding: "LLAMA_VPC" },
        {
          name: "rx550",
          url: "http://127.0.0.1:8081",
          models: ["decision-*", "whisper-1"],
          audio: true,
        },
      ]),
    });
    expect(upstreams).toHaveLength(2);
    expect(upstreams[0]?.url).toBe("http://127.0.0.1:8080");
    expect(upstreams[0]?.default).toBe(true);
    expect(defaultUpstream(upstreams).name).toBe("laptop");
    expect(findUpstream(upstreams, "RX550")?.name).toBe("rx550");
    expect(upstreams[1]?.audio).toBe(true);
  });

  it("rejects invalid configurations", () => {
    expect(() =>
      parseUpstreams({
        AUTH: {} as never,
        STATS: {} as never,
        UPSTREAMS: "[]",
      }),
    ).toThrow(/no valid upstreams/);
    expect(() =>
      parseUpstreams({
        AUTH: {} as never,
        STATS: {} as never,
        UPSTREAMS: JSON.stringify([{ name: "x", url: "ftp://host" }]),
      }),
    ).toThrow(/Unsupported upstream protocol/);
    expect(() =>
      parseUpstreams({
        AUTH: {} as never,
        STATS: {} as never,
        UPSTREAMS: JSON.stringify([
          { name: "x", url: "http://a" },
          { name: "x", url: "http://b" },
        ]),
      }),
    ).toThrow(/Duplicate upstream name/);
  });
});

describe("model routing patterns", () => {
  it("matches exact IDs and wildcard prefixes", () => {
    expect(modelMatches("decision-1.5b", "decision-1.5b")).toBe(true);
    expect(modelMatches("decision-*", "decision-1.5b")).toBe(true);
    expect(modelMatches("whisper-*", "whisper-large-v3-turbo")).toBe(true);
    expect(modelMatches("whisper-*", "kokoro-82m")).toBe(false);
    expect(modelMatches("kokoro-*", "kokoro-82m")).toBe(true);
    expect(modelMatches("*", "anything")).toBe(true);
  });
});

describe("stats helpers", () => {
  it("selects ranges and buckets", () => {
    const now = 10_000_000_000;
    expect(rangeConfig("24h", now).bucketMs).toBe(3_600_000);
    expect(rangeConfig("7d", now).since).toBe(now - 7 * 86_400_000);
    expect(rangeConfig("30d", now).bucketMs).toBe(86_400_000);
    expect(rangeConfig("bogus", now).range).toBe("24h");
  });

  it("computes percentiles and rounding", () => {
    expect(percentile([], 50)).toBe(0);
    expect(percentile([1, 2, 3, 4, 5], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5], 95)).toBe(5);
    expect(round(1.2345, 2)).toBe(1.23);
  });

  it("counts concurrency from finish times and bins edge values upward", () => {
    // Requests occupy [ts - ms, ts]: back-to-back requests do not overlap, and
    // a request spanning a bucket with no events still counts in it.
    const rows = [
      { ts: 10, ms: 10 },
      { ts: 15, ms: 10 },
      { ts: 20, ms: 10 },
      { ts: 250, ms: 200 },
    ];
    expect(peakConcurrency(rows, 0, 100, 3)).toEqual([2, 1, 1]);
    const bins = histogram([0, 99, 100, 5_000], [0, 100, 1_000]);
    expect(bins.map((bin) => bin.count)).toEqual([2, 1, 1]);
    expect(bins.at(-1)?.hi).toBeNull();
  });
});
