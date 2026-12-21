// gw: query ai.raygen.dev logs, agent runs, traces, stats, live metrics, and
// stored audio, and manage API tokens and prices, from a terminal or an agent.
// Node 18+, no dependencies. Auth: GW_TOKEN, or a token saved by `gw login`
// (an API key with log access; managing needs admin access).

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { Collector } from "./agent";

const VERSION = "1.2.0";
const BASE = (process.env.GW_URL ?? "https://ai.raygen.dev").replace(/\/$/, "");
const TOKEN_FILE =
  process.env.GW_TOKEN_FILE ??
  join(
    process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
    "gw",
    "token",
  );

const HELP = `gw ${VERSION}: debug and manage the gateway at ${BASE}

Find things
  gw logs  [-q text] [--status 5xx] [--model m] [--upstream u] [--key name]
           [--endpoint kind] [--min-ms n] [--range 1h|24h|7d|30d|all] [-n 50]
  gw runs  [-q text] [--key name] [--range ..] [-n 50]
  gw traces [-q text] [--service s] [--errors] [--min-ms n] [--range ..] [-n 50]
  gw tail  [same filters as logs]          follow new requests

Look closer
  gw log <request-id> [--full]     metadata, trace, audio, request and response bodies
  gw run <run-id> [--full]         the conversation: inputs, reasoning, outputs, tool calls
  gw trace <trace-or-request-id>   span waterfall with attributes and events
  gw audio <request-id> [part] [-o file]   download stored audio: request (default), response, request-N

Health
  gw stats [--range ..] [--model m]
  gw live                          llama.cpp slots, KV cache, throughput per host
  gw hosts [--range 1h|24h|7d|30d] CPU, RAM, GPU, VRAM, temperatures per machine

Host agent (runs on each model host)
  gw agent [--interval 30]         push system metrics every N seconds
  gw agent --once [--dry-run]      collect one sample and print it
  gw agent login                   save a host key (scope.host) from stdin to
                                   ~/.config/gw/agent-token (or GW_AGENT_TOKEN)

Manage (needs a key with admin access)
  gw tokens [--all]                list API tokens (--all includes revoked and expired)
  gw tokens create <name> [limits] [--expires 30d]   prints the new key once
  gw tokens edit <token> [--name n] [limits] [--clear f,..] [--expires 30d|never]
  gw tokens revoke|restore|delete <token>   <token> is an id, id prefix, or name
  gw prices                        USD per million tokens, and the models without one
  gw prices set <model> <input> <output> [cached]   cached defaults to input
  gw prices rm <model>

  limits: --models a,b --upstreams a,b --endpoints chat,.. --rpm n
          --max-output n --budget-tokens n --budget-requests n
          --period hour|day|week|month|total --ips cidr,.. --host name
          --observability (reads logs) --admin (manages tokens and prices)
  --clear takes field names: models, upstreams, endpoints, budget, rpm,
          maxOutputTokens, ips, host, observability, admin

Other
  gw api [-X METHOD] <path> [-d json]   raw request, prints JSON (e.g. gw api /api/logs?limit=5)
  gw login                         save a token read from stdin to ${TOKEN_FILE}
  gw whoami                        check the token

Every listing and detail command takes --json for machine-readable output.
Bodies are cut at 4,000 characters unless you pass --full.
Env: GW_URL (default https://ai.raygen.dev), GW_TOKEN, GW_TOKEN_FILE.`;

// biome-ignore lint/suspicious/noExplicitAny: API responses are printed, not modeled
type Json = Record<string, any>;

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    q: { type: "string", short: "q" },
    status: { type: "string" },
    model: { type: "string" },
    upstream: { type: "string" },
    key: { type: "string" },
    endpoint: { type: "string" },
    service: { type: "string" },
    errors: { type: "boolean" },
    "min-ms": { type: "string" },
    range: { type: "string", short: "r" },
    limit: { type: "string", short: "n" },
    json: { type: "boolean" },
    full: { type: "boolean" },
    output: { type: "string", short: "o" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
    interval: { type: "string" },
    once: { type: "boolean" },
    "dry-run": { type: "boolean" },
    all: { type: "boolean" },
    name: { type: "string" },
    models: { type: "string" },
    upstreams: { type: "string" },
    endpoints: { type: "string" },
    rpm: { type: "string" },
    "max-output": { type: "string" },
    "budget-tokens": { type: "string" },
    "budget-requests": { type: "string" },
    period: { type: "string" },
    ips: { type: "string" },
    host: { type: "string" },
    observability: { type: "boolean" },
    admin: { type: "boolean" },
    clear: { type: "string" },
    expires: { type: "string" },
    method: { type: "string", short: "X" },
    data: { type: "string", short: "d" },
  },
});

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: number) => (text: string) =>
  color ? `\x1b[${code}m${text}\x1b[0m` : text;
const dim = paint(2);
const bold = paint(1);
const red = paint(31);
const green = paint(32);
const yellow = paint(33);
const cyan = paint(36);

function fail(message: string): never {
  process.stderr.write(`gw: ${message}\n`);
  process.exit(1);
}

function token(): string {
  if (process.env.GW_TOKEN) return process.env.GW_TOKEN.trim();
  try {
    return readFileSync(TOKEN_FILE, "utf8").trim();
  } catch {
    return fail(
      `no token. Set GW_TOKEN or run: echo <key> | gw login\nThe key needs log access, or admin access to manage tokens and prices (Settings → API keys).`,
    );
  }
}

