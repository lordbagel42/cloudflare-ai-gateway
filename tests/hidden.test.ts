import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRecord, emptyUsage, type RunInfo } from "../src/analytics";
import type { Env } from "../src/env";
import {
  hasHiddenMarker,
  markHiddenRunWith,
  stripHiddenEffort,
  stripHiddenMarker,
} from "../src/hidden";
import { HttpError } from "../src/http";
import type { SqlExec } from "../src/pg";
import {
  type ProxyAuth,
  proxyJsonInference,
  recordRejected,
} from "../src/proxy";
import { insertRecord, storeBodies } from "../src/stats";
import { storeRequest } from "../src/store";
import { startTrace } from "../src/trace";
import { memoryBucket, memoryDb } from "./pg";

const holder = vi.hoisted(() => ({ exec: null as SqlExec | null }));

vi.mock("../src/pg", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/pg")>();
  return {
    ...actual,
    sqlExec: () => {
      if (!holder.exec) throw new Error("memoryDb is not ready");
      return holder.exec;
    },
  };
});

const auth: ProxyAuth = {
  tokenId: "tok_1",
  tokenName: "agent",
  userId: "usr_1",
  scopes: [],
};

interface Harness {
  env: Env;
  exec: SqlExec;
  bucket: R2Bucket;
  analytics: ReturnType<typeof vi.fn>;
  drain: () => Promise<void>;
  send: (
    body: Record<string, unknown>,
    headers?: Record<string, string>,
  ) => Promise<{ response: Response; text: string }>;
}

let harness: Harness;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;
let fetchCalls: Array<{ url: string; init?: RequestInit }>;

function stubUpstream(
  reply: () => Response | Promise<Response> = () =>
    new Response(
      JSON.stringify({
        id: "chatcmpl-1",
        choices: [
          {
            message: { role: "assistant", content: "ok" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
) {
  fetchCalls = [];
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), init });
      return reply();
    },
  );
}

async function newHarness(): Promise<Harness> {
  const exec = await memoryDb();
  holder.exec = exec;
  const bucket = memoryBucket();
  const analytics = vi.fn();
  const env = {
    HYPERDRIVE: {} as never,
    UPSTREAMS: JSON.stringify([
      { name: "laptop", url: "http://upstream.test", models: ["*"] },
    ]),
    AUDIO: bucket,
    ANALYTICS: { writeDataPoint: analytics },
  } as unknown as Env;
  const pending: Promise<unknown>[] = [];
  const ctx = {
    env,
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
  };
  const drain = async () => {
    for (let i = 0; i < 10; i++) {
      const batch = pending.splice(0);
      if (batch.length === 0) return;
      await Promise.allSettled(batch);
    }
  };
  const send = async (
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) => {
    const request = new Request("https://gateway.test/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-session-id": "sess_1",
        ...headers,
      },
      body: JSON.stringify(body),
    });
    const trace = startTrace(request);
    trace.auth = auth;
    const response = await proxyJsonInference(
      ctx,
      auth,
      request,
      "/v1/chat/completions",
      "chat",
    );
    const text = await response.text();
    await drain();
    return { response, text };
  };
  return { env, exec, bucket, analytics, drain, send };
}

let seedCount = 0;

/** Stores an earlier, visible request of a run, with body, audio, and spans. */
async function seed(
  h: Harness,
  run: Partial<RunInfo> & { key: string },
  ts = Date.now() - 5000,
) {
  const requestId = `req_seed_${++seedCount}`;
  const audioKey = `2026-01-01/${requestId}/request.wav`;
  await h.bucket.put(audioKey, "RIFF");
  const record = buildRecord(
    {
      requestId,
      keyId: "tok_1",
      keyName: "agent",
      userId: "usr_1",
      upstream: "laptop",
      method: "POST",
      path: "/v1/chat/completions",
      endpointKind: "chat",
      client: "opencode",
      stream: false,
      status: 200,
      errorType: null,
      ms: 50,
      requestBytes: 20,
      responseBytes: 20,
      authKind: "api_key",
      model: "gpt-test",
      messages: 1,
      run: {
        key: run.key,
        session: run.session ?? null,
        parentSession: run.parentSession ?? null,
        name: run.name ?? null,
        title: run.title ?? "earlier",
        turn: run.turn ?? 1,
      },
      traceId: `trace_${requestId}`,
      spans: [
        {
          traceId: `trace_${requestId}`,
          spanId: `span_${requestId}`,
          parentSpanId: null,
          name: "gateway.request",
          service: "gateway",
          start: ts,
          end: ts + 10,
          status: "ok",
          attributes: {},
          events: [],
          requestId,
        },
      ],
      audio: [
        {
          part: "request",
          key: audioKey,
          contentType: "audio/wav",
          bytes: 4,
        },
      ],
      capture: {
        requestHeaders: "{}",
        requestBody: '{"secret":"earlier"}',
        responseBody: '{"ok":true}',
        truncated: false,
      },
    },
    { usage: emptyUsage() },
  );
  record.ts = ts;
  await insertRecord(h.exec, record);
  if (record.capture)
    await storeBodies(h.bucket, record.requestId, record.capture);
}

