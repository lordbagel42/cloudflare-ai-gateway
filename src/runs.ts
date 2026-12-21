import type { RunInfo } from "./analytics";
import { sha256Hex } from "./crypto";
import type { SqlExec, SqlValue } from "./pg";
import {
  type BodyReader,
  num,
  pricedRequests,
  rangeConfig,
  round,
  rowToRecent,
  type StatsRecent,
} from "./stats";

/**
 * Session headers agents send, checked in order after x-agent-run-id and
 * Claude Code's session header: OpenCode, Codex, pi, and generic clients.
 */
const SESSION_HEADERS = [
  "x-opencode-session-id",
  "thread-id",
  "session-id",
  "session_id",
  "x-session-id",
  "x-session-affinity",
];
const PARENT_HEADERS = [
  "x-agent-run-parent-id",
  "x-opencode-parent-session-id",
  "x-parent-session-id",
  "x-codex-parent-thread-id",
];

/** Longest text the run view returns for one message, output, or tool field. */
const MAX_FIELD_CHARS = 100_000;
/** A run with no request for this long shows as idle instead of active. */
const ACTIVE_MS = 2 * 60_000;

type Json = Record<string, unknown>;

function clean(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^[\x21-\x7e]{1,200}$/.test(trimmed) ? trimmed : null;
}

function asObject(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : null;
}

/** Conversation items of a chat or Responses request. */
function conversation(body: Json): Json[] | null {
  if (Array.isArray(body.messages)) {
    return body.messages.filter((item): item is Json => !!asObject(item));
  }
  if (Array.isArray(body.input)) {
    return body.input.filter((item): item is Json => !!asObject(item));
  }
  if (typeof body.input === "string") {
    return [{ role: "user", content: body.input }];
  }
  return null;
}

const isUser = (item: Json) => item.role === "user";
const isSystem = (item: Json) =>
  item.role === "system" || item.role === "developer";

/** Finds the run a chat or Responses request belongs to. */
export async function identifyRun(
  request: Request,
  body: Json,
  keyId: string,
): Promise<RunInfo | null> {
  const items = conversation(body);
  if (!items || items.length === 0) return null;
  const header = (name: string) => clean(request.headers.get(name));

  let session = header("x-agent-run-id");
  let parentSession: string | null = null;
  const claude = header("x-claude-code-session-id");
  if (!session && claude) {
    // Claude Code subagents reuse the session ID and add their agent ID.
    const agent = header("x-claude-code-agent-id");
    if (agent) {
      session = `${claude}:${agent}`;
      const parentAgent = header("x-claude-code-parent-agent-id");
      parentSession = parentAgent ? `${claude}:${parentAgent}` : claude;
    } else {
      session = claude;
    }
  }
  for (const name of SESSION_HEADERS) session ??= header(name);
  session ??= clean(body.prompt_cache_key);
  for (const name of PARENT_HEADERS) parentSession ??= header(name);

  const opening = [
    body.instructions ?? null,
    items.find(isSystem)?.content ?? null,
    items.find(isUser)?.content ?? null,
  ];
  const key = session
    ? `s:${keyId}:${session}`
    : `c:${await sha256Hex(JSON.stringify([keyId, opening]))}`;
  return {
    key,
    session,
    parentSession,
    name: request.headers.get("x-agent-run-name")?.trim().slice(0, 160) || null,
    title:
      textOf(items.find(isUser)?.content)
        .trim()
        .replace(/\s+/g, " ")
        .slice(0, 200) || null,
    turn: items.filter(isUser).length,
  };
}

export interface RunRow {
  runId: string;
  name: string | null;
  /** The run's first user message. */
  title: string | null;
  session: string | null;
  parentSession: string | null;
  keyName: string | null;
  client: string | null;
  models: string[];
  startedAt: number;
  lastAt: number;
  /** Wall-clock time from the first request's start to the last request's end. */
  durationMs: number;
  /** Time spent inside model calls; the rest is tools and the client. */
  modelMs: number;
  steps: number;
  turns: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  errors: number;
  /** Cost equivalent at the configured per-model prices. */
  costUsd: number;
  status: "active" | "idle";
}

export interface RunsOptions {
  range?: string;
  q?: string;
  key?: string;
  limit?: number;
}

export interface RunsResponse {
  range: string;
  since: number;
  until: number;
  bucketMs: number;
  summary: {
    runs: number;
    active: number;
    steps: number;
    toolCalls: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    errors: number;
    costUsd: number;
    avgSteps: number;
    avgDurationMs: number;
  };
  /** Runs started and tokens used per bucket; runs split by client. */
  series: Array<{
    t: number;
    runs: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
  }>;
  clients: { keys: string[]; runs: number[][] };
  facets: { keys: string[] };
  runs: RunRow[];
}

