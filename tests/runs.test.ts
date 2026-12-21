import { describe, expect, it } from "vitest";
import { buildRecord, StreamMeter } from "../src/analytics";
import type { SqlExec } from "../src/pg";
import { collectRun, collectRuns, identifyRun } from "../src/runs";
import { bodyReader, insertRecord, storeBodies } from "../src/stats";
import { memoryBucket, memoryDb } from "./pg";

interface Store {
  exec: SqlExec;
  bucket: R2Bucket;
}

async function memoryStore(): Promise<Store> {
  return { exec: await memoryDb(), bucket: memoryBucket() };
}

const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
let counter = 0;

/** Sends one streamed chat step through the meter and into the store. */
async function record(
  { exec, bucket }: Store,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  sse: string,
  ts: number,
) {
  const request = new Request("https://gateway.test/v1/chat/completions", {
    method: "POST",
    headers,
  });
  const run = await identifyRun(request, body, "tok_1");
  const meter = new StreamMeter();
  meter.push(new TextEncoder().encode(sse), 50);
  const result = buildRecord(
    {
      requestId: `req_${++counter}`,
      keyId: "tok_1",
      keyName: "agent",
      userId: "usr_1",
      upstream: "laptop",
      method: "POST",
      path: "/v1/chat/completions",
      endpointKind: "chat",
      client: "opencode",
      stream: true,
      status: 200,
      errorType: null,
      ms: 100,
      requestBytes: 1,
      responseBytes: 1,
      authKind: "api_key",
      model: typeof body.model === "string" ? body.model : null,
      messages: Array.isArray(body.messages) ? body.messages.length : null,
      run,
      capture: {
        requestHeaders: "{}",
        requestBody: JSON.stringify(body),
        responseBody: sse,
        truncated: false,
      },
    },
    meter.finish(100),
  );
  result.ts = ts;
  await insertRecord(exec, result);
  if (result.capture)
    await storeBodies(bucket, result.requestId, result.capture);
}

const system = { role: "system", content: "You are b." };
const user = { role: "user", content: "list files" };
const callSse =
  event({ choices: [{ delta: { reasoning_content: "need ls" } }] }) +
  event({
    choices: [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "c1",
              function: { name: "bash", arguments: '{"cmd":' },
            },
          ],
        },
      },
    ],
  }) +
  event({
    choices: [
      {
        delta: { tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });
const assistant = {
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: "c1",
      type: "function",
      function: { name: "bash", arguments: '{"cmd":"ls"}' },
    },
  ],
};
const toolResult = { role: "tool", tool_call_id: "c1", content: "a.txt" };

describe("agent runs", () => {
  it("groups a headerless tool loop and splits a rerun of the same prompt", async () => {
    const store = await memoryStore();
    const now = Date.now();
    await record(store, {}, { messages: [system, user] }, callSse, now - 5000);
    await record(
      store,
      {},
      { messages: [system, user, assistant, toolResult] },
      event({ choices: [{ delta: { content: "a.txt exists" } }] }),
      now - 4000,
    );
    // Same opening, conversation restarted: a new run.
    await record(
      store,
      {},
      { messages: [system, user] },
      event({ choices: [{ delta: { content: "hi" } }] }),
      now - 3000,
    );

    const { runs } = await collectRuns(store.exec, { range: "1h" });
    expect(runs.map((run) => run.steps).sort()).toEqual([1, 2]);
    const loop = runs.find((run) => run.steps === 2);
    expect(loop).toMatchObject({ toolCalls: 1, title: "list files" });

    const detail = await collectRun(
      store.exec,
      bodyReader(store.bucket),
      loop?.runId ?? "",
    );
    expect(detail?.system).toBe("You are b.");
    const [first, second] = detail?.steps ?? [];
    expect(first?.input.map((m) => m.role)).toEqual(["user"]);
    expect(first?.output?.reasoning).toBe("need ls");
    expect(first?.output?.toolCalls).toEqual([
      { id: "c1", name: "bash", arguments: '{"cmd":"ls"}', result: "a.txt" },
    ]);
    // The resent assistant turn is not shown again.
    expect(second?.input.map((m) => m.role)).toEqual(["tool"]);
    expect(second?.output?.content).toBe("a.txt exists");
  });

  it("prices each step and the run at the model's configured rates", async () => {
    const store = await memoryStore();
    await store.exec(
      "INSERT INTO prices (model, input, cached, output) VALUES ('glimmer', 10, 1, 50)",
    );
    const body = { model: "glimmer", messages: [system, user] };
    await record(store, {}, body, callSse, Date.now() - 5000);

    const { runs, summary } = await collectRuns(store.exec, { range: "1h" });
    // 10 input and 5 output tokens: (10 × $10 + 5 × $50) / 1M.
    expect(runs[0]?.costUsd).toBeCloseTo(0.00035, 9);
    expect(summary.costUsd).toBeCloseTo(0.00035, 9);
    const detail = await collectRun(
      store.exec,
      bodyReader(store.bucket),
      runs[0]?.runId ?? "",
    );
    expect(detail?.steps[0]?.costUsd).toBeCloseTo(0.00035, 9);
  });

  it("joins a step whose record arrives after a later step's", async () => {
    const store = await memoryStore();
    const now = Date.now();
    const reply = event({ choices: [{ delta: { content: "ok" } }] });
    await record(
      store,
      {},
      { messages: [system, user, assistant, toolResult] },
      reply,
      now - 4000,
    );
    await record(store, {}, { messages: [system, user] }, callSse, now - 5000);
    expect(
      (await collectRuns(store.exec, { range: "1h" })).runs.map((r) => r.steps),
    ).toEqual([2]);
  });

  it("keeps a session header's run and links subagent sessions", async () => {
    const store = await memoryStore();
    const now = Date.now();
    const reply = event({ choices: [{ delta: { content: "ok" } }] });
    await record(
      store,
      { "x-opencode-session-id": "ses_A" },
      { messages: [{ role: "user", content: "x" }] },
      reply,
      now - 3000,
    );
    await record(
      store,
      {
        "x-opencode-session-id": "ses_B",
        "x-opencode-parent-session-id": "ses_A",
      },
      { messages: [{ role: "user", content: "y" }] },
      reply,
      now - 2000,
    );
    // A shorter conversation under the same session still continues its run.
    await record(
      store,
      { "x-opencode-session-id": "ses_A" },
      { messages: [{ role: "user", content: "z" }] },
      reply,
      now - 1000,
    );

    const { runs } = await collectRuns(store.exec, { range: "1h" });
    const parent = runs.find((run) => run.session === "ses_A");
    const child = runs.find((run) => run.session === "ses_B");
    expect(parent?.steps).toBe(2);
    expect(
      (
        await collectRun(
          store.exec,
          bodyReader(store.bucket),
          parent?.runId ?? "",
        )
      )?.children.map((c) => c.runId),
    ).toEqual([child?.runId]);
    expect(
      (
        await collectRun(
          store.exec,
          bodyReader(store.bucket),
          child?.runId ?? "",
        )
      )?.parentRunId,
    ).toBe(parent?.runId);
  });
});