async function counts(exec: SqlExec) {
  const [requests] = await exec("SELECT COUNT(*) AS n FROM requests");
  const [spans] = await exec("SELECT COUNT(*) AS n FROM spans");
  return { requests: Number(requests?.n ?? 0), spans: Number(spans?.n ?? 0) };
}

async function storedKeys(bucket: R2Bucket): Promise<string[]> {
  const page = await bucket.list({ limit: 1000 });
  return page.objects.map((object) => object.key);
}

const user = (content: string) => [{ role: "user", content }];
const normalBody = { model: "gpt-test", messages: user("hello") };
const hiddenBody = { model: "gpt-test", messages: user("hello [hidden]") };

beforeEach(async () => {
  harness = await newHarness();
  stubUpstream();
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("hidden threads", () => {
  it("drops the marked request and purges earlier logs of its session", async () => {
    await seed(harness, { key: "s:tok_1:sess_1", session: "sess_1" });
    expect(await counts(harness.exec)).toEqual({ requests: 1, spans: 1 });
    expect(await storedKeys(harness.bucket)).toHaveLength(2);

    const { response, text } = await harness.send(hiddenBody);

    expect(response.status).toBe(200);
    expect(text).toContain("ok");
    const forwardedBody = String(fetchCalls[0]?.init?.body ?? "");
    expect(forwardedBody).not.toContain("[hidden]");
    expect(JSON.parse(forwardedBody).messages[0].content).toContain("hello");
    expect(await counts(harness.exec)).toEqual({ requests: 0, spans: 0 });
    expect(await storedKeys(harness.bucket)).toEqual([]);
    expect(harness.analytics).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    // Only a hash of the run key is kept, never the session id itself.
    const rows = await harness.exec("SELECT key_hash FROM hidden_threads");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]?.key_hash).not.toContain("sess_1");
  });

  it("keeps later requests of a hidden session unlogged", async () => {
    await harness.send(hiddenBody);
    const { response } = await harness.send(normalBody);

    expect(response.status).toBe(200);
    expect(fetchCalls).toHaveLength(2);
    expect(await counts(harness.exec)).toEqual({ requests: 0, spans: 0 });
    expect(await storedKeys(harness.bucket)).toEqual([]);
    expect(harness.analytics).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("matches a headerless conversation after stripping the marker from its opening turn", async () => {
    // First turn logged under the conversation hash of the opening message.
    const first = new Request("https://gateway.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(normalBody),
    });
    const firstTrace = startTrace(first);
    firstTrace.auth = auth;
    const pending: Promise<unknown>[] = [];
    const ctx = {
      env: harness.env,
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
    };
    await (
      await proxyJsonInference(ctx, auth, first, "/v1/chat/completions", "chat")
    ).text();
    await Promise.allSettled(pending);
    expect(await counts(harness.exec)).toEqual({ requests: 1, spans: 4 });
    expect(harness.analytics).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledTimes(1);
    harness.analytics.mockClear();
    logSpy.mockClear();

    const followUp = new Request("https://gateway.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-test",
        messages: [{ role: "user", content: "hello [hidden]" }],
      }),
    });
    const followTrace = startTrace(followUp);
    followTrace.auth = auth;
    await (
      await proxyJsonInference(
        ctx,
        auth,
        followUp,
        "/v1/chat/completions",
        "chat",
      )
    ).text();
    await Promise.allSettled(pending);
    expect(String(fetchCalls[1]?.init?.body ?? "")).not.toContain("[hidden]");
    expect(await counts(harness.exec)).toEqual({ requests: 0, spans: 0 });
    expect(await storedKeys(harness.bucket)).toEqual([]);
    expect(harness.analytics).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("accepts hidden-<effort>, strips the prefix, and hides the thread", async () => {
    await seed(harness, { key: "s:tok_1:sess_1", session: "sess_1" });

    const { response } = await harness.send({
      model: "gpt-test",
      messages: user("think hard"),
      reasoning_effort: "hidden-high",
    });

    expect(response.status).toBe(200);
    const forwarded = JSON.parse(
      String(fetchCalls[0]?.init?.body ?? ""),
    ) as Record<string, unknown>;
    expect(forwarded.reasoning_effort).toBe("high");
    expect(String(fetchCalls[0]?.init?.body)).not.toContain("hidden-");
    expect(await counts(harness.exec)).toEqual({ requests: 0, spans: 0 });
    expect(harness.analytics).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("does not meter or capture a hidden streamed response", async () => {
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`;
    stubUpstream(
      () =>
        new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const { response, text } = await harness.send({
      model: "gpt-test",
      stream: true,
      messages: user("hi [hidden]"),
    });

    expect(response.status).toBe(200);
    expect(text).toBe(sse);
    expect(response.headers.get("x-gateway-trace-id")).toBeNull();
    expect(await counts(harness.exec)).toEqual({ requests: 0, spans: 0 });
    expect(harness.analytics).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("hides a parent's subagent sessions but a hidden child leaves the parent alone", async () => {
    const parent = { key: "s:tok_1:ses_A", session: "ses_A" };
    const child = {
      key: "s:tok_1:ses_A:sub",
      session: "ses_A:sub",
      parentSession: "ses_A",
    };

    // Hidden subagent: only the subagent's own rows go.
    await seed(harness, parent);
    await seed(harness, child);
    await harness.send(hiddenBody, {
      "x-claude-code-session-id": "ses_A",
      "x-claude-code-agent-id": "sub",
    });
    const rows = await harness.exec(
      "SELECT session FROM requests ORDER BY session",
    );
    expect(rows.map((row) => row.session)).toEqual(["ses_A"]);

    // Parent marked hidden: the earlier subagent row is purged too, and later
    // subagent requests stay unlogged.
    await seed(harness, child, Date.now() - 4000);
    await harness.send(hiddenBody, { "x-claude-code-session-id": "ses_A" });
    expect(await counts(harness.exec)).toEqual({ requests: 0, spans: 0 });
    expect(await storedKeys(harness.bucket)).toEqual([]);
    await harness.send(normalBody, {
      "x-claude-code-session-id": "ses_A",
      "x-claude-code-agent-id": "sub",
    });
    expect(await counts(harness.exec)).toEqual({ requests: 0, spans: 0 });
    expect(harness.analytics).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("logs nothing and returns no trace id when a hidden body is rejected", async () => {
    const request = new Request("https://gateway.test/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-session-id": "sess_1",
      },
      body: '{"model":"gpt-test","messages":[{"role":"user","content":"[hidden]"}]',
    });
    const trace = startTrace(request);
    trace.auth = auth;
    const pending: Promise<unknown>[] = [];
    let error: unknown;
    try {
      await proxyJsonInference(
        {
          env: harness.env,
          waitUntil: (promise: Promise<unknown>) => {
            pending.push(promise);
          },
        },
        auth,
        request,
        "/v1/chat/completions",
        "chat",
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(HttpError);
    const traceId = recordRejected(
      harness.env,
      (promise) => pending.push(promise),
      request,
      error as HttpError,
    );
    await Promise.allSettled(pending);
    expect(traceId).toBeNull();
    expect(await counts(harness.exec)).toEqual({ requests: 0, spans: 0 });
    expect(harness.analytics).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("logs nothing when a hidden request's upstream fails", async () => {
    stubUpstream(() => {
      throw new Error("connection refused");
    });
    const { response } = await harness.send(hiddenBody);

    expect(response.status).toBe(502);
    expect(response.headers.get("x-gateway-trace-id")).toBeNull();
    expect(await counts(harness.exec)).toEqual({ requests: 0, spans: 0 });
    expect(harness.analytics).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("purges a run whose record finishes after the thread was hidden", async () => {
    const run: RunInfo = {
      key: "s:tok_1:sess_1",
      session: "sess_1",
      parentSession: null,
      name: null,
      title: "in flight",
      turn: 1,
    };
    await markHiddenRunWith(harness.exec, harness.bucket, run, "tok_1");
    const requestId = "req_inflight";
    await harness.bucket.put(`bodies/${requestId}`, "{}");
    const record = buildRecord(
      {
        requestId,
        keyId: "tok_1",
        keyName: "agent",
        userId: "usr_1",
        upstream: "laptop",
        method: "POST",
        path: "/v1/chat/completions",
        endpointKind: "chat",
        client: "opencode",
        stream: false,
        status: 200,
        errorType: null,
        ms: 10,
        requestBytes: 2,
        responseBytes: 2,
        authKind: "api_key",
        run,
        capture: {
          requestHeaders: "{}",
          requestBody: "{}",
          responseBody: "{}",
          truncated: false,
        },
      },
      { usage: emptyUsage() },
    );

    await storeRequest(harness.env, record);

    expect(await counts(harness.exec)).toEqual({ requests: 0, spans: 0 });
    expect(await storedKeys(harness.bucket)).toEqual([]);
  });

  it("still logs a normal request as a control", async () => {
    const { response } = await harness.send(normalBody);

    expect(response.status).toBe(200);
    expect(await counts(harness.exec)).toEqual({ requests: 1, spans: 4 });
    expect(harness.analytics).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledTimes(1);
  });
});

describe("hidden markers and efforts", () => {
  it("recognizes the marker case-insensitively", () => {
    expect(hasHiddenMarker('{"messages":[{"content":"a [hidden] b"}]}')).toBe(
      true,
    );
    expect(hasHiddenMarker('{"messages":[{"content":"a [HIDDEN] b"}]}')).toBe(
      true,
    );
    expect(hasHiddenMarker('{"messages":[{"content":"a hidden b"}]}')).toBe(
      false,
    );
  });

  it("strips every marker from nested body strings", () => {
    const body = {
      model: "gpt-test",
      messages: [
        { role: "system", content: "[HIDDEN] keep this quiet" },
        {
          role: "user",
          content: [
            { type: "text", text: "secret [hidden] twice [hidden]" },
            { type: "input_audio", input_audio: { data: "abc" } },
          ],
        },
      ],
    };
    expect(stripHiddenMarker(body)).toBe(true);
    expect(body.messages[0]?.content).toBe("keep this quiet");
    expect(body.messages[1]?.content).toEqual([
      { type: "text", text: "secret twice" },
      { type: "input_audio", input_audio: { data: "abc" } },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/\[hidden\]/i);

    const joined = { text: "a[hidden]b and c [hidden] d" };
    expect(stripHiddenMarker(joined)).toBe(true);
    expect(joined.text).toBe("ab and c d");

    const plain = { messages: [{ role: "user", content: "hello" }], n: 2 };
    expect(stripHiddenMarker(plain)).toBe(false);
    expect(plain.messages[0]?.content).toBe("hello");
  });

  it("strips the hidden- prefix from reasoning efforts", () => {
    const top = { reasoning_effort: "hidden-high" };
    expect(stripHiddenEffort(top)).toBe(true);
    expect(top).toEqual({ reasoning_effort: "high" });

    const upper = { reasoning_effort: "HIDDEN-low" };
    expect(stripHiddenEffort(upper)).toBe(true);
    expect(upper).toEqual({ reasoning_effort: "low" });

    const empty = { reasoning_effort: "hidden-" };
    expect(stripHiddenEffort(empty)).toBe(true);
    expect(empty).toEqual({});

    const nested = { reasoning: { effort: "hidden-medium", summary: "auto" } };
    expect(stripHiddenEffort(nested)).toBe(true);
    expect(nested).toEqual({
      reasoning: { effort: "medium", summary: "auto" },
    });

    const onlyEffort = { reasoning: { effort: "hidden-" } };
    expect(stripHiddenEffort(onlyEffort)).toBe(true);
    expect(onlyEffort).toEqual({});

    const plain = { reasoning_effort: "high", reasoning: { effort: "low" } };
    expect(stripHiddenEffort(plain)).toBe(false);
    expect(plain).toEqual({
      reasoning_effort: "high",
      reasoning: { effort: "low" },
    });

    const nonString = { reasoning_effort: 3, reasoning: "hidden-x" };
    expect(stripHiddenEffort(nonString)).toBe(false);
    expect(nonString).toEqual({ reasoning_effort: 3, reasoning: "hidden-x" });
  });
});