const RUN_COLUMNS = `run_id,
  MIN(ts - ms) AS started, MAX(ts) AS last, COUNT(*) AS steps,
  MAX(turn) AS turns, SUM(ms) AS model_ms,
  SUM(input_tokens) AS i, SUM(output_tokens) AS o, SUM(cached_tokens) AS c,
  SUM(CASE WHEN status >= 400 OR status = 0 THEN 1 ELSE 0 END) AS e,
  SUM(tool_calls) AS tc,
  MAX(session) AS session, MAX(parent_session) AS parent_session,
  MAX(run_name) AS run_name, MIN(title) AS title, MAX(key_name) AS key_name, MAX(client) AS client,
  string_agg(DISTINCT model, ',') AS models, SUM(cost) AS cost`;

function toRunRow(row: Json, now: number): RunRow {
  const startedAt = num(row.started);
  const lastAt = num(row.last);
  const text = (value: unknown) => (value == null ? null : String(value));
  return {
    runId: String(row.run_id),
    name: text(row.run_name),
    title: text(row.title),
    session: text(row.session),
    parentSession: text(row.parent_session),
    keyName: text(row.key_name),
    client: text(row.client),
    models: row.models ? String(row.models).split(",") : [],
    startedAt,
    lastAt,
    durationMs: Math.max(0, lastAt - startedAt),
    modelMs: num(row.model_ms),
    steps: num(row.steps),
    turns: num(row.turns),
    toolCalls: num(row.tc),
    inputTokens: num(row.i),
    outputTokens: num(row.o),
    cachedTokens: num(row.c),
    errors: num(row.e),
    costUsd: round(num(row.cost), 6),
    status: now - lastAt < ACTIVE_MS ? "active" : "idle",
  };
}

/** Runs with any request in the range, aggregated over all their requests. */
export async function collectRuns(
  exec: SqlExec,
  options: RunsOptions = {},
  now = Date.now(),
): Promise<RunsResponse> {
  const config = rangeConfig(options.range, now);
  const limit = Math.min(1000, Math.max(1, Math.floor(options.limit ?? 200)));
  const where = ["run_id IS NOT NULL", "ts >= ?", "ts <= ?"];
  const bindings: SqlValue[] = [config.since, config.until];
  if (options.key) {
    where.push("key_name = ?");
    bindings.push(options.key);
  }
  const q = options.q?.trim().slice(0, 200);
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(
      "(run_id ILIKE ? OR session ILIKE ? OR run_name ILIKE ? OR title ILIKE ? OR model ILIKE ? OR client ILIKE ? OR key_name ILIKE ?)",
    );
    bindings.push(like, like, like, like, like, like, like);
  }
  const inRange = `SELECT DISTINCT run_id FROM requests WHERE ${where.join(" AND ")}`;
  const all = (
    await exec(
      `SELECT ${RUN_COLUMNS} FROM (${pricedRequests(`run_id IN (${inRange})`)}) r GROUP BY run_id ORDER BY last DESC`,
      ...bindings,
    )
  ).map((row) => toRunRow(row, now));

  const bucketStart =
    Math.floor(config.since / config.bucketMs) * config.bucketMs;
  const bucketCount =
    Math.floor((config.until - bucketStart) / config.bucketMs) + 1;
  const bucketOf = (ts: number) =>
    Math.floor((ts - bucketStart) / config.bucketMs);
  const series = Array.from({ length: bucketCount }, (_, index) => ({
    t: bucketStart + index * config.bucketMs,
    runs: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
  }));
  for (const row of await exec(
    `SELECT (ts - ?) / ? AS b, SUM(input_tokens) AS i,
       SUM(output_tokens) AS o, SUM(cached_tokens) AS c
     FROM requests WHERE ${where.join(" AND ")} GROUP BY b`,
    bucketStart,
    config.bucketMs,
    ...bindings,
  )) {
    const point = series[num(row.b)];
    if (!point) continue;
    point.inputTokens = num(row.i);
    point.outputTokens = num(row.o);
    point.cachedTokens = num(row.c);
  }

  const clientCounts = new Map<string, number>();
  for (const run of all) {
    const client = run.client ?? "unknown";
    clientCounts.set(client, (clientCounts.get(client) ?? 0) + 1);
  }
  const top = [...clientCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([key]) => key);
  const keys = clientCounts.size > top.length ? [...top, "other"] : top;
  const clientRuns = keys.map(() => series.map(() => 0));
  for (const run of all) {
    const point = series[bucketOf(run.startedAt)];
    if (!point) continue;
    point.runs += 1;
    const client = run.client ?? "unknown";
    const index = top.includes(client) ? top.indexOf(client) : keys.length - 1;
    const counts = clientRuns[index];
    const bucket = bucketOf(run.startedAt);
    if (counts) counts[bucket] = (counts[bucket] ?? 0) + 1;
  }

  const sum = (pick: (run: RunRow) => number) =>
    all.reduce((total, run) => total + pick(run), 0);
  const steps = sum((run) => run.steps);
  return {
    range: config.range,
    since: config.since,
    until: config.until,
    bucketMs: config.bucketMs,
    summary: {
      runs: all.length,
      active: all.filter((run) => run.status === "active").length,
      steps,
      toolCalls: sum((run) => run.toolCalls),
      inputTokens: sum((run) => run.inputTokens),
      outputTokens: sum((run) => run.outputTokens),
      cachedTokens: sum((run) => run.cachedTokens),
      errors: sum((run) => run.errors),
      costUsd: round(
        sum((run) => run.costUsd),
        6,
      ),
      avgSteps: all.length ? steps / all.length : 0,
      avgDurationMs: all.length ? sum((run) => run.durationMs) / all.length : 0,
    },
    series,
    clients: { keys, runs: clientRuns },
    facets: {
      keys: (
        await exec(
          "SELECT DISTINCT key_name AS k FROM requests WHERE run_id IS NOT NULL AND key_name IS NOT NULL AND ts >= ? LIMIT 100",
          now - 30 * 86_400_000,
        )
      ).map((row) => String(row.k)),
    },
    runs: all.slice(0, limit),
  };
}

