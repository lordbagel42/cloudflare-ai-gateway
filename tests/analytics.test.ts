import { describe, expect, it } from "vitest";
import {
  buildRecord,
  emptyUsage,
  extractResponseJson,
  StreamMeter,
} from "../src/analytics";

const encoder = new TextEncoder();

describe("usage extraction", () => {
  it("reads OpenAI usage and llama.cpp timings from JSON", () => {
    const result = extractResponseJson(
      {
        model: "qwen3-4b",
        choices: [{ finish_reason: "stop" }],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 5,
          total_tokens: 17,
          prompt_tokens_details: { cached_tokens: 4 },
        },
        timings: { predicted_per_second: 42.5 },
      },
      1000,
    );
    expect(result.usage.inputTokens).toBe(12);
    expect(result.usage.outputTokens).toBe(5);
    expect(result.usage.totalTokens).toBe(17);
    expect(result.usage.cachedTokens).toBe(4);
    expect(result.usage.tokensPerSec).toBe(42.5);
    expect(result.stopReason).toBe("stop");
    expect(result.model).toBe("qwen3-4b");
  });

  it("reads input/output usage from llama.cpp router responses", () => {
    // Shape returned by qwen3-asr on the llama.cpp router (/v1/audio/transcriptions).
    const result = extractResponseJson(
      {
        type: "transcript.text.done",
        text: "hello",
        usage: {
          type: "tokens",
          input_tokens: 58,
          output_tokens: 14,
          total_tokens: 72,
          input_tokens_details: { cached_tokens: 3 },
        },
      },
      100,
    );
    expect(result.usage.inputTokens).toBe(58);
    expect(result.usage.outputTokens).toBe(14);
    expect(result.usage.cachedTokens).toBe(3);
  });

  it("extracts audio duration from whisper-style responses", () => {
    const result = extractResponseJson(
      { text: "hello", segments: [{ start: 0, end: 2.5 }] },
      100,
    );
    expect(result.audioSeconds).toBe(2.5);
  });
});

describe("stream meter", () => {
  it("tracks TTFT, usage, stop reason, and split chunks", () => {
    const meter = new StreamMeter();
    const first = `data: ${JSON.stringify({
      model: "qwen3-4b",
      choices: [{ delta: { role: "assistant" }, finish_reason: null }],
    })}\n\n`;
    const second = `data: ${JSON.stringify({
      choices: [{ delta: { content: "Hi" }, finish_reason: null }],
    })}\n\n`;
    const third = `data: ${JSON.stringify({
      choices: [{ delta: { content: " there" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
    })}\n\ndata: [DONE]\n\n`;

    meter.push(encoder.encode(first), 20);
    expect(meter.ttftMs).toBeUndefined();
    // Split the second event across two network chunks.
    const encodedSecond = encoder.encode(second);
    meter.push(encodedSecond.slice(0, 10), 30);
    meter.push(encodedSecond.slice(10), 40);
    expect(meter.ttftMs).toBe(40);
    meter.push(encoder.encode(third), 100);
    const result = meter.finish(120);

    expect(result.usage.inputTokens).toBe(7);
    expect(result.usage.outputTokens).toBe(2);
    expect(result.usage.totalTokens).toBe(9);
    expect(result.stopReason).toBe("stop");
    expect(result.model).toBe("qwen3-4b");
    expect(result.ttftMs).toBe(40);
    expect(result.usage.tokensPerSec).toBeGreaterThan(0);
  });

  it("reads tool calls and nested usage from a Responses API stream", () => {
    const meter = new StreamMeter();
    const events = [
      { type: "response.output_text.delta", delta: "Hi" },
      {
        type: "response.output_item.done",
        item: { type: "function_call", name: "grep", call_id: "c1" },
      },
      {
        type: "response.completed",
        response: {
          model: "gpt-oss-20b",
          usage: { input_tokens: 7, output_tokens: 4 },
        },
      },
    ];
    meter.push(
      encoder.encode(
        events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
      ),
      25,
    );
    const result = meter.finish(50);
    expect(result.toolCalls).toEqual({ grep: 1 });
    expect(result.usage.inputTokens).toBe(7);
    expect(result.usage.outputTokens).toBe(4);
    expect(result.model).toBe("gpt-oss-20b");
    expect(result.ttftMs).toBe(25);
  });

  it("builds a record with fallbacks for empty usage", () => {
    const record = buildRecord(
      {
        requestId: "req_1",
        keyId: "tok_1",
        keyName: "test",
        userId: "usr_1",
        upstream: "laptop",
        method: "POST",
        path: "/v1/chat/completions",
        endpointKind: "chat",
        client: "curl",
        stream: false,
        status: 200,
        errorType: null,
        ms: 50,
        requestBytes: 42,
        responseBytes: 100,
        authKind: "api_key",
      },
      { usage: emptyUsage() },
    );
    expect(record.ts).toBeGreaterThan(0);
    expect(record.totalTokens).toBe(0);
    expect(record.model).toBeNull();
    expect(record.ttftMs).toBeNull();
  });
});
