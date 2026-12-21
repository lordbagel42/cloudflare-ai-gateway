import { describe, expect, it } from "vitest";
import type { RequestRecord } from "../src/analytics";
import { defaultUpstream, findUpstream, parseUpstreams } from "../src/env";
import { gatewayHeaders, responseHeaders } from "../src/proxy";
import {
  collectLogs,
  collectStats,
  insertRecord,
  rangeConfig,
  round,
} from "../src/stats";
import { modelMatches } from "../src/upstreams";
import { memoryDb } from "./pg";

describe("upstream config", () => {
  it("parses upstreams, defaults the first, and validates names", () => {
    const upstreams = parseUpstreams({
      HYPERDRIVE: {} as never,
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
        HYPERDRIVE: {} as never,
        UPSTREAMS: "[]",
      }),
    ).toThrow(/no valid upstreams/);
    expect(() =>
      parseUpstreams({
        HYPERDRIVE: {} as never,
        UPSTREAMS: JSON.stringify([{ name: "x", url: "ftp://host" }]),
      }),
    ).toThrow(/Unsupported upstream protocol/);
    expect(() =>
      parseUpstreams({
        HYPERDRIVE: {} as never,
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

  it("rounds", () => {
    expect(round(1.2345, 2)).toBe(1.23);
  });

  it("aggregates requests in SQL: concurrency, busy time, cost, errors, tools", async () => {
    const exec = await memoryDb();
    await exec(
      "INSERT INTO prices (model, input, cached, output) VALUES ('m1', 1, 0.1, 2)",
    );
    const now = 1_800_000_000_000;
    const start = now - 3_600_000;
    const base: RequestRecord = {
      requestId: "",
      ts: 0,
      keyId: "tok_1",
      keyName: "agent",
      userId: "usr_1",
      upstream: "laptop",
      method: "POST",
      path: "/v1/chat/completions",
      endpointKind: "chat",
      model: null,
      client: null,
      stream: false,
      status: 200,
      errorType: null,
      stopReason: null,
      ms: 10_000,
      ttftMs: null,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cachedTokens: 0,
      tokensPerSec: null,
      requestBytes: 0,
      responseBytes: 0,
      audioSeconds: null,
      authKind: "api_key",
      parentKeyId: null,
      effort: null,
      thinking: null,
      messages: null,
      toolCalls: 0,
      toolNames: null,
      reasoningTokens: null,
    };
    // Requests occupy [ts - ms, ts]: A, B, and C overlap two at a time, and D
    // runs alone across buckets 0 to 4 with no events in buckets 1 to 3.
    const rows: Array<Partial<RequestRecord>> = [
      {
        requestId: "req_a",
        ts: start + 10_000,
        model: "m1",
        inputTokens: 1000,
        cachedTokens: 400,
        outputTokens: 500,
        totalTokens: 1500,
        tokensPerSec: 50,
        toolCalls: 4,
        toolNames: "bash:3,read:1",
      },
      {
        requestId: "req_b",
        ts: start + 15_000,
        model: "m1",
        status: 500,
        tokensPerSec: 0,
      },
      {
        requestId: "req_c",
        ts: start + 20_000,
        status: 0,
        toolCalls: 2,
        toolNames: "bash:2",
      },
      {
        requestId: "req_d",
        ts: start + 250_000,
        ms: 200_000,
        status: 429,
        errorType: "rate_limited",
        toolCalls: 1,
        toolNames: "mcp:fs:x",
      },
    ];
    for (const row of rows) await insertRecord(exec, { ...base, ...row });

    const stats = await collectStats(exec, { range: "1h", tzOffset: 420 }, now);
    expect(stats.series).toHaveLength(61);
    expect(stats.series.slice(0, 6).map((p) => p.peakConcurrency)).toEqual([
      2, 1, 1, 1, 1, 0,
    ]);
    expect(stats.series.slice(0, 6).map((p) => p.busyMs)).toEqual([
      40_000, 60_000, 60_000, 60_000, 10_000, 0,
    ]);
    expect(stats.summary).toMatchObject({
      requests: 4,
      errors: 3,
      successRate: 0.25,
      avgMs: 57_500,
      p50Ms: 10_000,
      p95Ms: 200_000,
      avgTokensPerSec: 50,
      costUsd: 0.00164,
      peakConcurrency: 2,
      uniqueModels: 1,
      toolCalls: 7,
      toolRequests: 3,
    });
    expect(stats.series[0]).toMatchObject({ s2xx: 1, s4xx: 0, s5xx: 2 });
    expect(stats.errorTypes.map((g) => g.key).sort()).toEqual([
      "http_500",
      "network",
      "rate_limited",
    ]);
    expect(stats.models.map((g) => [g.key, g.requests])).toEqual([["m1", 2]]);
    expect(stats.tools).toEqual([
      { name: "bash", calls: 5, requests: 2 },
      { name: "mcp:fs", calls: 1, requests: 1 },
      { name: "read", calls: 1, requests: 1 },
    ]);
    // Lower edges are inclusive: 10 000 ms lands in [10 000, 30 000).
    const latency = stats.histograms.latency;
    expect(latency.find((bin) => bin.lo === 10_000)?.count).toBe(3);
    expect(latency.at(-1)).toEqual({ lo: 60_000, hi: null, count: 1 });
    expect(stats.stacks.model.keys).toEqual(["(none)", "m1"]);
    expect(stats.stacks.model.requests[1]?.[0]).toBe(2);
    expect(stats.stacks.model.busyMs[0]?.slice(0, 5)).toEqual([
      20_000, 60_000, 60_000, 60_000, 10_000,
    ]);
    expect(stats.recent.map((r) => r.requestId)).toEqual([
      "req_d",
      "req_c",
      "req_b",
      "req_a",
    ]);
    expect(stats.recent[3]?.costUsd).toBeCloseTo(0.00164, 10);
    const local = new Date(start + 10_000 - 420 * 60_000);
    expect(stats.heatmap[local.getUTCDay()]?.[local.getUTCHours()]).toBe(4);

    const logs = await collectLogs(exec, { range: "1h", q: "RATE" }, now);
    expect(logs.total).toBe(1);
    expect(logs.rows.map((r) => r.requestId)).toEqual(["req_d"]);
    expect(logs.facets.models).toEqual(["m1"]);
  });
});

describe("proxy headers", () => {
  it("forwards X-Conversation-Id and session headers, and keeps credentials private", () => {
    const request = new Request("https://ai.raygen.dev/v1/chat/completions", {
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
        "x-conversation-id":
          "glimmer-persistent-0123456789abcdef0123456789abcdef",
        "x-session-id": "fx-1",
      },
    });
    const sent = gatewayHeaders(
      request,
      { name: "legion", url: "http://legion:8001" },
      "req_1",
    );
    expect(sent.get("x-conversation-id")).toBe(
      "glimmer-persistent-0123456789abcdef0123456789abcdef",
    );
    expect(sent.get("authorization")).toBeNull();
    expect(sent.get("x-session-id")).toBe("fx-1");

    const upstream = new Headers({
      "x-conversation-id": "glimmer-persistent-ffff",
      "set-cookie": "a=b",
    });
    const returned = responseHeaders(upstream, "req_1", "legion");
    expect(returned.get("x-conversation-id")).toBe("glimmer-persistent-ffff");
    expect(returned.get("access-control-expose-headers")).toContain(
      "x-conversation-id",
    );
    expect(returned.get("set-cookie")).toBeNull();
  });
});