export interface RunToolCall {
  id: string | null;
  name: string;
  arguments: string;
  /** Filled from the tool message a later step sent back. */
  result: string | null;
}

export interface RunMessage {
  role: string;
  content: string;
  reasoning?: string;
  toolCallId?: string;
  toolCalls?: RunToolCall[];
}

export interface RunOutput {
  content: string;
  reasoning: string;
  toolCalls: RunToolCall[];
}

export interface RunStep extends StatsRecent {
  /** Conversation items this step added since the previous step. */
  input: RunMessage[];
  output: RunOutput | null;
  /** The raw response when it could not be read as a model reply. */
  rawResponse: string | null;
}

export interface RunDetail {
  run: RunRow;
  parentRunId: string | null;
  children: RunRow[];
  system: string | null;
  tools: Array<{ name: string; description: string | null }>;
  /** Request parameters other than the conversation and tools. */
  params: Json;
  steps: RunStep[];
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        const p = asObject(part);
        if (!p) return typeof part === "string" ? part : "";
        if (typeof p.text === "string") return p.text;
        if (typeof p.refusal === "string") return p.refusal;
        if (typeof p.type === "string") return `[${p.type}]`;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (value == null) return "";
  return JSON.stringify(value);
}

function argText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? {});
}

function chatToolCalls(value: unknown): RunToolCall[] {
  if (!Array.isArray(value)) return [];
  return value.map((call) => {
    const c = asObject(call) ?? {};
    const fn = asObject(c.function) ?? {};
    return {
      id: typeof c.id === "string" ? c.id : null,
      name: String(fn.name ?? c.name ?? "tool"),
      arguments: argText(fn.arguments ?? c.arguments),
      result: null,
    };
  });
}

/** Normalizes chat messages and Responses input items into one shape. */
function toMessage(item: Json): RunMessage {
  const type = typeof item.type === "string" ? item.type : "";
  if (type === "function_call" || type === "custom_tool_call") {
    return {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: String(item.call_id ?? item.id ?? "") || null,
          name: String(item.name ?? "tool"),
          arguments: argText(item.arguments ?? item.input),
          result: null,
        },
      ],
    };
  }
  if (type.endsWith("_call_output")) {
    return {
      role: "tool",
      content: textOf(item.output),
      toolCallId: String(item.call_id ?? ""),
    };
  }
  if (type === "reasoning") {
    return {
      role: "assistant",
      content: "",
      reasoning: textOf(item.summary ?? item.content),
    };
  }
  const message: RunMessage = {
    role: String(item.role ?? type ?? "unknown"),
    content: textOf(item.content),
  };
  const reasoning = item.reasoning_content ?? item.reasoning;
  if (typeof reasoning === "string" && reasoning) message.reasoning = reasoning;
  const calls = chatToolCalls(item.tool_calls);
  if (calls.length) message.toolCalls = calls;
  if (typeof item.tool_call_id === "string") {
    message.toolCallId = item.tool_call_id;
  }
  return message;
}

