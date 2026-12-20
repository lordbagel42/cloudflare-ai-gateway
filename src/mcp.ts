// MCP server (Streamable HTTP with plain JSON responses) for debugging agents.
// Every tool is a GET on the gateway's own read API, dispatched with the
// caller's credentials, so the observability grant is checked in one place.

type Args = Record<string, unknown>;
type Call = (path: string) => Promise<Response>;

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26"];
const AUDIO_INLINE_LIMIT = 512_000;

const range = {
  type: "string",
  enum: ["1h", "24h", "7d", "30d", "all"],
  description: "Time window, default 24h",
};
const limit = { type: "integer", minimum: 1, maximum: 1000 };
const id = (description: string) => ({
  type: "object",
  properties: { id: { type: "string", description } },
  required: ["id"],
});

const TOOLS = [
  {
    name: "search_logs",
    description:
      "Search the request log, newest first. Each row has requestId, traceId, runId, model, upstream, status, errorType, latency, ttft, tokens, tokens/sec, client, and token name.",
    inputSchema: {
      type: "object",
      properties: {
        q: {
          type: "string",
          description:
            "Matches request ID, model, path, upstream, token name, client, or error type",
        },
        status: {
          type: "string",
          description: "2xx, 4xx, 5xx, error, or an exact code",
        },
        model: { type: "string" },
        upstream: { type: "string" },
        key: { type: "string", description: "Token name" },
        endpoint: { type: "string" },
        minMs: { type: "integer" },
        range,
        limit: { ...limit, default: 50 },
      },
    },
  },
  {
    name: "get_request",
    description:
      "One request: metadata, request headers, full request and response bodies, stored audio parts, and its trace.",
    inputSchema: id("Request ID such as req_..."),
  },
  {
    name: "list_runs",
    description:
      "Agent runs (conversations grouped across requests), newest first, with turn counts, tokens, errors, and first message.",
    inputSchema: {
      type: "object",
      properties: {
        q: {
          type: "string",
          description:
            "Matches run ID, session, name, first message, model, client, or token name",
        },
        key: { type: "string", description: "Token name" },
        range,
        limit: { ...limit, default: 50 },
      },
    },
  },
  {
    name: "get_run",
    description:
      "One run's transcript: each step's new input, reasoning, output, tool calls with results, timings, and request IDs.",
    inputSchema: id("Run ID"),
  },
  {
    name: "list_traces",
    description:
      "OpenTelemetry traces, newest first. Includes client spans exported to /v1/traces.",
    inputSchema: {
      type: "object",
      properties: {
        q: {
          type: "string",
          description:
            "Matches span names, attributes, trace ID, or request ID",
        },
        service: { type: "string" },
        errors: { type: "boolean", description: "Only traces with errors" },
        minMs: { type: "integer" },
        range,
        limit: { ...limit, default: 50 },
      },
    },
  },
  {
    name: "get_trace",
    description:
      "One trace's spans (with attributes, events, and status) and the requests in it.",
    inputSchema: id("Trace ID or request ID"),
  },
  {
    name: "get_stats",
    description:
      "Aggregate analytics: requests, errors, tokens, latency and TTFT percentiles, throughput, per model, upstream, token, and client.",
    inputSchema: {
      type: "object",
      properties: { range, model: { type: "string" } },
    },
  },
  {
    name: "get_live_metrics",
    description:
      "Live llama.cpp state per host and model: busy slots, KV cache use, queue, tokens/sec, and per-slot context.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_host_metrics",
    description:
      "System metrics per model machine from gw agent: CPU, RAM, swap, each GPU's utilization, VRAM, temperature, power, disk, network, and the biggest processes, now and as a time series (averages and peaks). Use it to check for VRAM exhaustion, thermal throttling, or swapping around a slow or failed request.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Only this host, e.g. legion" },
        range: { type: "string", enum: ["1h", "24h", "7d", "30d"] },
      },
    },
  },
  {
    name: "get_audio",
    description:
      "Audio stored with a request. Returns the audio itself when under 500 KB, otherwise its download path.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Request ID" },
        part: {
          type: "string",
          description:
            "request, response, or request-N when a request held several clips (see get_request audio)",
        },
      },
      required: ["id", "part"],
    },
  },
] as const;