async function send(
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token()}`,
        "user-agent": `gw/${VERSION}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    return fail(`cannot reach ${BASE}: ${error}`);
  }
  if (!response.ok) {
    const text = await response.text();
    let message = text;
    try {
      message = JSON.parse(text).error?.message ?? text;
    } catch {}
    fail(`${response.status} ${message}`);
  }
  return response;
}

const get = (path: string) => send("GET", path);

// Logged prompts, span names, and attributes come from clients. Dropping
// control characters keeps them from driving the terminal.
const CONTROL = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}-${String.fromCharCode(31)}${String.fromCharCode(127)}-${String.fromCharCode(159)}]`,
  "g",
);
function clean(value: unknown): unknown {
  if (typeof value === "string") return value.replace(CONTROL, "");
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, clean(v)]),
    );
  }
  return value;
}

const getJson = async (path: string): Promise<Json> =>
  clean(await (await get(path)).json()) as Json;

async function sendJson(
  method: string,
  path: string,
  body?: unknown,
): Promise<Json> {
  const response = await send(method, path, body);
  return response.status === 204 ? {} : (clean(await response.json()) as Json);
}

function query(names: Record<string, string | boolean | undefined>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(names)) {
    if (value !== undefined && value !== false && value !== "") {
      params.set(name, String(value));
    }
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

function print(value: unknown) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

const time = (ms: number) => {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};
const ms = (value: number | null | undefined) =>
  value == null
    ? "-"
    : value >= 1000
      ? `${(value / 1000).toFixed(2)}s`
      : `${Math.round(value)}ms`;
const num = (value: number | null | undefined) =>
  value == null ? "-" : value.toLocaleString("en-US");
const statusColor = (status: number) =>
  (status >= 500 ? red : status >= 400 ? yellow : green)(String(status));

function clip(text: string | null | undefined): string {
  if (text == null) return dim("(none)");
  if (opts.full || text.length <= 4000) return text;
  return `${text.slice(0, 4000)}\n${dim(`… ${text.length - 4000} more characters (--full)`)}`;
}

function pretty(text: string | null | undefined): string | null | undefined {
  if (!text) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

function table(rows: string[][]) {
  const plain = (s: string) => s.replace(ANSI, "");
  const widths = rows[0]?.map((_, i) =>
    Math.max(...rows.map((row) => plain(row[i] ?? "").length)),
  );
  for (const row of rows) {
    process.stdout.write(
      `${row
        .map((cell, i) =>
          i === row.length - 1
            ? cell
            : cell + " ".repeat((widths?.[i] ?? 0) - plain(cell).length),
        )
        .join("  ")}\n`,
    );
  }
}

const logFilters = () => ({
  q: opts.q,
  status: opts.status,
  model: opts.model,
  upstream: opts.upstream,
  key: opts.key,
  endpoint: opts.endpoint,
  minMs: opts["min-ms"],
  range: opts.range,
});

function logRow(row: Json): string[] {
  const tokens =
    row.inputTokens || row.outputTokens
      ? `${num(row.inputTokens)}→${num(row.outputTokens)}`
      : "";
  return [
    dim(time(row.ts)),
    statusColor(row.status),
    row.requestId,
    row.model ?? row.path,
    row.upstream ?? "-",
    ms(row.ms),
    tokens,
    [
      row.keyName,
      row.runId ? cyan(row.runId) : "",
      row.errorType ? red(row.errorType) : "",
    ]
      .filter(Boolean)
      .join(" "),
  ];
}

async function logs() {
  const data = await getJson(
    `/api/logs${query({ ...logFilters(), limit: opts.limit ?? "50" })}`,
  );
  if (opts.json) return print(data);
  const rows = data.rows as Json[];
  if (!rows.length) return console.log(dim("No matching requests."));
  table([
    [
      "time",
      "status",
      "request",
      "model",
      "upstream",
      "latency",
      "tokens",
      "key / run / error",
    ].map(dim),
    ...rows.map(logRow),
  ]);
  console.log(
    dim(
      `\n${rows.length} of ${num(data.total)} · gw log <request> for details`,
    ),
  );
}

async function tail() {
  const seen = new Set<string>();
  let first = true;
  for (;;) {
    const data = await getJson(
      `/api/logs${query({ ...logFilters(), range: "1h", limit: "1000" })}`,
    );
    const fresh = (data.rows as Json[])
      .filter((row) => !seen.has(row.requestId))
      .reverse();
    for (const row of fresh) {
      seen.add(row.requestId);
      if (!first) {
        if (opts.json) process.stdout.write(`${JSON.stringify(row)}\n`);
        else console.log(logRow(row).join("  "));
      }
    }
    if (first) console.error(dim(`Following ${BASE} (Ctrl-C to stop)…`));
    first = false;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

function spanLines(spans: Json[]): string[] {
  if (!spans.length) return [dim("(no spans)")];
  const start = Math.min(...spans.map((s) => s.start));
  const end = Math.max(...spans.map((s) => s.end ?? s.start));
  const total = Math.max(1, end - start);
  const children = new Map<string | null, Json[]>();
  const ids = new Set(spans.map((s) => s.spanId));
  for (const span of spans) {
    const parent =
      span.parentSpanId && ids.has(span.parentSpanId)
        ? span.parentSpanId
        : null;
    children.set(parent, [...(children.get(parent) ?? []), span]);
  }
  const width = 30;
  const lines: string[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const span of (children.get(parent) ?? []).sort(
      (a, b) => a.start - b.start,
    )) {
      const from = Math.floor(((span.start - start) / total) * width);
      const len = Math.max(
        1,
        Math.round((((span.end ?? span.start) - span.start) / total) * width),
      );
      const bar = " ".repeat(from) + "█".repeat(Math.min(len, width - from));
      const label = `${"  ".repeat(depth)}${span.name}`;
      const tag =
        span.status === "error"
          ? red(` ✗ ${span.statusMessage ?? "error"}`)
          : "";
      lines.push(
        `${(span.status === "error" ? red : cyan)(bar.padEnd(width))} ${dim(`+${ms(span.start - start)}`.padStart(8))} ${ms((span.end ?? span.start) - span.start).padStart(7)}  ${dim(span.service)} ${label}${tag}`,
      );
      const attrs = Object.entries(span.attributes ?? {}).filter(
        ([, v]) => v !== null && v !== "",
      );
      if (attrs.length) {
        lines.push(
          dim(
            `${" ".repeat(width + 18)}${"  ".repeat(depth)}${attrs.map(([k, v]) => `${k}=${v}`).join(" ")}`,
          ),
        );
      }
      for (const event of span.events ?? []) {
        lines.push(
          dim(
            `${" ".repeat(width + 18)}${"  ".repeat(depth)}· ${event.name} at +${ms(event.time - start)}${event.attributes ? ` ${JSON.stringify(event.attributes)}` : ""}`,
          ),
        );
      }
      walk(span.spanId, depth + 1);
    }
  };
  walk(null, 0);
  return lines;
}

async function log(id: string) {
  const data = await getJson(`/api/logs/${encodeURIComponent(id)}`);
  if (opts.json) return print(data);
  const r = data.request as Json;
  console.log(
    bold(`${r.method} ${r.path}  ${statusColor(r.status)}  ${r.requestId}`),
  );
  const fields: [string, unknown][] = [
    ["time", time(r.ts)],
    ["model", r.model],
    ["upstream", r.upstream],
    ["key", `${r.keyName ?? "-"} (${r.authKind})`],
    ["client", r.client],
    ["stream", r.stream],
    [
      "latency",
      `${ms(r.ms)} · ttft ${ms(r.ttftMs)} · ${r.tokensPerSec ? `${r.tokensPerSec.toFixed(1)} tok/s` : "-"}`,
    ],
    [
      "tokens",
      `in ${num(r.inputTokens)} · out ${num(r.outputTokens)} · cached ${num(r.cachedTokens)} · reasoning ${num(r.reasoningTokens)}`,
    ],
    ["stop", r.stopReason],
    ["error", r.errorType],
    ["tools", r.toolNames],
    ["run", r.runId ? `${r.runId} turn ${r.turn}` : null],
    ["trace", r.traceId],
  ];
  for (const [name, value] of fields) {
    if (value != null && value !== "")
      console.log(`${dim(name.padEnd(9))}${value}`);
  }
  for (const audio of r.audio ?? []) {
    console.log(
      `${dim("audio    ")}${audio.part} ${audio.contentType} ${num(audio.bytes)} bytes → gw audio ${r.requestId} ${audio.part}`,
    );
  }
  if (data.trace?.spans?.length) {
    console.log(`\n${bold("Trace")} ${dim(data.trace.traceId)}`);
    for (const line of spanLines(data.trace.spans)) console.log(line);
  }
  if (data.requestHeaders) {
    console.log(`\n${bold("Request headers")}`);
    for (const [k, v] of Object.entries(data.requestHeaders))
      console.log(`${dim(k)}: ${v}`);
  }
  console.log(`\n${bold("Request body")}\n${clip(pretty(data.requestBody))}`);
  console.log(`\n${bold("Response body")}\n${clip(pretty(data.responseBody))}`);
  if (r.truncated) console.log(dim("\n(bodies were truncated when stored)"));
}

async function runs() {
  const data = await getJson(
    `/api/runs${query({ q: opts.q, key: opts.key, range: opts.range, limit: opts.limit ?? "50" })}`,
  );
  if (opts.json) return print(data);
  const list = data.runs as Json[];
  if (!list.length) return console.log(dim("No runs."));
  table([
    [
      "last",
      "run",
      "turns",
      "steps",
      "tools",
      "tokens in→out",
      "err",
      "client / key",
      "title",
    ].map(dim),
    ...list.map((run) => [
      dim(time(run.lastAt)),
      cyan(run.runId),
      String(run.turns),
      String(run.steps),
      String(run.toolCalls),
      `${num(run.inputTokens)}→${num(run.outputTokens)}`,
      run.errors ? red(String(run.errors)) : "0",
      `${run.client ?? "-"} / ${run.keyName ?? "-"}`,
      (run.name ?? run.title ?? "").replace(/\s+/g, " ").slice(0, 60),
    ]),
  ]);
  console.log(dim(`\n${list.length} runs · gw run <run> for the transcript`));
}

function content(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part: Json) =>
        typeof part === "string"
          ? part
          : (part.text ??
            (part.type ? `[${part.type}]` : JSON.stringify(part))),
      )
      .join("\n");
  }
  return value == null ? "" : JSON.stringify(value);
}

async function run(id: string) {
  const data = await getJson(`/api/runs/${encodeURIComponent(id)}`);
  if (opts.json) return print(data);
  const r = data.run as Json;
  console.log(bold(`${r.runId}  ${r.name ?? r.title ?? ""}`));
  console.log(
    dim(
      `${time(r.startedAt)} → ${time(r.lastAt)} · ${r.turns} turns · ${r.steps} steps · ${r.toolCalls} tool calls · ${r.errors} errors · ${r.client ?? "-"} / ${r.keyName ?? "-"} · ${r.models.join(", ")}`,
    ),
  );
  if (data.parentRunId) console.log(dim(`parent run ${data.parentRunId}`));
  for (const child of data.children ?? [])
    console.log(dim(`child run ${child.runId ?? child}`));
  if (data.system)
    console.log(`\n${bold("System")}\n${clip(content(data.system))}`);
  if (data.tools?.length)
    console.log(
      dim(
        `tools: ${data.tools.map((t: Json) => t.name ?? t.function?.name ?? t).join(", ")}`,
      ),
    );
  for (const step of data.steps as Json[]) {
    console.log(
      `\n${bold(`── turn ${step.turn ?? "?"}`)} ${dim(`${time(step.ts)} · ${step.requestId} · ${step.model} · ${statusColor(step.status)} · ${ms(step.ms)} · ttft ${ms(step.ttftMs)} · ${num(step.inputTokens)}→${num(step.outputTokens)} tok${step.stopReason ? ` · ${step.stopReason}` : ""}${step.errorType ? ` · ${red(step.errorType)}` : ""}`)}`,
    );
    const calls = (list: Json[] | undefined) =>
      (list ?? [])
        .map(
          (c) =>
            `\n  → ${c.name}(${clip(c.arguments)})${c.result != null ? `\n  ← ${clip(c.result)}` : ""}`,
        )
        .join("");
    for (const message of step.input ?? []) {
      const who =
        message.role === "user"
          ? green("user")
          : message.role === "tool"
            ? yellow("tool")
            : dim(message.role);
      if (message.reasoning)
        console.log(
          `${dim(`${message.role} thinking`)}: ${dim(clip(message.reasoning))}`,
        );
      console.log(
        `${who}${message.toolCallId ? dim(` ${message.toolCallId}`) : ""}: ${clip(content(message.content))}${calls(message.toolCalls)}`,
      );
    }
    const out = step.output ?? {};
    if (out.reasoning)
      console.log(`${dim("thinking")}: ${dim(clip(out.reasoning))}`);
    if (out.content || out.toolCalls?.length) {
      console.log(
        `${cyan("assistant")}: ${clip(out.content)}${calls(out.toolCalls)}`,
      );
    }
    if (
      !out.content &&
      !out.reasoning &&
      !out.toolCalls?.length &&
      step.rawResponse
    ) {
      console.log(`${dim("raw")}: ${clip(step.rawResponse)}`);
    }
  }
}

async function traces() {
  const data = await getJson(
    `/api/traces${query({ q: opts.q, service: opts.service, errors: opts.errors, minMs: opts["min-ms"], range: opts.range, limit: opts.limit ?? "50" })}`,
  );
  if (opts.json) return print(data);
  const list = data.traces as Json[];
  if (!list.length) return console.log(dim("No traces."));
  table([
    [
      "start",
      "trace",
      "root",
      "spans",
      "duration",
      "err",
      "services / models",
    ].map(dim),
    ...list.map((t) => [
      dim(time(t.start)),
      t.traceId,
      t.root,
      String(t.spans),
      ms(t.durationMs),
      t.errors ? red(String(t.errors)) : "0",
      [...t.services, ...t.models].join(", "),
    ]),
  ]);
  console.log(
    dim(`\n${list.length} traces · gw trace <trace> for the waterfall`),
  );
}

async function trace(id: string) {
  const data = await getJson(`/api/traces/${encodeURIComponent(id)}`);
  if (opts.json) return print(data);
  console.log(
    bold(`Trace ${data.traceId}`),
    dim(`${ms(data.durationMs)} · ${data.spans.length} spans`),
  );
  for (const line of spanLines(data.spans)) console.log(line);
  if (data.requests?.length) {
    console.log(`\n${bold("Requests")}`);
    for (const r of data.requests) console.log(logRow(r).join("  "));
  }
}

async function stats() {
  const data = await getJson(
    `/api/stats${query({ range: opts.range, model: opts.model })}`,
  );
  if (opts.json) return print(data);
  const s = data.summary as Json;
  console.log(bold(`Gateway stats (${data.range})`));
  const lines: [string, string][] = [
    [
      "requests",
      `${num(s.requests)} · ${(s.successRate * 100).toFixed(1)}% ok · ${num(s.errors)} errors`,
    ],
    [
      "tokens",
      `in ${num(s.inputTokens)} · out ${num(s.outputTokens)} · cached ${num(s.cachedTokens)} · reasoning ${num(s.reasoningTokens)}`,
    ],
    [
      "latency",
      `p50 ${ms(s.p50Ms)} · p95 ${ms(s.p95Ms)} · p99 ${ms(s.p99Ms)} · max ${ms(s.maxMs)}`,
    ],
    [
      "ttft",
      `p50 ${ms(s.p50TtftMs)} · p95 ${ms(s.p95TtftMs)} · p99 ${ms(s.p99TtftMs)}`,
    ],
    [
      "speed",
      `${s.avgTokensPerSec?.toFixed(1) ?? "-"} tok/s avg · p50 ${s.p50TokensPerSec?.toFixed(1) ?? "-"}`,
    ],
    [
      "load",
      `peak ${s.peakConcurrency} concurrent · ${(s.streamRate * 100).toFixed(0)}% streamed · ${num(s.toolCalls)} tool calls`,
    ],
  ];
  for (const [name, value] of lines)
    console.log(`${dim(name.padEnd(9))}${value}`);
  const group = (title: string, rows: Json[] | undefined) => {
    if (!rows?.length) return;
    console.log(`\n${bold(title)}`);
    table(
      rows
        .slice(0, 10)
        .map((row) => [
          String(row.key ?? "-"),
          `${num(row.requests)} req`,
          row.errors ? red(`${num(row.errors)} err`) : "",
          row.p95Ms != null ? `p95 ${ms(row.p95Ms)}` : "",
          row.outputTokens != null ? `${num(row.outputTokens)} out` : "",
        ]),
    );
  };
  group("Models", data.models);
  group("Upstreams", data.upstreams);
  group("Errors", data.errorTypes);
}

async function live() {
  const data = await getJson("/api/live");
  if (opts.json) return print(data);
  for (const target of data.targets as Json[]) {
    const m = target.metrics ?? {};
    const slots = (target.slots ?? []) as Json[];
    const busy = slots.filter((s) => s.processing).length;
    console.log(
      `${bold(`${target.upstream}${target.model ? `/${target.model}` : ""}`)} ${target.ok ? green("up") : red(`down ${target.error ?? ""}`)}`,
    );
    if (!target.ok) continue;
    console.log(
      `  slots ${busy}/${slots.length} busy · processing ${m.requests_processing ?? "-"} · deferred ${m.requests_deferred ?? "-"} · prompt ${m.prompt_tokens_seconds?.toFixed(1) ?? "-"} tok/s · gen ${m.predicted_tokens_seconds?.toFixed(1) ?? "-"} tok/s · kv preemptions ${m.kv_preemptions_total ?? "-"}`,
    );
    for (const slot of slots) {
      const pct = slot.nCtx
        ? Math.round((slot.contextTokens / slot.nCtx) * 100)
        : 0;
      console.log(
        dim(
          `  slot ${slot.id} ${slot.processing ? "busy" : "idle"} ${num(slot.contextTokens)}/${num(slot.nCtx)} ctx (${pct}%)`,
        ),
      );
    }
  }
}

async function audio(id: string, part = "request") {
  const response = await get(
    `/api/logs/${encodeURIComponent(id)}/audio/${encodeURIComponent(part)}`,
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  const type = response.headers.get("content-type") ?? "";
  const subtype = type.startsWith("audio/")
    ? (type.slice(6).split(";")[0] ?? "")
    : "";
  const ext =
    (
      {
        wav: "wav",
        "x-wav": "wav",
        wave: "wav",
        mpeg: "mp3",
        mp3: "mp3",
        ogg: "ogg",
        opus: "opus",
        flac: "flac",
        aac: "aac",
        webm: "webm",
        mp4: "m4a",
        "x-m4a": "m4a",
        pcm: "pcm",
      } as Record<string, string>
    )[subtype] ?? "bin";
  const file = opts.output ?? `${id}-${part}.${ext}`;
  if (file === "-") return process.stdout.write(bytes);
  writeFileSync(file, bytes);
  console.log(`${file} (${type}, ${num(bytes.length)} bytes)`);
}

const AGENT_TOKEN_FILE = join(dirname(TOKEN_FILE), "agent-token");

function agentToken(): string {
  if (process.env.GW_AGENT_TOKEN) return process.env.GW_AGENT_TOKEN.trim();
  try {
    return readFileSync(AGENT_TOKEN_FILE, "utf8").trim();
  } catch {
    return fail(
      `no host key. Set GW_AGENT_TOKEN or run: echo <key> | gw agent login\nCreate it on the Tokens page with "Reports metrics as host" set.`,
    );
  }
}

async function push(key: string, sample: unknown): Promise<Json> {
  const response = await fetch(`${BASE}/api/hosts`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      "user-agent": `gw/${VERSION}`,
    },
    body: JSON.stringify(sample),
  });
  const body = (await response.json().catch(() => ({}))) as Json;
  if (!response.ok) {
    throw new Error(`${response.status} ${body.error?.message ?? ""}`);
  }
  return body;
}

async function agent() {
  const collector = new Collector(VERSION);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  if (opts.once) {
    await sleep(1000);
    const sample = await collector.sample();
    print(sample);
    if (!opts["dry-run"]) {
      const result = await push(agentToken(), sample).catch((e) =>
        fail(`${e}`),
      );
      console.error(`reported as ${result.host}`);
    }
    return;
  }
  const key = agentToken();
  const interval = Math.max(10, Number(opts.interval ?? 30) || 30) * 1000;
  console.error(
    `gw agent ${VERSION}: reporting to ${BASE} every ${interval / 1000}s`,
  );
  let failures = 0;
  for (;;) {
    await sleep(
      failures ? Math.min(interval * 2 ** failures, 300_000) : interval,
    );
    try {
      await push(key, await collector.sample());
      if (failures) console.error("reporting again");
      failures = 0;
    } catch (error) {
      failures = Math.min(failures + 1, 4);
      console.error(`report failed: ${error}`);
      // A revoked or wrong key will not fix itself; exit so systemd shows it.
      if (/^Error: 40[13]/.test(String(error))) process.exit(1);
    }
  }
}

async function agentLogin() {
  const chunks: Buffer[] = [];
  if (process.stdin.isTTY)
    process.stderr.write("Paste a host key, then press Enter: ");
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
    if (process.stdin.isTTY && chunk.includes(10)) break;
  }
  const value = Buffer.concat(chunks).toString("utf8").trim();
  if (!value) fail("no key on stdin");
  const collector = new Collector(VERSION);
  await new Promise((r) => setTimeout(r, 1000));
  const result = await push(value, await collector.sample()).catch((e) =>
    fail(`${e}`),
  );
  mkdirSync(dirname(AGENT_TOKEN_FILE), { recursive: true });
  writeFileSync(AGENT_TOKEN_FILE, `${value}\n`, { mode: 0o600 });
  console.log(`Reporting as ${result.host}; saved to ${AGENT_TOKEN_FILE}`);
}

const pct = (v: number | null | undefined) =>
  v == null ? "-" : `${Math.round(v * 100)}%`;
function bytes(v: number | null | undefined): string {
  if (v == null) return "-";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let n = v;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
}
const deg = (v: number | null | undefined) =>
  v == null ? "-" : `${Math.round(v)}°C`;

async function hosts() {
  const data = await getJson(`/api/hosts${query({ range: opts.range })}`);
  if (opts.json) return print(data);
  if (!data.hosts.length) {
    return console.log(
      dim("No hosts have reported. Run gw agent on a model host."),
    );
  }
  for (const h of data.hosts as Json[]) {
    const s = h.latest as Json;
    const peak = (key: string) =>
      Math.max(
        ...((h.series[key] as Array<number | null>) ?? []).map((v) => v ?? 0),
      );
    console.log(
      `${bold(h.host)} ${h.online ? green("online") : red("offline")} ${dim(`last ${time(s.ts)} · ${s.os ?? ""} · up ${Math.round((s.uptime ?? 0) / 3600)}h`)}`,
    );
    console.log(
      `  cpu ${pct(s.cpu)} of ${s.cores ?? "?"} cores · load ${s.load1?.toFixed(2) ?? "-"} · ${deg(s.cpuTemp)} · peak ${pct(peak("cpuMax"))} (${data.range})`,
    );
    console.log(
      `  ram ${bytes(s.memUsed)} / ${bytes(s.memTotal)} · swap ${bytes(s.swapUsed)} / ${bytes(s.swapTotal)} · peak ${bytes(peak("memUsedMax"))}`,
    );
    for (const g of s.gpus as Json[]) {
      console.log(
        `  gpu ${g.name}: ${pct(g.util)} · vram ${bytes(g.vramUsed)} / ${bytes(g.vramTotal)} · ${deg(g.temp)} · ${g.power != null ? `${Math.round(g.power)}W` : "-"}${g.powerLimit ? ` of ${Math.round(g.powerLimit)}W` : ""}${g.fan != null ? ` · fan ${pct(g.fan)}` : ""}`,
      );
    }
    console.log(
      `  disk ${bytes(s.diskUsed)} / ${bytes(s.diskTotal)} · net ↓${bytes(s.netRx)}/s ↑${bytes(s.netTx)}/s`,
    );
    if (s.procs?.length) {
      console.log(
        dim(
          `  top memory: ${(s.procs as Json[]).map((p) => `${p.name} ${bytes(p.rss)}`).join(", ")}`,
        ),
      );
    }
  }
}

const list = (value: string) =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

function count(flag: string): number | undefined {
  const value = opts[flag as keyof typeof opts];
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0)
    fail(`--${flag} must be a positive whole number`);
  return n;
}

/** Seconds in "30d", "12h", "90m", or "45s". */
function duration(text: string): number {
  const match = /^(\d+)\s*([smhdw])$/.exec(text.trim());
  if (!match)
    return fail(
      `cannot read duration ${text}; use a form such as 30d, 12h, or 90m`,
    );
  const unit = { s: 1, m: 60, h: 3600, d: 86_400, w: 604_800 }[match[2] as "s"];
  return Number(match[1]) * unit;
}

/** Applies the limit flags to a scope; --clear removes fields first. */
function scopeFrom(current: Json | null): Json | null {
  const scope: Json = { ...(current ?? {}) };
  for (const field of opts.clear ? list(opts.clear) : []) delete scope[field];
  if (opts.models) scope.models = list(opts.models);
  if (opts.upstreams) scope.upstreams = list(opts.upstreams);
  if (opts.endpoints) scope.endpoints = list(opts.endpoints);
  if (opts.ips) scope.ips = list(opts.ips);
  if (opts.host) scope.host = opts.host;
  const rpm = count("rpm");
  if (rpm) scope.rpm = rpm;
  const maxOutput = count("max-output");
  if (maxOutput) scope.maxOutputTokens = maxOutput;
  const budgetTokens = count("budget-tokens");
  const budgetRequests = count("budget-requests");
  if (budgetTokens || budgetRequests || opts.period) {
    scope.budget = {
      ...(scope.budget ?? {}),
      ...(budgetTokens ? { tokens: budgetTokens } : {}),
      ...(budgetRequests ? { requests: budgetRequests } : {}),
      period: opts.period ?? scope.budget?.period ?? "month",
    };
  }
  if (opts.observability) scope.observability = true;
  if (opts.admin) scope.admin = true;
  return Object.keys(scope).length ? scope : null;
}

function scopeText(scope: Json | null): string {
  if (!scope) return dim("unrestricted");
  const parts: string[] = [];
  if (scope.admin) parts.push(yellow("admin"));
  if (scope.observability) parts.push(cyan("reads logs"));
  if (scope.host) parts.push(`host ${scope.host}`);
  if (scope.models) parts.push(`models ${scope.models.join(",")}`);
  if (scope.upstreams) parts.push(`upstreams ${scope.upstreams.join(",")}`);
  if (scope.endpoints) parts.push(`endpoints ${scope.endpoints.join(",")}`);
  if (scope.rpm) parts.push(`${scope.rpm} rpm`);
  if (scope.maxOutputTokens) parts.push(`≤${num(scope.maxOutputTokens)} out`);
  if (scope.budget) {
    const b = scope.budget;
    const caps = [
      b.tokens ? `${num(b.tokens)} tok` : "",
      b.requests ? `${num(b.requests)} req` : "",
    ].filter(Boolean);
    parts.push(`${caps.join(" + ")}/${b.period}`);
  }
  if (scope.ips) parts.push(`ips ${scope.ips.join(",")}`);
  return parts.join(" · ") || dim("unrestricted");
}

async function findToken(ref: string): Promise<Json> {
  const tokens = (await getJson("/api/tokens")).tokens as Json[];
  const exact = tokens.find((t) => t.id === ref);
  if (exact) return exact;
  const matches = tokens.filter(
    (t) => t.name === ref || String(t.id).startsWith(ref),
  );
  if (matches.length === 1) return matches[0] as Json;
  if (matches.length === 0) return fail(`no token matches ${ref}`);
  return fail(
    `${ref} matches ${matches.length} tokens; use the id:\n${matches.map((t) => `  ${t.id}  ${t.name}`).join("\n")}`,
  );
}

function expiryText(expiresAt: number | null): string {
  if (!expiresAt) return "never expires";
  return expiresAt < Date.now()
    ? `expired ${time(expiresAt)}`
    : `expires ${time(expiresAt)}`;
}

async function tokens(action: string | undefined, ref: string | undefined) {
  const id = async () =>
    (await findToken(ref ?? fail(`usage: gw tokens ${action} <token>`))).id;
  switch (action) {
    case undefined:
    case "list": {
      const all = (await getJson("/api/tokens")).tokens as Json[];
      if (opts.json) return print(all);
      const shown = opts.all ? all : all.filter((t) => t.status === "active");
      if (!shown.length) return console.log(dim("No active tokens."));
      table(
        shown.map((t) => [
          dim(String(t.id)),
          bold(String(t.name)),
          t.status === "active" ? green("active") : red(String(t.status)),
          t.kind === "short_lived" ? dim("short-lived") : "",
          t.lastUsedAt ? `used ${time(t.lastUsedAt)}` : dim("never used"),
          expiryText(t.expiresAt),
          scopeText(t.scope),
        ]),
      );
      const hidden = all.length - shown.length;
      if (hidden)
        console.log(
          dim(`\n${hidden} revoked or expired; pass --all to list them.`),
        );
      return;
    }
    case "create": {
      const name = ref ?? fail("usage: gw tokens create <name> [limits]");
      const created = await sendJson("POST", "/api/tokens", {
        name,
        scope: scopeFrom(null),
        ...(opts.expires && opts.expires !== "never"
          ? { expiresInSeconds: duration(opts.expires) }
          : {}),
      });
      if (opts.json) return print(created);
      console.log(
        `${green("Created")} ${bold(name)} ${dim(created.tokenInfo.id)}`,
      );
      console.log(
        `  ${scopeText(created.tokenInfo.scope)} · ${expiryText(created.tokenInfo.expiresAt)}`,
      );
      console.log(`\n${created.token}\n`);
      console.log(dim("Copy the key now; the gateway does not show it again."));
      return;
    }
    case "edit": {
      const current = await findToken(
        ref ?? fail("usage: gw tokens edit <token> [changes]"),
      );
      const body: Json = {};
      if (opts.name) body.name = opts.name;
      const scope = scopeFrom(current.scope);
      if (JSON.stringify(scope) !== JSON.stringify(current.scope ?? null))
        body.scope = scope;
      if (opts.expires) {
        body.expiresAt =
          opts.expires === "never"
            ? null
            : Date.now() + duration(opts.expires) * 1000;
      }
      if (!Object.keys(body).length)
        fail(
          "nothing to change; pass --name, limit flags, --clear, or --expires",
        );
      const { token } = await sendJson(
        "PATCH",
        `/api/tokens/${encodeURIComponent(current.id)}`,
        body,
      );
      if (opts.json) return print(token);
      console.log(`${green("Updated")} ${bold(token.name)} ${dim(token.id)}`);
      console.log(
        `  ${scopeText(token.scope)} · ${expiryText(token.expiresAt)}`,
      );
      return;
    }
    case "revoke":
    case "restore": {
      const { token } = await sendJson(
        "PATCH",
        `/api/tokens/${encodeURIComponent(await id())}`,
        {
          revoked: action === "revoke",
        },
      );
      if (opts.json) return print(token);
      return console.log(
        `${action === "revoke" ? red("Revoked") : green("Restored")} ${bold(token.name)} ${dim(token.id)}`,
      );
    }
    case "delete": {
      const tokenId = await id();
      await sendJson("DELETE", `/api/tokens/${encodeURIComponent(tokenId)}`);
      return console.log(`${red("Deleted")} ${dim(tokenId)}`);
    }
    default:
      fail(`unknown tokens action ${action}. Run gw --help.`);
  }
}

async function prices(action: string | undefined, args: string[]) {
  const current = (await getJson("/api/prices")).prices as Json;
  const save = async (next: Json) =>
    (await sendJson("PUT", "/api/prices", { prices: next })).prices as Json;
  const rate = (text: string | undefined, label: string) => {
    const n = Number(text);
    if (text === undefined || !Number.isFinite(n) || n < 0)
      fail(`${label} must be a number of dollars, such as 10 or 0.5`);
    return n;
  };
  let result = current;
  switch (action) {
    case undefined:
    case "list":
      break;
    case "set": {
      const [model, input, output, cached] = args;
      if (!model)
        fail("usage: gw prices set <model> <input> <output> [cached]");
      const inputRate = rate(input, "input");
      result = await save({
        ...current,
        [model]: {
          input: inputRate,
          output: rate(output, "output"),
          cached: cached === undefined ? inputRate : rate(cached, "cached"),
        },
      });
      break;
    }
    case "rm": {
      const model = args[0] ?? fail("usage: gw prices rm <model>");
      if (!(model in current)) fail(`${model} has no price`);
      const { [model]: _removed, ...rest } = current;
      result = await save(rest);
      break;
    }
    default:
      fail(`unknown prices action ${action}. Run gw --help.`);
  }
  if (opts.json) return print(result);
  const used = (
    (await getJson("/api/stats?range=30d&limit=1")).models as Json[]
  ).map((m) => String(m.key));
  const rows = Object.entries(result).map(([model, p]) => [
    bold(model),
    `in $${p.input}`,
    `cached $${p.cached}`,
    `out $${p.output}`,
    dim("per 1M tokens"),
  ]);
  for (const model of used) {
    if (!(model in result) && model !== "null")
      rows.push([model, dim("no price"), "", "", ""]);
  }
  if (!rows.length)
    return console.log(dim("No prices set and no traffic in 30 days."));
  table(rows);
}

async function login() {
  const chunks: Buffer[] = [];
  if (process.stdin.isTTY)
    process.stderr.write(
      "Paste an API key with log access, then press Enter: ",
    );
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
    if (process.stdin.isTTY && chunk.includes(10)) break;
  }
  const value = Buffer.concat(chunks).toString("utf8").trim();
  if (!value) fail("no token on stdin");
  process.env.GW_TOKEN = value;
  await getJson("/api/traces?limit=1");
  mkdirSync(dirname(TOKEN_FILE), { recursive: true });
  writeFileSync(TOKEN_FILE, `${value}\n`, { mode: 0o600 });
  console.log(`Saved to ${TOKEN_FILE}`);
}

async function main() {
  const [command, ...args] = positionals;
  if (opts.version) return console.log(VERSION);
  if (opts.help || !command || command === "help") return console.log(HELP);
  const need = (name: string) =>
    args[0] ?? fail(`usage: gw ${command} <${name}>`);
  switch (command) {
    case "logs":
      return logs();
    case "log":
    case "request":
      return log(need("request-id"));
    case "tail":
      return tail();
    case "runs":
      return runs();
    case "run":
      return run(need("run-id"));
    case "traces":
      return traces();
    case "trace":
      return trace(need("trace-id"));
    case "stats":
      return stats();
    case "live":
      return live();
    case "audio":
      return audio(need("request-id"), args[1]);
    case "api": {
      const path = need("path");
      const body = opts.data === undefined ? undefined : JSON.parse(opts.data);
      return print(
        await sendJson(
          (opts.method ?? (body === undefined ? "GET" : "POST")).toUpperCase(),
          path.startsWith("/") ? path : `/${path}`,
          body,
        ),
      );
    }
    case "tokens":
    case "token":
      return tokens(args[0], args[1]);
    case "prices":
    case "price":
      return prices(args[0], args.slice(1));
    case "login":
      return login();
    case "hosts":
      return hosts();
    case "agent":
      return args[0] === "login" ? agentLogin() : agent();
    case "whoami": {
      await getJson("/api/traces?limit=1");
      const admin = await fetch(`${BASE}/api/prices`, {
        headers: { authorization: `Bearer ${token()}` },
      }).then(
        (r) => r.ok,
        () => false,
      );
      return console.log(
        `${BASE}: token works, can read logs, and ${admin ? "can manage tokens and prices" : "cannot manage tokens or prices (no admin access)"}`,
      );
    }
    default:
      fail(`unknown command ${command}. Run gw --help.`);
  }
}

await main();