function emptyOutput(): RunOutput {
  return { content: "", reasoning: "", toolCalls: [] };
}

/** Reads a chat completion or Responses object into text, reasoning, and tool calls. */
function outputFromJson(json: Json): RunOutput | null {
  const out = emptyOutput();
  if (Array.isArray(json.choices)) {
    for (const choice of json.choices) {
      const c = asObject(choice);
      const message = asObject(c?.message);
      if (message) {
        out.content += textOf(message.content);
        out.reasoning += textOf(
          message.reasoning_content ?? message.reasoning ?? "",
        );
        out.toolCalls.push(...chatToolCalls(message.tool_calls));
      } else if (typeof c?.text === "string") {
        out.content += c.text;
      }
    }
    return out;
  }
  if (Array.isArray(json.output)) {
    for (const item of json.output) {
      const i = asObject(item);
      if (!i) continue;
      const message = toMessage(i);
      out.content += message.content;
      out.reasoning += message.reasoning ?? "";
      out.toolCalls.push(...(message.toolCalls ?? []));
    }
    return out;
  }
  if (typeof json.content === "string") {
    out.content = json.content;
    return out;
  }
  if (typeof json.text === "string") {
    out.content = json.text;
    return out;
  }
  return null;
}

/** Rebuilds the reply from a chat or Responses SSE stream. */
function outputFromStream(raw: string): RunOutput | null {
  const out = emptyOutput();
  const calls = new Map<number, RunToolCall>();
  let completed: RunOutput | null = null;
  let any = false;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let event: Json | null;
    try {
      event = asObject(JSON.parse(payload));
    } catch {
      continue;
    }
    if (!event) continue;
    any = true;
    const type = typeof event.type === "string" ? event.type : "";
    if (type === "response.completed" || type === "response.incomplete") {
      const response = asObject(event.response);
      if (response) completed = outputFromJson(response);
      continue;
    }
    if (type === "response.output_text.delta") {
      out.content += textOf(event.delta);
    } else if (
      type.startsWith("response.reasoning") &&
      type.endsWith(".delta")
    ) {
      out.reasoning += textOf(event.delta);
    } else if (type === "response.output_item.done") {
      const item = asObject(event.item);
      if (item) out.toolCalls.push(...(toMessage(item).toolCalls ?? []));
    }
    if (typeof event.content === "string") out.content += event.content;
    if (!Array.isArray(event.choices)) continue;
    for (const choice of event.choices) {
      const c = asObject(choice);
      const delta = asObject(c?.delta);
      if (typeof c?.text === "string") out.content += c.text;
      if (!delta) continue;
      if (typeof delta.content === "string") out.content += delta.content;
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === "string") out.reasoning += reasoning;
      if (!Array.isArray(delta.tool_calls)) continue;
      for (const raw of delta.tool_calls) {
        const call = asObject(raw) ?? {};
        const index = typeof call.index === "number" ? call.index : calls.size;
        const fn = asObject(call.function) ?? {};
        const entry = calls.get(index) ?? {
          id: null,
          name: "",
          arguments: "",
          result: null,
        };
        if (typeof call.id === "string") entry.id = call.id;
        if (typeof fn.name === "string") entry.name += fn.name;
        if (typeof fn.arguments === "string") entry.arguments += fn.arguments;
        calls.set(index, entry);
      }
    }
  }
  const done = completed as RunOutput | null;
  if (done && (done.content || done.reasoning || done.toolCalls.length)) {
    return done;
  }
  out.toolCalls.push(...calls.values());
  return any ? out : null;
}