function query(args: Args, names: string[]): string {
  const params = new URLSearchParams();
  for (const name of names) {
    const value = args[name];
    if (value !== undefined && value !== null && value !== "") {
      params.set(name, String(value));
    }
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

function segment(args: Args, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || !value) {
    throw new ToolError(`${name} is required`);
  }
  return encodeURIComponent(value);
}

class ToolError extends Error {}

function withLimit(args: Args): Args {
  return { limit: 50, ...args };
}

function toolPath(name: string, args: Args): string {
  switch (name) {
    case "search_logs":
      return `/api/logs${query(withLimit(args), ["q", "status", "model", "upstream", "key", "endpoint", "minMs", "range", "limit"])}`;
    case "get_request":
      return `/api/logs/${segment(args, "id")}`;
    case "list_runs":
      return `/api/runs${query(withLimit(args), ["q", "key", "range", "limit"])}`;
    case "get_run":
      return `/api/runs/${segment(args, "id")}`;
    case "list_traces":
      return `/api/traces${query(withLimit(args), ["q", "service", "errors", "minMs", "range", "limit"])}`;
    case "get_trace":
      return `/api/traces/${segment(args, "id")}`;
    case "get_stats":
      return `/api/stats${query(args, ["range", "model"])}`;
    case "get_live_metrics":
      return "/api/live";
    case "get_host_metrics":
      return `/api/hosts${query(args, ["host", "range"])}`;
    case "get_audio":
      return `/api/logs/${segment(args, "id")}/audio/${segment(args, "part")}`;
    default:
      throw new ToolError(`Unknown tool ${name}`);
  }
}

function base64(bytes: Uint8Array): string {
  const native = (bytes as unknown as { toBase64?: () => string }).toBase64;
  if (native) return native.call(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function callTool(call: Call, name: string, args: Args) {
  const path = toolPath(name, args);
  const response = await call(path);
  const type = response.headers.get("content-type") ?? "";
  if (!response.ok) {
    return {
      content: [
        { type: "text", text: `${response.status}: ${await response.text()}` },
      ],
      isError: true,
    };
  }
  if (name === "get_audio") {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > AUDIO_INLINE_LIMIT) {
      return {
        content: [
          {
            type: "text",
            text: `Audio is ${bytes.length} bytes, too large to inline. Download GET ${path} with the same API key.`,
          },
        ],
      };
    }
    return {
      content: [
        { type: "audio", data: base64(bytes), mimeType: type || "audio/wav" },
      ],
    };
  }
  return { content: [{ type: "text", text: await response.text() }] };
}

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Args;
}

async function handleMessage(call: Call, message: RpcMessage) {
  const { id, method, params = {} } = message;
  const result = (value: unknown) => ({ jsonrpc: "2.0", id, result: value });
  const error = (code: number, text: string) => ({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message: text },
  });
  switch (method) {
    case "initialize":
      return result({
        protocolVersion: PROTOCOL_VERSIONS.includes(
          String(params.protocolVersion),
        )
          ? params.protocolVersion
          : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "ai-gateway-observability", version: "1.0.0" },
        instructions:
          "Debug requests through the ai.raygen.dev gateway. Start from a run, request ID, or trace ID; search_logs and list_runs find them by text. get_run gives the conversation, get_request the raw bodies, get_trace the timing.",
      });
    case "ping":
      return result({});
    case "tools/list":
      return result({ tools: TOOLS });
    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      const args =
        params.arguments && typeof params.arguments === "object"
          ? (params.arguments as Args)
          : {};
      try {
        return result(await callTool(call, name, args));
      } catch (err) {
        if (err instanceof ToolError) return error(-32602, err.message);
        throw err;
      }
    }
    default:
      return error(-32601, `Method not found: ${method}`);
  }
}

/** Answers one MCP POST body (a message or a batch). */
export async function handleMcp(body: unknown, call: Call): Promise<Response> {
  const messages = (Array.isArray(body) ? body : [body]) as RpcMessage[];
  const replies = [];
  for (const message of messages) {
    // Notifications (no id) get no reply.
    if (message?.id === undefined) continue;
    replies.push(await handleMessage(call, message));
  }
  if (replies.length === 0) return new Response(null, { status: 202 });
  return new Response(
    JSON.stringify(Array.isArray(body) ? replies : replies[0]),
    { headers: { "content-type": "application/json" } },
  );
}
