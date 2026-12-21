import { BUDGET_PERIODS, SCOPE_ENDPOINTS } from "./scope";

const errorSchema = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: {
        message: { type: "string" },
        type: { type: "string" },
        code: { type: "string" },
      },
      required: ["message"],
    },
  },
  required: ["error"],
};

const errorResponse = {
  description: "Error response",
  content: {
    "application/json": { schema: { $ref: "#/components/schemas/Error" } },
  },
};

const jsonBody = (schema: unknown) => ({
  required: true,
  content: { "application/json": { schema } },
});

const jsonResponse = (description: string, schema: unknown) => ({
  description,
  content: { "application/json": { schema } },
});

const inferenceSecurity = [{ bearerAuth: [] }, { apiKeyAuth: [] }];

const sessionSecurity = [{ cookieAuth: [] }];
// Read-only observability routes also accept an API key with scope.observability.
const observerSecurity = [...sessionSecurity, ...inferenceSecurity];
// Token and price management also accepts an API key with scope.admin.
const adminSecurity = observerSecurity;

export const openApiSpec = {
  openapi: "3.1.0",
  info: {
    title: "AI Gateway",
    version: "0.1.0",
    description:
      "OpenAI-compatible AI gateway for private llama.cpp and audio upstreams, reached through Cloudflare Workers VPC. Includes native llama.cpp passthrough routes, passkey + password auth, token management, short-lived tokens, and request analytics.",
  },
  servers: [{ url: "/", description: "Current gateway origin" }],
  tags: [
    {
      name: "Inference",
      description: "OpenAI-compatible inference and audio endpoints",
    },
    { name: "Models", description: "Model discovery across upstreams" },
    {
      name: "Native",
      description:
        "Native llama.cpp routes, routed to the default or requested upstream",
    },
    {
      name: "Auth",
      description: "Session, password, and passkey authentication",
    },
    {
      name: "Tokens",
      description: "API token management and short-lived token minting",
    },
    { name: "Analytics", description: "Request logs and usage analytics" },
    {
      name: "Observability",
      description:
        "OpenTelemetry traces, stored audio, and the MCP server for debugging agents",
    },
    { name: "Upstreams", description: "Configured upstream health and models" },
    { name: "System", description: "Gateway health and documentation" },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        description: "API token: Authorization: Bearer gw_...",
      },
      apiKeyAuth: {
        type: "apiKey",
        in: "header",
        name: "x-api-key",
        description: "API token in x-api-key",
      },
      cookieAuth: {
        type: "apiKey",
        in: "cookie",
        name: "gw_session",
        description: "Dashboard session cookie",
      },
    },
    schemas: {
      Error: errorSchema,
      Usage: {
        type: "object",
        properties: {
          prompt_tokens: { type: "integer" },
          completion_tokens: { type: "integer" },
          total_tokens: { type: "integer" },
        },
      },
      Model: {
        type: "object",
        properties: {
          id: { type: "string" },
          object: { type: "string", const: "model" },
          created: { type: "integer" },
          owned_by: { type: "string" },
          upstream: { type: "string" },
        },
        required: ["id", "object", "owned_by", "upstream"],
      },
      ModelList: {
        type: "object",
        properties: {
          object: { type: "string", const: "list" },
          data: {
            type: "array",
            items: { $ref: "#/components/schemas/Model" },
          },
        },
        required: ["object", "data"],
      },
      ChatCompletionRequest: {
        type: "object",
        description:
          "OpenAI-compatible chat completion request. Extra llama.cpp parameters are forwarded untouched.",
        properties: {
          model: {
            type: "string",
            description: "Model ID; routed to the upstream that owns it",
          },
          messages: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          stream: { type: "boolean", default: false },
          temperature: { type: "number" },
          max_tokens: { type: "integer" },
          tools: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
        },
        required: ["messages"],
        additionalProperties: true,
      },
      Token: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          prefix: { type: "string" },
          createdAt: { type: "integer" },
          expiresAt: { type: ["integer", "null"] },
          revokedAt: { type: ["integer", "null"] },
          lastUsedAt: { type: ["integer", "null"] },
          kind: { type: "string" },
          status: { type: "string", enum: ["active", "expired", "revoked"] },
          parentId: {
            type: ["string", "null"],
            description: "Token that minted this short-lived token",
          },
          scope: {
            oneOf: [
              { $ref: "#/components/schemas/TokenScope" },
              { type: "null" },
            ],
          },
          usage: {
            type: "object",
            description:
              "Budget use in the current window, present when the token has a budget. Includes tokens it minted.",
            properties: {
              tokens: { type: "integer" },
              requests: { type: "integer" },
              since: { type: "integer" },
            },
          },
        },
      },
      TokenScope: {
        type: "object",
        description:
          "Limits on an API token; omitted fields are unrestricted. A short-lived token is bound by its own scope and its parent's.",
        properties: {
          models: {
            type: "array",
            items: { type: "string" },
            description: "Model ids or wildcard patterns such as qwen3-*",
          },
          upstreams: { type: "array", items: { type: "string" } },
          endpoints: {
            type: "array",
            items: { type: "string", enum: [...SCOPE_ENDPOINTS] },
          },
          budget: {
            type: "object",
            properties: {
              tokens: { type: "integer", minimum: 1 },
              requests: { type: "integer", minimum: 1 },
              period: {
                type: "string",
                enum: [...BUDGET_PERIODS],
                default: "month",
                description:
                  "Windows start at UTC boundaries; weeks start Monday.",
              },
            },
          },
          rpm: {
            type: "integer",
            minimum: 1,
            description: "Requests per minute",
          },
          maxOutputTokens: {
            type: "integer",
            minimum: 1,
            description:
              "Caps max_tokens, max_completion_tokens, and max_output_tokens",
          },
          ips: {
            type: "array",
            items: { type: "string" },
            description: "Client IPs or IPv4 CIDR ranges",
          },
          host: {
            type: "string",
            pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$",
            description:
              "Lets this key report system metrics (gw agent) as this host with POST /api/hosts.",
          },
          observability: {
            type: "boolean",
            description:
              "Lets this key read logs, runs, traces, stats, live metrics, stored audio, and the /mcp server. Captured prompts and audio are included.",
          },
          admin: {
            type: "boolean",
            description:
              "Lets this key manage API tokens and prices (/api/tokens, /api/prices), as the gw CLI does, and grants observability. Treat it like the owner's password.",
          },
        },
      },
      TokenCreated: {
        type: "object",
        properties: {
          token: { type: "string", description: "Shown once at creation" },
          tokenInfo: { $ref: "#/components/schemas/Token" },
        },
        required: ["token", "tokenInfo"],
      },
      Passkey: {
        type: "object",
        properties: {
          id: { type: "string" },
          credentialId: { type: "string" },
          name: { type: "string" },
          transports: { type: "array", items: { type: "string" } },
          createdAt: { type: "integer" },
          lastUsedAt: { type: ["integer", "null"] },
        },
      },
      User: {
        type: "object",
        properties: {
          id: { type: "string" },
          email: { type: "string", format: "email" },
          createdAt: { type: "integer" },
        },
      },
      StatsSummary: {
        type: "object",
        properties: {
          requests: { type: "integer" },
          errors: { type: "integer" },
          errorRate: { type: "number" },
          inputTokens: { type: "integer" },
          outputTokens: { type: "integer" },
          totalTokens: { type: "integer" },
          avgMs: { type: "number" },
          p50Ms: { type: "number" },
          p95Ms: { type: "number" },
          avgTtftMs: { type: "number" },
          p50TtftMs: { type: "number" },
          p95TtftMs: { type: "number" },
          avgTokensPerSec: { type: "number" },
          requestBytes: { type: "integer" },
          responseBytes: { type: "integer" },
          audioSeconds: { type: "number" },
        },
      },
      Prices: {
        type: "object",
        properties: {
          prices: {
            type: "object",
            description: "USD per million tokens, keyed by model id.",
            additionalProperties: {
              type: "object",
              properties: {
                input: { type: "number" },
                cached: { type: "number" },
                output: { type: "number" },
              },
            },
          },
        },
      },
      StatsResponse: {
        type: "object",
        properties: {
          range: { type: "string" },
          since: { type: "integer" },
          until: { type: "integer" },
          bucketMs: { type: "integer" },
          generatedAt: { type: "integer" },
          summary: { $ref: "#/components/schemas/StatsSummary" },
          series: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          models: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          keys: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          upstreams: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          endpoints: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          statuses: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          recent: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          clients: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          paths: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          stopReasons: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          errorTypes: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          authKinds: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          scatter: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          stacks: {
            type: "object",
            description:
              "Per-bucket requests, tokens, and busy time for the top six models, upstreams, keys, and endpoints, plus other.",
            additionalProperties: true,
          },
          histograms: {
            type: "object",
            description:
              "Latency, TTFT, tokens/sec, input, and output token distributions as {lo, hi, count} bins.",
            additionalProperties: true,
          },
          heatmap: {
            type: "array",
            description: "Requests by local weekday (0 = Sunday) and hour.",
            items: { type: "array", items: { type: "integer" } },
          },
        },
      },
      UpstreamStatus: {
        type: "object",
        properties: {
          name: { type: "string" },
          url: { type: "string" },
          binding: { type: "string" },
          bindingConfigured: { type: "boolean" },
          default: { type: "boolean" },
          audio: { type: "boolean" },
          models: { type: "array", items: { type: "string" } },
          discoveredModels: { type: "array", items: { type: "string" } },
          health: {
            type: "object",
            properties: {
              ok: { type: "boolean" },
              status: { type: "integer" },
              latencyMs: { type: "integer" },
              body: { type: "string" },
              error: { type: "string" },
            },
          },
        },
      },
    },
  },
  security: [],
  paths: {
    "/healthz": {
      get: {
        tags: ["System"],
        summary: "Gateway health",
        responses: {
          "200": jsonResponse("Gateway is up", {
            type: "object",
            properties: {
              ok: { type: "boolean" },
              service: { type: "string" },
              time: { type: "integer" },
            },
          }),
        },
      },
    },
    "/health": {
      get: {
        tags: ["Native", "System"],
        summary: "llama.cpp /health passthrough",
        description:
          "Without a token, returns the cached health of the default upstream ({status: ok|unavailable}). With a token it passes through to the upstream's /health, and ?upstream=<name> selects another upstream.",
        parameters: [
          { name: "upstream", in: "query", schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "Upstream health response" },
          "503": { description: "Upstream is loading or unavailable" },
        },
      },
    },
    "/openapi.json": {
      get: {
        tags: ["System"],
        summary: "OpenAPI 3.1 specification",
        responses: {
          "200": jsonResponse("OpenAPI document", { type: "object" }),
        },
      },
    },
    "/docs": {
      get: {
        tags: ["System"],
        summary: "Scalar API reference",
        responses: { "200": { description: "HTML documentation" } },
      },
    },
    "/v1/models": {
      get: {
        tags: ["Models"],
        summary: "List models across all upstreams",
        security: inferenceSecurity,
        responses: {
          "200": jsonResponse("Model list", {
            $ref: "#/components/schemas/ModelList",
          }),
          "401": errorResponse,
        },
      },
    },
    "/v1/models/{id}": {
      get: {
        tags: ["Models"],
        summary: "Get one model",
        security: inferenceSecurity,
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": jsonResponse("Model", { $ref: "#/components/schemas/Model" }),
          "404": errorResponse,
        },
      },
    },
    "/v1/chat/completions": {
      post: {
        tags: ["Inference"],
        summary: "Chat completions (streaming and non-streaming)",
        security: inferenceSecurity,
        requestBody: jsonBody({
          $ref: "#/components/schemas/ChatCompletionRequest",
        }),
        responses: {
          "200": {
            description: "OpenAI-compatible completion or SSE stream",
            content: {
              "application/json": {
                schema: { type: "object", additionalProperties: true },
              },
              "text/event-stream": { schema: { type: "string" } },
            },
          },
          "401": errorResponse,
          "502": errorResponse,
        },
      },
    },
    "/v1/completions": {
      post: {
        tags: ["Inference"],
        summary: "Text completions (streaming and non-streaming)",
        security: inferenceSecurity,
        requestBody: jsonBody({
          type: "object",
          properties: {
            model: { type: "string" },
            prompt: { type: "string" },
            stream: { type: "boolean" },
          },
          additionalProperties: true,
        }),
        responses: {
          "200": { description: "Completion response or SSE stream" },
          "401": errorResponse,
        },
      },
    },
    "/v1/responses": {
      post: {
        tags: ["Inference"],
        summary: "OpenAI Responses API passthrough",
        security: inferenceSecurity,
        requestBody: jsonBody({
          type: "object",
          properties: {
            model: { type: "string" },
            input: {},
            stream: { type: "boolean" },
          },
          additionalProperties: true,
        }),
        responses: {
          "200": { description: "Responses API result or stream" },
          "401": errorResponse,
        },
      },
    },
    "/v1/embeddings": {
      post: {
        tags: ["Inference"],
        summary: "Embeddings",
        security: inferenceSecurity,
        requestBody: jsonBody({
          type: "object",
          properties: { model: { type: "string" }, input: {} },
          additionalProperties: true,
        }),
        responses: {
          "200": jsonResponse("Embedding response", {
            type: "object",
            additionalProperties: true,
          }),
          "401": errorResponse,
        },
      },
    },
    "/v1/systemone": {
      post: {
        tags: ["Inference"],
        summary: "llama.cpp systemone (decision models)",
        description:
          "Passes a llama.cpp router /v1/systemone request to the upstream that serves `model`. Audio and images go in `files` as data URLs.",
        security: inferenceSecurity,
        requestBody: jsonBody({
          type: "object",
          required: ["model"],
          properties: { model: { type: "string" }, files: { type: "array" } },
          additionalProperties: true,
        }),
        responses: {
          "200": jsonResponse("Decision response", {
            type: "object",
            additionalProperties: true,
          }),
          "401": errorResponse,
        },
      },
    },
    "/v1/audio/transcriptions": {
      post: {
        tags: ["Inference"],
        summary: "Speech-to-text transcription",
        description:
          "Forwards multipart audio to the upstream matching the model (or the audio fallback upstream).",
        security: inferenceSecurity,
        requestBody: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: {
                type: "object",
                properties: {
                  file: { type: "string", format: "binary" },
                  model: { type: "string" },
                  language: { type: "string" },
                  response_format: { type: "string" },
                  prompt: { type: "string" },
                },
                required: ["file"],
              },
            },
          },
        },
        responses: {
          "200": jsonResponse("Transcription", {
            type: "object",
            additionalProperties: true,
          }),
          "401": errorResponse,
        },
      },
    },
    "/v1/audio/translations": {
      post: {
        tags: ["Inference"],
        summary: "Speech translation",
        security: inferenceSecurity,
        requestBody: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: {
                type: "object",
                properties: {
                  file: { type: "string", format: "binary" },
                  model: { type: "string" },
                },
                required: ["file"],
              },
            },
          },
        },
        responses: {
          "200": jsonResponse("Translation", {
            type: "object",
            additionalProperties: true,
          }),
          "401": errorResponse,
        },
      },
    },
    "/v1/audio/speech": {
      post: {
        tags: ["Inference"],
        summary: "Text-to-speech",
        security: inferenceSecurity,
        requestBody: jsonBody({
          type: "object",
          properties: {
            model: { type: "string" },
            input: { type: "string" },
            voice: { type: "string" },
            response_format: { type: "string" },
          },
          required: ["input"],
          additionalProperties: true,
        }),
        responses: {
          "200": {
            description: "Audio bytes",
            content: {
              "audio/mpeg": { schema: { type: "string", format: "binary" } },
              "audio/wav": { schema: { type: "string", format: "binary" } },
            },
          },
          "401": errorResponse,
        },
      },
    },
    "/props": {
      get: {
        tags: ["Native"],
        summary: "llama.cpp /props",
        security: inferenceSecurity,
        parameters: [
          { name: "upstream", in: "query", schema: { type: "string" } },
        ],
        responses: {
          "200": jsonResponse("Server properties", { type: "object" }),
          "401": errorResponse,
        },
      },
    },
    "/slots": {
      get: {
        tags: ["Native"],
        summary: "llama.cpp /slots",
        security: inferenceSecurity,
        parameters: [
          { name: "upstream", in: "query", schema: { type: "string" } },
        ],
        responses: {
          "200": jsonResponse("Slots", {
            type: "array",
            items: { type: "object" },
          }),
          "401": errorResponse,
        },
      },
    },
    "/v1/stream": {
      get: {
        tags: ["Native"],
        summary: "llama.cpp stream replay",
        description:
          "Replays a streamed chat completion from a byte offset. Send X-Conversation-Id on the chat request, or use the X-Conversation-Id the response returns. Use model or upstream to reach the host that served it.",
        security: inferenceSecurity,
        parameters: [
          {
            name: "conv_id",
            in: "query",
            required: true,
            schema: { type: "string" },
          },
          { name: "from", in: "query", schema: { type: "integer" } },
          { name: "model", in: "query", schema: { type: "string" } },
          { name: "upstream", in: "query", schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "Server-sent events from the byte offset" },
          "401": errorResponse,
          "404": errorResponse,
        },
      },
      delete: {
        tags: ["Native"],
        summary: "Stop a replayable stream",
        security: inferenceSecurity,
        parameters: [
          {
            name: "conv_id",
            in: "query",
            required: true,
            schema: { type: "string" },
          },
          { name: "model", in: "query", schema: { type: "string" } },
          { name: "upstream", in: "query", schema: { type: "string" } },
        ],
        responses: {
          "204": { description: "Stopped" },
          "401": errorResponse,
        },
      },
    },
    "/slots/{id}": {
      get: {
        tags: ["Native"],
        summary: "Inspect a llama.cpp slot",
        security: inferenceSecurity,
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "integer" },
          },
        ],
        responses: {
          "200": jsonResponse("Slot", { type: "object" }),
          "401": errorResponse,
        },
      },
      post: {
        tags: ["Native"],
        summary: "Modify a llama.cpp slot (save/restore/erase)",
        security: inferenceSecurity,
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "integer" },
          },
        ],
        requestBody: jsonBody({ type: "object", additionalProperties: true }),
        responses: {
          "200": jsonResponse("Slot action result", { type: "object" }),
          "401": errorResponse,
        },
      },
    },
    "/metrics": {
      get: {
        tags: ["Native"],
        summary: "llama.cpp Prometheus metrics",
        security: inferenceSecurity,
        responses: {
          "200": { description: "Prometheus text metrics" },
          "401": errorResponse,
        },
      },
    },
    "/tokenize": {
      post: {
        tags: ["Native"],
        summary: "llama.cpp /tokenize",
        security: inferenceSecurity,
        requestBody: jsonBody({
          type: "object",
          properties: { content: { type: "string" } },
          additionalProperties: true,
        }),
        responses: {
          "200": jsonResponse("Token list", { type: "object" }),
          "401": errorResponse,
        },
      },
    },
    "/detokenize": {
      post: {
        tags: ["Native"],
        summary: "llama.cpp /detokenize",
        security: inferenceSecurity,
        requestBody: jsonBody({
          type: "object",
          properties: { tokens: { type: "array", items: { type: "integer" } } },
          additionalProperties: true,
        }),
        responses: {
          "200": jsonResponse("Detokenized text", { type: "object" }),
          "401": errorResponse,
        },
      },
    },
    "/embedding": {
      post: {
        tags: ["Native"],
        summary: "llama.cpp /embedding",
        security: inferenceSecurity,
        requestBody: jsonBody({ type: "object", additionalProperties: true }),
        responses: {
          "200": jsonResponse("Embedding", { type: "object" }),
          "401": errorResponse,
        },
      },
    },
    "/completion": {
      post: {
        tags: ["Native"],
        summary: "llama.cpp /completion",
        security: inferenceSecurity,
        requestBody: jsonBody({ type: "object", additionalProperties: true }),
        responses: {
          "200": { description: "Completion or stream" },
          "401": errorResponse,
        },
      },
    },
    "/infill": {
      post: {
        tags: ["Native"],
        summary: "llama.cpp /infill",
        security: inferenceSecurity,
        requestBody: jsonBody({ type: "object", additionalProperties: true }),
        responses: {
          "200": jsonResponse("Infill result", { type: "object" }),
          "401": errorResponse,
        },
      },
    },
    "/rerank": {
      post: {
        tags: ["Native"],
        summary: "llama.cpp /rerank",
        security: inferenceSecurity,
        requestBody: jsonBody({ type: "object", additionalProperties: true }),
        responses: {
          "200": jsonResponse("Rerank result", { type: "object" }),
          "401": errorResponse,
        },
      },
    },
    "/embeddings": {
      post: {
        tags: ["Native"],
        summary: "llama.cpp /embeddings",
        security: inferenceSecurity,
        requestBody: jsonBody({ type: "object", additionalProperties: true }),
        responses: {
          "200": jsonResponse("Embeddings", {
            type: "object",
            additionalProperties: true,
          }),
          "401": errorResponse,
        },
      },
    },
    "/inference": {
      post: {
        tags: ["Native"],
        summary: "whisper.cpp /inference passthrough",
        description:
          "Multipart audio inference for whisper.cpp servers; routed to the default upstream or ?upstream=<name>.",
        security: inferenceSecurity,
        requestBody: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: {
                type: "object",
                properties: {
                  file: { type: "string", format: "binary" },
                  model: { type: "string" },
                },
                required: ["file"],
              },
            },
          },
        },
        responses: {
          "200": jsonResponse("Inference result", {
            type: "object",
            additionalProperties: true,
          }),
          "401": errorResponse,
        },
      },
    },
    "/load": {
      post: {
        tags: ["Native"],
        summary: "whisper.cpp /load passthrough",
        security: inferenceSecurity,
        requestBody: jsonBody({ type: "object", additionalProperties: true }),
        responses: {
          "200": jsonResponse("Load result", {
            type: "object",
            additionalProperties: true,
          }),
          "401": errorResponse,
        },
      },
    },
    "/upstreams/{name}/{path}": {
      get: {
        tags: ["Native"],
        summary: "Native passthrough to a named upstream",
        description:
          "Forwards any GET path to the named upstream (for example /upstreams/rx550/health).",
        security: inferenceSecurity,
        parameters: [
          {
            name: "name",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
          {
            name: "path",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": { description: "Upstream response" },
          "401": errorResponse,
          "404": errorResponse,
        },
      },
      post: {
        tags: ["Native"],
        summary: "Native POST passthrough to a named upstream",
        security: inferenceSecurity,
        parameters: [
          {
            name: "name",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
          {
            name: "path",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        requestBody: jsonBody({ type: "object", additionalProperties: true }),
        responses: {
          "200": { description: "Upstream response" },
          "401": errorResponse,
          "404": errorResponse,
        },
      },
    },
    "/api/auth/status": {
      get: {
        tags: ["Auth"],
        summary: "Auth state and first-run setup check",
        responses: {
          "200": jsonResponse("Status", {
            type: "object",
            properties: {
              needsSetup: { type: "boolean" },
              authenticated: { type: "boolean" },
              user: { $ref: "#/components/schemas/User" },
            },
          }),
        },
      },
    },
    "/api/auth/setup": {
      post: {
        tags: ["Auth"],
        summary: "Create the first account",
        description: "Only allowed while no users exist.",
        requestBody: jsonBody({
          type: "object",
          properties: {
            email: { type: "string", format: "email" },
            password: { type: "string", minLength: 8 },
          },
          required: ["email", "password"],
        }),
        responses: {
          "201": jsonResponse("Account created and signed in", {
            type: "object",
            properties: { user: { $ref: "#/components/schemas/User" } },
          }),
          "409": errorResponse,
        },
      },
    },
    "/api/auth/login": {
      post: {
        tags: ["Auth"],
        summary: "Email and password login",
        requestBody: jsonBody({
          type: "object",
          properties: {
            email: { type: "string" },
            password: { type: "string" },
          },
          required: ["email", "password"],
        }),
        responses: {
          "200": jsonResponse("Signed in", {
            type: "object",
            properties: { user: { $ref: "#/components/schemas/User" } },
          }),
          "401": errorResponse,
          "429": errorResponse,
        },
      },
    },
    "/api/auth/logout": {
      post: {
        tags: ["Auth"],
        summary: "Sign out",
        security: sessionSecurity,
        responses: { "204": { description: "Signed out" } },
      },
    },
    "/api/auth/me": {
      get: {
        tags: ["Auth"],
        summary: "Current user",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Current user", {
            type: "object",
            properties: { user: { $ref: "#/components/schemas/User" } },
          }),
          "401": errorResponse,
        },
      },
    },
    "/api/auth/password": {
      post: {
        tags: ["Auth"],
        summary: "Change password",
        security: sessionSecurity,
        requestBody: jsonBody({
          type: "object",
          properties: {
            currentPassword: { type: "string" },
            newPassword: { type: "string", minLength: 8 },
          },
          required: ["currentPassword", "newPassword"],
        }),
        responses: {
          "200": jsonResponse("Password changed", { type: "object" }),
          "400": errorResponse,
          "401": errorResponse,
        },
      },
    },
    "/api/auth/passkeys": {
      get: {
        tags: ["Auth"],
        summary: "List registered passkeys",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Passkeys", {
            type: "object",
            properties: {
              passkeys: {
                type: "array",
                items: { $ref: "#/components/schemas/Passkey" },
              },
            },
          }),
          "401": errorResponse,
        },
      },
    },
    "/api/auth/passkeys/register/options": {
      post: {
        tags: ["Auth"],
        summary: "Begin passkey registration",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("WebAuthn registration options", {
            type: "object",
            properties: {
              challengeId: { type: "string" },
              options: { type: "object" },
            },
          }),
          "401": errorResponse,
        },
      },
    },
    "/api/auth/passkeys/register/verify": {
      post: {
        tags: ["Auth"],
        summary: "Finish passkey registration",
        security: sessionSecurity,
        requestBody: jsonBody({
          type: "object",
          properties: {
            challengeId: { type: "string" },
            response: { type: "object" },
            name: { type: "string" },
          },
          required: ["challengeId", "response"],
        }),
        responses: {
          "201": jsonResponse("Registered passkey", {
            type: "object",
            properties: { passkey: { $ref: "#/components/schemas/Passkey" } },
          }),
          "400": errorResponse,
        },
      },
    },
    "/api/auth/passkeys/login/options": {
      post: {
        tags: ["Auth"],
        summary: "Begin passkey login",
        requestBody: jsonBody({
          type: "object",
          properties: { email: { type: "string" } },
        }),
        responses: {
          "200": jsonResponse("WebAuthn authentication options", {
            type: "object",
            properties: {
              challengeId: { type: "string" },
              options: { type: "object" },
            },
          }),
        },
      },
    },
    "/api/auth/passkeys/login/verify": {
      post: {
        tags: ["Auth"],
        summary: "Finish passkey login",
        requestBody: jsonBody({
          type: "object",
          properties: {
            challengeId: { type: "string" },
            response: { type: "object" },
          },
          required: ["challengeId", "response"],
        }),
        responses: {
          "200": jsonResponse("Signed in", {
            type: "object",
            properties: { user: { $ref: "#/components/schemas/User" } },
          }),
          "401": errorResponse,
        },
      },
    },
    "/api/auth/passkeys/{id}": {
      delete: {
        tags: ["Auth"],
        summary: "Delete a passkey",
        security: sessionSecurity,
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: { "204": { description: "Deleted" }, "401": errorResponse },
      },
    },
    "/api/tokens": {
      get: {
        tags: ["Tokens"],
        summary: "List API tokens",
        security: adminSecurity,
        responses: {
          "200": jsonResponse("Tokens", {
            type: "object",
            properties: {
              tokens: {
                type: "array",
                items: { $ref: "#/components/schemas/Token" },
              },
            },
          }),
          "401": errorResponse,
        },
      },
      post: {
        tags: ["Tokens"],
        summary: "Create an API token",
        security: adminSecurity,
        requestBody: jsonBody({
          type: "object",
          properties: {
            name: { type: "string" },
            expiresInSeconds: {
              type: ["integer", "null"],
              description: "Omit or null for no expiry",
            },
            scope: { $ref: "#/components/schemas/TokenScope" },
          },
          required: ["name"],
        }),
        responses: {
          "201": jsonResponse("Created token (secret shown once)", {
            $ref: "#/components/schemas/TokenCreated",
          }),
          "400": errorResponse,
        },
      },
    },
    "/api/tokens/{id}": {
      patch: {
        tags: ["Tokens"],
        summary: "Rename, revoke, rescope, or change the expiry of a token",
        security: adminSecurity,
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        requestBody: jsonBody({
          type: "object",
          properties: {
            name: { type: "string" },
            revoked: { type: "boolean" },
            scope: {
              oneOf: [
                { $ref: "#/components/schemas/TokenScope" },
                { type: "null" },
              ],
              description: "Replaces the whole scope; null removes every limit",
            },
            expiresAt: {
              type: ["integer", "null"],
              description: "Expiry in ms since the epoch; null never expires",
            },
          },
        }),
        responses: {
          "200": jsonResponse("Updated token", {
            type: "object",
            properties: { token: { $ref: "#/components/schemas/Token" } },
          }),
          "404": errorResponse,
        },
      },
      delete: {
        tags: ["Tokens"],
        summary: "Delete a token",
        security: adminSecurity,
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: { "204": { description: "Deleted" }, "404": errorResponse },
      },
    },
    "/api/tokens/short-lived": {
      post: {
        tags: ["Tokens"],
        summary: "Mint a short-lived token",
        description:
          "Authenticate with a dashboard session or an existing standard API token. The minted token expires after ttlSeconds (default 3600, capped by MAX_SHORT_LIVED_TTL_SECONDS). Short-lived tokens cannot mint further tokens.",
        security: [{ cookieAuth: [] }, ...inferenceSecurity],
        requestBody: jsonBody({
          type: "object",
          properties: {
            name: { type: "string" },
            ttlSeconds: { type: "integer", minimum: 30, default: 3600 },
            scope: {
              $ref: "#/components/schemas/TokenScope",
              description:
                "Further limits; the parent token's scope still applies",
            },
          },
        }),
        responses: {
          "201": jsonResponse("Short-lived token", {
            type: "object",
            properties: {
              token: { type: "string" },
              expiresAt: { type: "integer" },
              tokenInfo: { $ref: "#/components/schemas/Token" },
            },
          }),
          "401": errorResponse,
        },
      },
    },
    "/api/stats": {
      get: {
        tags: ["Analytics"],
        summary: "Usage and request analytics",
        security: observerSecurity,
        parameters: [
          {
            name: "range",
            in: "query",
            schema: {
              type: "string",
              enum: ["1h", "24h", "7d", "30d", "all"],
              default: "24h",
            },
          },
          {
            name: "tz",
            in: "query",
            description:
              "Browser timezone offset in minutes (Date#getTimezoneOffset) for the heatmap.",
            schema: { type: "integer", default: 0 },
          },
          { name: "keyId", in: "query", schema: { type: "string" } },
          { name: "model", in: "query", schema: { type: "string" } },
          {
            name: "limit",
            in: "query",
            schema: { type: "integer", minimum: 1, maximum: 200, default: 50 },
          },
        ],
        responses: {
          "200": jsonResponse("Analytics", {
            $ref: "#/components/schemas/StatsResponse",
          }),
          "401": errorResponse,
        },
      },
      delete: {
        tags: ["Analytics"],
        summary: "Delete all recorded request analytics",
        security: sessionSecurity,
        responses: {
          "200": jsonResponse("Rows removed", {
            type: "object",
            properties: { removed: { type: "integer" } },
          }),
          "401": errorResponse,
        },
      },
    },
    "/api/live": {
      get: {
        tags: ["Upstreams"],
        summary: "Live llama.cpp metrics and slot state from every host",
        description:
          "Parsed llamacpp:* counters from /metrics and per-slot context use from /slots, per upstream and loaded router model. Unloaded router models are listed but not woken.",
        security: observerSecurity,
        responses: {
          "200": jsonResponse("Live metrics", { type: "object" }),
          "401": errorResponse,
        },
      },
    },
    "/api/prices": {
      get: {
        tags: ["Analytics"],
        summary: "Per-model prices used for the cost equivalent",
        security: adminSecurity,
        responses: {
          "200": jsonResponse("Prices", {
            $ref: "#/components/schemas/Prices",
          }),
          "401": errorResponse,
        },
      },
      put: {
        tags: ["Analytics"],
        summary: "Replace per-model prices (USD per million tokens)",
        security: adminSecurity,
        requestBody: jsonBody({ $ref: "#/components/schemas/Prices" }),
        responses: {
          "200": jsonResponse("Prices", {
            $ref: "#/components/schemas/Prices",
          }),
          "400": errorResponse,
          "401": errorResponse,
        },
      },
    },
    "/api/logs": {
      get: {
        tags: ["Analytics"],
        summary: "Filtered request log with a volume series",
        security: observerSecurity,
        parameters: [
          {
            name: "range",
            in: "query",
            schema: {
              type: "string",
              enum: ["1h", "24h", "7d", "30d", "all"],
              default: "24h",
            },
          },
          {
            name: "q",
            in: "query",
            description:
              "Matches request ID, model, path, upstream, token name, client, or error type.",
            schema: { type: "string" },
          },
          {
            name: "status",
            in: "query",
            description: "2xx, 4xx, 5xx, error, or an exact status code.",
            schema: { type: "string" },
          },
          {
            name: "model",
            in: "query",
            description: "Exact model.",
            schema: { type: "string" },
          },
          {
            name: "upstream",
            in: "query",
            description: "Exact upstream name.",
            schema: { type: "string" },
          },
          {
            name: "key",
            in: "query",
            description: "Exact token name.",
            schema: { type: "string" },
          },
          {
            name: "endpoint",
            in: "query",
            description: "Exact endpoint kind.",
            schema: { type: "string" },
          },
          {
            name: "stream",
            in: "query",
            description: "true or false.",
            schema: { type: "string" },
          },
          { name: "minMs", in: "query", schema: { type: "integer" } },
          {
            name: "limit",
            in: "query",
            schema: {
              type: "integer",
              minimum: 1,
              maximum: 1000,
              default: 200,
            },
          },
        ],
        responses: {
          "200": jsonResponse("Matching requests", {
            type: "object",
            additionalProperties: true,
          }),
          "401": errorResponse,
        },
      },
    },
    "/api/logs/{requestId}": {
      get: {
        tags: ["Analytics"],
        summary: "One request's metadata and captured headers and bodies",
        security: observerSecurity,
        parameters: [
          {
            name: "requestId",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": jsonResponse("Captured request", {
            type: "object",
            properties: {
              request: { type: "object", additionalProperties: true },
              requestHeaders: {
                type: ["object", "null"],
                additionalProperties: { type: "string" },
              },
              requestBody: { type: ["string", "null"] },
              responseBody: { type: ["string", "null"] },
            },
          }),
          "401": errorResponse,
          "404": errorResponse,
        },
      },
    },
    "/api/runs": {
      get: {
        tags: ["Analytics"],
        summary: "Agent runs with any request in the range",
        description:
          "Chat and Responses requests group into runs by x-agent-run-id, an agent's session header (Claude Code, OpenCode, Codex, pi), prompt_cache_key, or else a hash of the system prompt and first user message.",
        security: observerSecurity,
        parameters: [
          {
            name: "range",
            in: "query",
            schema: {
              type: "string",
              enum: ["1h", "24h", "7d", "30d", "all"],
              default: "24h",
            },
          },
          {
            name: "q",
            in: "query",
            description:
              "Matches run ID, session, name, first message, model, client, or token name.",
            schema: { type: "string" },
          },
          {
            name: "key",
            in: "query",
            description: "Exact token name.",
            schema: { type: "string" },
          },
          {
            name: "limit",
            in: "query",
            schema: {
              type: "integer",
              minimum: 1,
              maximum: 1000,
              default: 200,
            },
          },
        ],
        responses: {
          "200": jsonResponse("Runs, summary, and series", {
            type: "object",
            additionalProperties: true,
          }),
          "401": errorResponse,
        },
      },
    },
    "/api/runs/{runId}": {
      get: {
        tags: ["Analytics"],
        summary:
          "One run: steps with new input, reasoning, output, and tool calls with results",
        security: observerSecurity,
        parameters: [
          {
            name: "runId",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": jsonResponse("Run transcript", {
            type: "object",
            additionalProperties: true,
          }),
          "401": errorResponse,
          "404": errorResponse,
        },
      },
    },
    "/api/traces": {
      get: {
        tags: ["Observability"],
        summary: "Traces with any span in the range, newest first",
        security: observerSecurity,
        parameters: [
          {
            name: "range",
            in: "query",
            schema: {
              type: "string",
              enum: ["1h", "24h", "7d", "30d", "all"],
              default: "24h",
            },
          },
          {
            name: "q",
            in: "query",
            description:
              "Matches span names, attributes, trace ID, or request ID.",
            schema: { type: "string" },
          },
          { name: "service", in: "query", schema: { type: "string" } },
          {
            name: "errors",
            in: "query",
            description: "true for traces with an error span.",
            schema: { type: "string" },
          },
          { name: "minMs", in: "query", schema: { type: "integer" } },
          {
            name: "limit",
            in: "query",
            schema: {
              type: "integer",
              minimum: 1,
              maximum: 1000,
              default: 200,
            },
          },
        ],
        responses: {
          "200": jsonResponse("Trace summaries", {
            type: "object",
            additionalProperties: true,
          }),
          "401": errorResponse,
          "403": errorResponse,
        },
      },
    },
    "/api/traces/{id}": {
      get: {
        tags: ["Observability"],
        summary: "One trace's spans and requests, by trace ID or request ID",
        security: observerSecurity,
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": jsonResponse("Trace", {
            type: "object",
            additionalProperties: true,
          }),
          "401": errorResponse,
          "403": errorResponse,
          "404": errorResponse,
        },
      },
    },
    "/api/logs/{requestId}/audio/{part}": {
      get: {
        tags: ["Observability"],
        summary: "Download audio stored with a request (kept 180 days)",
        security: observerSecurity,
        parameters: [
          {
            name: "requestId",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
          {
            name: "part",
            in: "path",
            required: true,
            description:
              "request, response, or request-N when a request held several clips",
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": {
            description: "Audio bytes",
            content: {
              "audio/*": { schema: { type: "string", format: "binary" } },
            },
          },
          "401": errorResponse,
          "403": errorResponse,
          "404": errorResponse,
        },
      },
    },
    "/v1/audio/transcriptions/stream": {
      get: {
        tags: ["Inference"],
        summary: "Live transcription over a WebSocket",
        description:
          'Upgrade to a WebSocket and send binary frames of 16-bit little-endian PCM, 16 kHz mono (or set sample_rate), then a text frame {"type":"end"}. The server sends JSON frames: ready, partial {segment, text} as the hypothesis grows, final {segment, text} when a pause ends a segment, and done {text, usage} before closing. Browsers authenticate with the subprotocols ["gw-stt", "gw-key.<API key>"]; other clients can send Authorization. Without model, the realtime speech host\'s model is used.',
        security: inferenceSecurity,
        parameters: [
          { name: "model", in: "query", schema: { type: "string" } },
          {
            name: "sample_rate",
            in: "query",
            schema: { type: "integer", default: 16000 },
          },
        ],
        responses: {
          "101": { description: "Switching to WebSocket" },
          "400": errorResponse,
          "401": errorResponse,
          "403": errorResponse,
          "426": errorResponse,
        },
      },
    },
    "/v1/traces": {
      post: {
        tags: ["Observability"],
        summary: "Ingest OTLP/HTTP JSON spans from a client",
        description:
          "Send traceparent on gateway requests and export your spans here; they join the gateway's spans in one trace. JSON encoding only, up to 8 MB.",
        security: inferenceSecurity,
        requestBody: jsonBody({ type: "object", additionalProperties: true }),
        responses: {
          "200": jsonResponse("Accepted", { type: "object" }),
          "401": errorResponse,
          "415": errorResponse,
        },
      },
    },
    "/mcp": {
      post: {
        tags: ["Observability"],
        summary:
          "MCP server (Streamable HTTP, JSON responses) for debugging agents",
        description:
          "Tools: search_logs, get_request, list_runs, get_run, list_traces, get_trace, get_stats, get_live_metrics, get_host_metrics, get_audio. Needs a key with scope.observability.",
        security: inferenceSecurity,
        requestBody: jsonBody({ type: "object", additionalProperties: true }),
        responses: {
          "200": jsonResponse("JSON-RPC response", { type: "object" }),
          "202": { description: "Notification accepted" },
          "401": errorResponse,
          "403": errorResponse,
        },
      },
    },
    "/api/hosts": {
      get: {
        tags: ["Observability"],
        summary:
          "System metrics per host: latest sample and averaged/peak series",
        security: observerSecurity,
        parameters: [
          {
            name: "range",
            in: "query",
            schema: {
              type: "string",
              enum: ["1h", "24h", "7d", "30d"],
              default: "1h",
            },
          },
          { name: "host", in: "query", schema: { type: "string" } },
        ],
        responses: {
          "200": jsonResponse("Hosts", {
            type: "object",
            additionalProperties: true,
          }),
          "401": errorResponse,
          "403": errorResponse,
        },
      },
      post: {
        tags: ["Observability"],
        summary: "Report one system metrics sample (gw agent)",
        description:
          "Needs a key whose scope.host names the reporting machine. Samples closer than 10 seconds apart are dropped (stored: false). Kept 30 days.",
        security: inferenceSecurity,
        requestBody: jsonBody({
          type: "object",
          properties: {
            cpu: { type: "number", description: "0–1" },
            load1: { type: "number" },
            cores: { type: "integer" },
            cpuTemp: { type: "number", description: "°C" },
            memUsed: { type: "number" },
            memTotal: { type: "number" },
            swapUsed: { type: "number" },
            swapTotal: { type: "number" },
            diskUsed: { type: "number" },
            diskTotal: { type: "number" },
            netRx: { type: "number", description: "bytes/s" },
            netTx: { type: "number", description: "bytes/s" },
            uptime: { type: "number" },
            os: { type: "string" },
            gpus: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  util: { type: "number" },
                  vramUsed: { type: "number" },
                  vramTotal: { type: "number" },
                  temp: { type: "number" },
                  power: { type: "number" },
                  powerLimit: { type: "number" },
                  fan: { type: "number" },
                },
              },
            },
            procs: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  rss: { type: "number" },
                },
              },
            },
          },
        }),
        responses: {
          "200": jsonResponse("Accepted", {
            type: "object",
            properties: {
              host: { type: "string" },
              stored: { type: "boolean" },
            },
          }),
          "401": errorResponse,
          "403": errorResponse,
        },
      },
    },
    "/api/upstreams": {
      get: {
        tags: ["Upstreams"],
        summary: "Upstream health and models",
        security: observerSecurity,
        responses: {
          "200": jsonResponse("Upstreams", {
            type: "object",
            properties: {
              upstreams: {
                type: "array",
                items: { $ref: "#/components/schemas/UpstreamStatus" },
              },
            },
          }),
          "401": errorResponse,
        },
      },
    },
  },
};