function parseJson(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** One run with every step's new input, reply, reasoning, and tool calls. */
export async function collectRun(
  exec: SqlExec,
  readBody: BodyReader,
  runId: string,
  now = Date.now(),
): Promise<RunDetail | null> {
  const [summary] = await exec(
    `SELECT ${RUN_COLUMNS} FROM (${pricedRequests("run_id = ?")}) r GROUP BY run_id`,
    runId,
  );
  if (!summary) return null;
  const run = toRunRow(summary, now);
  const rows = await exec(
    `${pricedRequests("run_id = ?")} ORDER BY ts - ms, id`,
    runId,
  );
  const bodies = await Promise.all(
    rows.map(async (row) => {
      const id = String(row.request_id);
      return {
        request: await readBody(id, "request"),
        response: await readBody(id, "response"),
      };
    }),
  );
  const keyId = rows[0]?.key_id ?? null;

  let system: string | null = null;
  let tools: RunDetail["tools"] = [];
  let params: Json = {};
  let previous = 0;
  const steps: RunStep[] = rows.map((row, index) => {
    const recent = rowToRecent(row);
    const body = asObject(parseJson(bodies[index]?.request ?? null));
    const items = body ? (conversation(body) ?? []) : [];
    if (index === 0 && body) {
      const instructions =
        typeof body.instructions === "string" ? body.instructions : null;
      const systems = items
        .filter(isSystem)
        .map((item) => textOf(item.content));
      system = [instructions, ...systems].filter(Boolean).join("\n\n") || null;
      if (Array.isArray(body.tools)) {
        tools = body.tools.map((tool) => {
          const t = asObject(tool) ?? {};
          const fn = asObject(t.function) ?? t;
          return {
            name: String(fn.name ?? t.type ?? "tool"),
            description:
              typeof fn.description === "string" ? fn.description : null,
          };
        });
      }
      const {
        messages: _m,
        input: _i,
        tools: _t,
        instructions: _s,
        ...rest
      } = body;
      params = rest;
    }
    // Each step resends the conversation; show only what it added.
    let start = items.length > previous ? previous : 0;
    previous = items.length;
    // The client resends the previous reply first; the prior step shows it.
    const echo = (item: Json | undefined) =>
      item?.role === "assistant" ||
      ["function_call", "custom_tool_call", "reasoning"].includes(
        String(item?.type),
      );
    while (index > 0 && start > 0 && echo(items[start])) start += 1;
    const input = items
      .slice(start)
      .filter((item) => !(index === 0 && isSystem(item)))
      .map(toMessage);

    const raw = bodies[index]?.response ?? null;
    const parsed = asObject(parseJson(raw));
    const output = parsed
      ? outputFromJson(parsed)
      : raw
        ? outputFromStream(raw)
        : null;
    return {
      ...recent,
      input,
      output,
      rawResponse: output ? null : raw,
    };
  });

  // Keep the transcript bounded; Raw on each step has the full text.
  const clip = (text: string) =>
    text.length > MAX_FIELD_CHARS
      ? `${text.slice(0, MAX_FIELD_CHARS)}\n[… ${text.length - MAX_FIELD_CHARS} more characters; open Raw for the full text]`
      : text;
  const clipCall = (call: RunToolCall) => {
    call.arguments = clip(call.arguments);
    if (call.result !== null) call.result = clip(call.result);
  };

  // Attach each tool result to the call that asked for it.
  const byId = new Map<string, RunToolCall>();
  for (const step of steps) {
    for (const call of step.output?.toolCalls ?? []) {
      if (call.id) byId.set(call.id, call);
    }
    for (const message of step.input) {
      if (message.role === "tool" && message.toolCallId) {
        const call = byId.get(message.toolCallId);
        if (call) call.result = message.content;
      }
    }
  }

  for (const step of steps) {
    for (const message of step.input) {
      message.content = clip(message.content);
      if (message.reasoning) message.reasoning = clip(message.reasoning);
      message.toolCalls?.forEach(clipCall);
    }
    if (step.output) {
      step.output.content = clip(step.output.content);
      step.output.reasoning = clip(step.output.reasoning);
      step.output.toolCalls.forEach(clipCall);
    }
    if (step.rawResponse) step.rawResponse = clip(step.rawResponse);
  }

  const parentRunId = run.parentSession
    ? (((
        await exec(
          "SELECT run_id FROM requests WHERE session = ? AND key_id IS NOT DISTINCT FROM ?::text AND run_id IS NOT NULL ORDER BY ts DESC LIMIT 1",
          run.parentSession,
          keyId as SqlValue,
        )
      )[0]?.run_id as string | undefined) ?? null)
    : null;
  const children = run.session
    ? (
        await exec(
          `SELECT ${RUN_COLUMNS} FROM (${pricedRequests("run_id IN (SELECT DISTINCT run_id FROM requests WHERE parent_session = ? AND key_id IS NOT DISTINCT FROM ?::text AND run_id IS NOT NULL)")}) r GROUP BY run_id ORDER BY started`,
          run.session,
          keyId as SqlValue,
        )
      ).map((row) => toRunRow(row, now))
    : [];
  return { run, parentRunId, children, system, tools, params, steps };
}

/** Everything captured for one request. */
export async function collectPayload(
  exec: SqlExec,
  readBody: BodyReader,
  requestId: string,
) {
  const [row] = await exec(pricedRequests("request_id = ?"), requestId);
  if (!row) return null;
  return {
    request: rowToRecent(row),
    requestHeaders: parseJson(
      await readBody(requestId, "request_headers"),
    ) as Record<string, string> | null,
    requestBody: await readBody(requestId, "request"),
    responseBody: await readBody(requestId, "response"),
  };
}
