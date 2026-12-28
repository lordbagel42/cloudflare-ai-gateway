# cloudflare-ai-gateway

A fast, private AI gateway on Cloudflare Workers at `ai.raygen.dev`. It fronts
llama.cpp and audio model servers running on your own machines (the old laptop
and the RX 550 box) without exposing them to the public internet. Model hosts
only make outbound Cloudflare Tunnel connections; the Worker reaches them
through Workers VPC service bindings.

Built with Elysia 2 (AOT-compiled routes), a SvelteKit dashboard, Scalar
OpenAPI docs, Neon Postgres through Hyperdrive, R2, and Workers Analytics
Engine.

```diagram
┌──────────────┐  Bearer token   ┌─────────────────────────────┐
│ SDK / curl / │ ──────────────▶ │  ai.raygen.dev (Worker)     │
│ web UI       │ ◀────────────── │  Elysia 2 + Svelte UI       │
└──────────────┘   SSE / JSON    │  Postgres: users, tokens,   │
                                 │  analytics, runs, traces    │
                                 │  R2: captured bodies, audio │
                                 └──────────────┬──────────────┘
                                                │ Workers VPC binding
                                                │ (private, no public DNS)
                                  ┌─────────────▼─────────────┐
                                  │  Cloudflare Tunnel        │
                                  │  (outbound cloudflared)   │
                                  └──────┬─────────────┬──────┘
                          ┌──────────────▼──┐   ┌──────▼───────────────┐
                          │ laptop llama.cpp│   │ RX 550 decision +    │
                          │ :8080           │   │ audio model servers  │
                          └─────────────────┘   └──────────────────────┘
```

## Features

- **OpenAI-compatible API**: `/v1/chat/completions` (streaming and JSON),
  `/v1/completions`, `/v1/responses`, `/v1/embeddings`, `/v1/models`,
  `/v1/models/{id}`, `/v1/audio/transcriptions`, `/v1/audio/translations`, and
  `/v1/audio/speech`.
- **Native llama.cpp and whisper.cpp passthrough**: `/health`, `/props`,
  `/slots`, `/slots/{id}`, `/metrics`, `/tokenize`, `/detokenize`, `/embedding`,
  `/embeddings`, `/completion`, `/infill`, `/rerank`, `/inference`, `/load`,
  and arbitrary `/upstreams/{name}/{path}`. Use `?upstream=<name>` or
  `x-gateway-upstream` to pick an upstream.
- **Multiple private upstreams**: laptop, RX 550 decision model, and any number
  of RX 550 audio servers. Model IDs route by configured patterns (`*`
  wildcards) or live `/v1/models` discovery; unknown models fall back to the
  default upstream, and audio requests fall back to the first `audio: true`
  upstream.
- **Auth**: email/password (PBKDF2-SHA256, 100k iterations, the Workers maximum) and passkeys
  (WebAuthn) with a signed-in session cookie. The first-run setup flow creates
  the single owner account and requires the `SETUP_TOKEN` secret, so nobody
  can claim a fresh deployment before you do.
- **Token control UI**: create/rename/revoke/delete API tokens, inspect last
  use and expiry, and mint short-lived tokens (`kind: "short_lived"`) from the
  dashboard or API.
- **Short-lived token API**: `POST /api/tokens/short-lived` accepts a dashboard
  session or any active standard API token. Short-lived tokens cannot mint
  further tokens and are capped by `MAX_SHORT_LIVED_TTL_SECONDS` (default 86400).
  A token minted by another token never outlives it and stops working as soon
  as that parent is revoked, expires, or is deleted.
- **Analytics and capture**: every request's metadata (status, latency, TTFT,
  tokens, tokens/sec, cached tokens, audio seconds, upstream, model, token,
  endpoint, errors) plus its full request headers (minus credentials),
  request body, and response body, in Postgres and R2. Workers Analytics
  Engine and console logs get metadata only.
- **Agent Runs**: chat and Responses requests are grouped into agent sessions
  with every step's new messages, reasoning, output, tool calls with arguments
  and results, timing, and tokens. See [Agent Runs](#agent-runs).
- **Scalar API reference**: `/docs` with the OpenAPI 3.1 spec at
  `/openapi.json`.
- **Speed**: Elysia 2 routes are AOT-compiled at build time with the
  `workerd` target, SSE streams pass through without buffering, JSON responses
  are parsed once for metering, and health/model discovery/stat aggregates use
  in-memory caches.

## Local development

Requires Node 22+, Bun (for the Elysia AOT build plugin), and pnpm.

```sh
pnpm install
cp .dev.vars.example .dev.vars
# Point UPSTREAMS in .dev.vars at local llama.cpp servers (or the mock below).
neon env pull   # writes the Neon branch's DATABASE_URL_UNPOOLED to .env.local
pnpm dev
```

`pnpm dev` builds the SvelteKit UI, builds the Worker with Elysia's AOT plugin
(`dist/worker.js`), and starts `wrangler dev` on `http://localhost:8787`
through `scripts/dev.ts`, which points the local Hyperdrive binding at the
Neon branch in `.env.local`. Without `.env.local` it uses the
`localConnectionString` in `wrangler.jsonc`, a local Postgres such as
`docker run -p 5432:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=ai_gateway postgres:17`.
R2 and Analytics Engine use local state. The tables are created on first use. Tests run against an
in-process Postgres (PGlite), so they need no container.

A mock upstream that implements the llama.cpp, whisper, and TTS endpoints is in
`.amp/in/orb-backup/mock-upstream.mjs` (not committed):

```sh
MOCK_NAME=laptop MOCK_PORT=8090 bun .amp/in/orb-backup/mock-upstream.mjs &
MOCK_NAME=rx550  MOCK_PORT=8091 bun .amp/in/orb-backup/mock-upstream.mjs &
```

Use `.dev.vars` for local overrides:

```sh
UPSTREAMS=[{"name":"laptop","url":"http://127.0.0.1:8090","default":true},{"name":"rx550","url":"http://127.0.0.1:8091","audio":true}]
RP_ID=localhost
RP_ORIGIN=http://localhost:8787
```

Checks: `pnpm check` runs Biome, `tsc --noEmit`, `svelte-check`, and Vitest.

## Production setup

### 1. Storage

Users, passkeys, sessions, tokens, request metadata, runs, traces, and host
metrics live in a Neon Postgres database, reached through Hyperdrive. The
Worker creates its tables on first use. Captured request and response bodies
are too big for Neon's free 1 GB, so they go to the R2 bucket
`ai-gateway-audio` with the audio, one object per request.

The Neon project is `quiet-dust-64484474` (`ai-gateway`, branch `production`),
linked in `.neon` and declared in `neon.ts`. The Hyperdrive config
`ai-gateway-neon` connects to its direct URL with caching off, so a revoked
token stops working at once. To recreate it:

```sh
neon env pull && . ./.env.local
pnpm exec wrangler hyperdrive create ai-gateway-neon --caching-disabled \
  --connection-string "$DATABASE_URL_UNPOOLED"
```

#### Moving off the Durable Objects

Before Postgres, everything lived in the `AuthStore` and `StatsStore` SQLite
Durable Objects. They stay deployed until their data is copied:

```sh
openssl rand -hex 32 | tee /dev/stderr | pnpm exec wrangler secret put IMPORT_TOKEN
# Repeat with each returned cursor until it is null.
curl -X POST -H "x-import-token: $IMPORT_TOKEN" \
  "https://ai.raygen.dev/api/admin/import?cursor="
pnpm exec wrangler secret delete IMPORT_TOKEN
```

The import copies users, passkeys, sessions, tokens, prices, requests, spans,
and host samples into Postgres, and captured bodies into R2. It skips rows it
already copied, so it is safe to repeat. After it finishes, delete the
Durable Object classes and `src/legacy.ts` in a release whose `migrations`
entry lists them under `deleted_classes`.

### Current deployment

| Host                                        | Address              | VPC service                                             | Binding         | Serves                                                                                           |
| ------------------------------------------- | -------------------- | ------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------ |
| Tower RX 550 (LXC 223, llama.cpp router)    | `192.168.0.223:8080` | `rx550-llama` `01a29099-2a74-70c3-816a-228eaaa849b0`    | `RX550_VPC`     | `julia-1`, `d1-omni-600m` (`/v1/systemone`), `qwen3-tts-0.6b` (`/v1/audio/speech`)               |
| Tower LXC 223, streaming speech-to-text     | `192.168.0.223:8090` | `rx550-stt` `01a292d4-8095-7151-8e33-86b6cfdbe8c4`      | `RX550_STT_VPC` | `kroko-asr-en-streaming` (`/v1/audio/transcriptions`, live at `/v1/audio/transcriptions/stream`) |
| LEGION (`local-glimmer.service`, llama.cpp) | `127.0.0.1:8001`     | `legion-glimmer` `01a290be-0ccf-7ab2-8e8a-06255dd8f40d` | `LEGION_VPC`    | `muse-glimmer-1.5-30b-uncensored`                                                                |

`rx550-llama` rides the existing `optiplex` tunnel
(`a94c53ea-06e2-47ec-bfba-77bb0a5db5a6`), whose connector already runs on the
LAN; the Worker can reach only `192.168.0.223:8080` through it.
`legion-glimmer` rides the `laptop` tunnel
(`bbb4b7b2-db53-4f19-adb9-3ecd866a481c`), whose connector runs on LEGION, so
Glimmer stays bound to loopback and is not reachable from the LAN. Neither host
has a public hostname. To add another host, create a VPC service for it, add its
binding and an `UPSTREAMS` entry, and redeploy.

### 2. Private tunnels and Workers VPC services

Keep `llama-server`, `whisper-server`, and any TTS server bound to localhost or
the LAN. Do not port-forward them or create public DNS records for them.

1. Create a Cloudflare Tunnel in the Workers VPC dashboard (or with the
   Cloudflare CLI) and install `cloudflared` on a machine that can reach the
   model hosts. `cloudflared` only needs outbound connectivity.
2. Create one VPC Service per host and port. For example:

```sh
# Laptop llama.cpp on port 8080 (tunnel and llama-server on the same machine)
pnpm exec wrangler vpc service create llama-laptop \
  --type http --tunnel-id <TUNNEL_ID> --hostname 127.0.0.1 --http-port 8080

# RX 550 decision model on port 8080
pnpm exec wrangler vpc service create rx550-decision \
  --type http --tunnel-id <TUNNEL_ID> --hostname 192.168.0.50 --http-port 8080

# RX 550 whisper.cpp server on port 8081
pnpm exec wrangler vpc service create rx550-whisper \
  --type http --tunnel-id <TUNNEL_ID> --hostname 192.168.0.50 --http-port 8081

# RX 550 TTS server on port 8082 (OpenAI-compatible /v1/audio/speech)
pnpm exec wrangler vpc service create rx550-tts \
  --type http --tunnel-id <TUNNEL_ID> --hostname 192.168.0.50 --http-port 8082
```

3. Bind the services to the Worker in `wrangler.jsonc`:

```jsonc
"vpc_services": [
  { "binding": "LLAMA_VPC", "service_id": "<llama-laptop-service-id>", "remote": true },
  { "binding": "RX550_VPC", "service_id": "<rx550-decision-service-id>", "remote": true },
  { "binding": "RX550_WHISPER_VPC", "service_id": "<rx550-whisper-service-id>", "remote": true },
  { "binding": "RX550_TTS_VPC", "service_id": "<rx550-tts-service-id>", "remote": true }
]
```

`remote: true` lets local `wrangler dev` use the deployed VPC bindings too.

### 3. Configure upstreams

`UPSTREAMS` in `wrangler.jsonc` is a JSON array. Each entry has:

| Field     | Meaning                                                                         |
| --------- | ------------------------------------------------------------------------------- |
| `name`    | Upstream id used in `/upstreams/<name>/...` and `?upstream=`                    |
| `url`     | Absolute base URL; with a VPC binding only the path and `Host`/SNI come from it |
| `binding` | Workers VPC binding name (e.g. `RX550_VPC`); omit only for direct local URLs    |
| `default` | Default route for models that do not match; first upstream defaults if none set |
| `audio`   | Preferred fallback for audio endpoints when the model is unknown                |
| `models`  | Optional model ID patterns (`*` wildcards), checked before live discovery       |
| `headers` | Optional extra request headers for the upstream                                 |

Example with the laptop, RX 550 decision model, and separate RX 550 audio
servers:

```json
[
  {
    "name": "laptop",
    "url": "http://llama-laptop:8080",
    "binding": "LLAMA_VPC",
    "default": true
  },
  {
    "name": "rx550",
    "url": "http://rx550-decision:8080",
    "binding": "RX550_VPC",
    "models": ["decision-*"]
  },
  {
    "name": "rx550-whisper",
    "url": "http://rx550-whisper:8081",
    "binding": "RX550_WHISPER_VPC",
    "models": ["whisper-*"],
    "audio": true
  },
  {
    "name": "rx550-tts",
    "url": "http://rx550-tts:8082",
    "binding": "RX550_TTS_VPC",
    "models": ["kokoro-*"],
    "audio": true
  }
]
```

Routing rules:

1. `?upstream=<name>` or `x-gateway-upstream: <name>` wins.
2. A model matching a configured `models` pattern (or discovered via the
   upstream's `/v1/models`) selects that upstream.
3. Audio requests with an unmatched model go to the first `audio: true` upstream.
4. Otherwise requests go to the default upstream.

If a single llama.cpp server on the RX 550 serves both decision and audio
models, configure just that one upstream with `"audio": true`. Separate servers
(decision LLM, whisper.cpp, TTS) get separate entries and VPC services as above.

### 4. Run the model servers privately

Example commands (adjust model paths, ports, and GPU flags):

```sh
# Old laptop: llama.cpp
llama-server -m ~/models/qwen3-4b-instruct.gguf --host 127.0.0.1 --port 8080

# RX 550: decision model (Vulkan)
llama-server -m ~/models/decision-1.5b.gguf --host 192.168.0.50 --port 8080 --device Vulkan0 -ngl 99

# RX 550: whisper.cpp (speech-to-text)
whisper-server -m ~/models/ggml-large-v3-turbo.bin --host 192.168.0.50 --port 8081

# RX 550: TTS server exposing OpenAI-compatible /v1/audio/speech
# e.g. a Kokoro/llama.cpp TTS server on port 8082
```

Keep the hosts firewalled so only the LAN / tunnel machine can reach these
ports. The gateway reaches them over the private tunnel; nothing is published
to public DNS.

### 5. Deploy

```sh
pnpm exec wrangler login   # or use CLOUDFLARE_API_KEY + CLOUDFLARE_EMAIL
openssl rand -base64 32 | pnpm exec wrangler secret put SETUP_TOKEN
pnpm deploy
```

Keep the `SETUP_TOKEN` value; first-run setup asks for it. Setup is disabled
while the secret is unset.

`pnpm deploy` builds the SvelteKit UI and the AOT-compiled Worker bundle, then
runs `wrangler deploy`. The custom domain route `ai.raygen.dev` requires the
`raygen.dev` zone to be in the same Cloudflare account.

Optional vars:

- `RP_ID` / `RP_ORIGIN`: pin WebAuthn relying party (defaults to request
  hostname/origin).
- `MAX_SHORT_LIVED_TTL_SECONDS`: cap short-lived token lifetime (default 86400).

### 6. First run

Open `https://ai.raygen.dev`:

1. Create the owner account with email, password, and the `SETUP_TOKEN` value.
2. Go to **Settings → Account** and add a passkey (Touch ID, Windows Hello, or
   a security key). Passkeys work alongside the password for sign-in.
3. Go to **Settings → API keys** to create API keys or mint short-lived keys,
   and **Settings → Pricing** to set each model's price per million tokens.
4. **Overview** shows requests, tokens, cost, latency, TTFT, tokens/sec,
   upstream health, and live slots. **Settings → Upstreams** shows each
   upstream's private transport, health response, and discovered models.
   **Settings → CLI and API** has the base URL, the gw install command, and the
   MCP URL.
5. `/docs` serves the Scalar API reference and `/openapi.json` the OpenAPI 3.1
   spec.

## API examples

Authenticate with `Authorization: Bearer <token>` or `x-api-key: <token>`.

```sh copy Copy curl
# List models across all upstreams
curl https://ai.raygen.dev/v1/models \
  -H "authorization: Bearer $GATEWAY_TOKEN"

# Chat completion (JSON)
curl https://ai.raygen.dev/v1/chat/completions \
  -H "authorization: Bearer $GATEWAY_TOKEN" \
  -H "content-type: application/json" \
  -d '{"model":"qwen3-4b-instruct","messages":[{"role":"user","content":"hi"}]}'

# Streaming SSE
curl -N https://ai.raygen.dev/v1/chat/completions \
  -H "authorization: Bearer $GATEWAY_TOKEN" \
  -H "content-type: application/json" \
  -d '{"model":"qwen3-4b-instruct","stream":true,"messages":[{"role":"user","content":"hi"}]}'

# RX 550 decision model
curl https://ai.raygen.dev/v1/chat/completions \
  -H "authorization: Bearer $GATEWAY_TOKEN" \
  -H "content-type: application/json" \
  -d '{"model":"decision-1.5b","messages":[{"role":"user","content":"classify this"}]}'

# Audio transcription (routed by model); add -F stream=true for SSE deltas
curl https://ai.raygen.dev/v1/audio/transcriptions \
  -H "authorization: Bearer $GATEWAY_TOKEN" \
  -F model=kroko-asr-en-streaming -F file=@sample.wav

# Live transcription: WebSocket, send 16 kHz PCM16 frames then {"type":"end"};
# receive partial / final / done JSON frames (browsers: subprotocols
# ["gw-stt", "gw-key.<key>"]). The audio frames pass straight through to the
# speech host, so a long session costs the Worker no CPU per frame.
websocat -H "authorization: Bearer $GATEWAY_TOKEN" \
  wss://ai.raygen.dev/v1/audio/transcriptions/stream

# Audio speech
curl https://ai.raygen.dev/v1/audio/speech \
  -H "authorization: Bearer $GATEWAY_TOKEN" \
  -H "content-type: application/json" \
  -d '{"model":"kokoro-82m","input":"hello world"}' -o speech.wav

# Native llama.cpp routes
curl https://ai.raygen.dev/health
curl https://ai.raygen.dev/props -H "authorization: Bearer $GATEWAY_TOKEN"
curl "https://ai.raygen.dev/slots?upstream=rx550" -H "authorization: Bearer $GATEWAY_TOKEN"
curl https://ai.raygen.dev/upstreams/rx550/health -H "authorization: Bearer $GATEWAY_TOKEN"
curl https://ai.raygen.dev/upstreams/rx550-whisper/inference \
  -H "authorization: Bearer $GATEWAY_TOKEN" -F file=@sample.wav

# Mint a short-lived token from a standard API token
curl https://ai.raygen.dev/api/tokens/short-lived \
  -H "authorization: Bearer $GATEWAY_TOKEN" \
  -H "content-type: application/json" \
  -d '{"name":"ephemeral-worker","ttlSeconds":3600}'
```

Chat requests forward `X-Conversation-Id` to the model host, and the host's
`X-Conversation-Id` reply header comes back. llama.cpp uses that ID to buffer a
stream: `GET /v1/stream?conv_id=<id>&from=<bytes>&model=<model>` resumes it
after a dropped connection, and `DELETE /v1/stream?conv_id=<id>&model=<model>`
stops it.

`/health` is unauthenticated and proxies the default upstream's llama.cpp
health check (`?upstream=<name>` selects another upstream). Every other
inference and native route requires an API token.

## Analytics and capture

Each proxied request records its metadata: request id, token id/name, upstream,
method, path, endpoint kind, model, client label, stream flag, status, error
type, stop reason, latency, TTFT, input/output/total/cached tokens, tokens/sec,
request/response bytes, audio seconds, auth kind, tool calls, and agent run.
It also captures the request headers (without `authorization`, `cookie`,
`x-api-key`, `proxy-authorization`, or `x-setup-token`), the request body, and
the response body (the raw SSE stream for streamed responses). Audio uploads
keep their form fields and a description of each file in the body; the audio
itself (uploads, raw `audio/*` bodies, `input_audio` parts, and audio
responses) goes to the R2 bucket `ai-gateway-audio`, which deletes objects
after 180 days. Each captured body is cut at 3M characters. Requests the
gateway refuses (bad key, scope, budget, rate) are logged too, with the
refusal as their error type.

Records go to:

- Postgres backing `/api/stats`, `/api/logs`, `/api/runs`, `/api/traces`,
  and the dashboard. Request metadata is kept 180 days and trace spans 30
  days. Each dashboard view is one SQL query that aggregates in the
  database, so the Worker stays within its CPU limit.
- R2 for captured headers and bodies (`bodies/{requestId}`, 180 days).
  `GET /api/logs/{requestId}` returns one request's captured headers and
  bodies.
- Workers Analytics Engine dataset `ai_gateway_requests` (index: token id;
  blobs: token name, upstream, method, path, endpoint kind, model, client,
  error, auth kind; doubles: status, ms, ttft, input/output/total tokens,
  tokens/sec, request/response bytes, audio seconds).
- Structured JSON console logs (`event: "request"`).

Put `[hidden]` anywhere in a chat or Responses prompt, or prefix its reasoning
effort with `hidden-` (for example `hidden-high`), to hide the thread. The
gateway removes `[hidden]` and the `hidden-` prefix before forwarding but keeps
nothing for that run: no console line, Analytics Engine point, Postgres row or span,
captured body, or audio. It also deletes what was already stored for the run,
and remembers only a SHA-256 hash of the run key so later turns stay hidden.
Hiding a parent session also hides its subagent sessions; hiding a subagent
leaves its parent and siblings alone. Console lines and Analytics Engine points
already emitted for earlier turns cannot be recalled.

## Agent Runs

The Agent Runs tab works like Vercel's Agent Runs: a run is one agent session,
listed with its trigger message, client, token, steps, turns, tool calls,
tokens, and duration. A run's page shows a timeline of its model calls and the
tool and client time between them, the system prompt, the tools offered, and
each step's new input, reasoning, reply, and tool calls with their arguments
and results. Subagent sessions link to their parent.

Chat and Responses requests join a run by the first session ID found:

1. `x-agent-run-id` (set it yourself; `x-agent-run-name` names the run and
   `x-agent-run-parent-id` links a subagent)
2. Claude Code's `x-claude-code-session-id` (subagents add
   `x-claude-code-agent-id`)
3. OpenCode's `x-opencode-session-id`, Codex's `thread-id` or `session-id`,
   pi's `session_id`, or a generic `x-session-id` / `x-session-affinity`
4. the request body's `prompt_cache_key`

Requests with none of these group by a hash of their system prompt and first
user message. Such a run continues while the conversation keeps growing and
has not been idle for 30 minutes, so rerunning the same prompt starts a new
run. `GET /api/runs` lists runs and `GET /api/runs/{runId}` returns one run's
transcript.

## Observability: traces, gw CLI, and MCP

Every proxied request is an OpenTelemetry trace with spans for `auth`,
`route`, `scope.check`, `upstream.request` (until the host's response
headers), and `upstream.response` (generation), under a root span carrying
gen_ai attributes and a `first_token` event. Responses carry
`x-gateway-trace-id` and `traceparent`. A client that sends its own
`traceparent` joins the trace, and spans it exports to `POST /v1/traces`
(OTLP/HTTP JSON, any API key) show up in the same waterfall on the Traces page.

Logs, runs, traces, stats, live metrics, and stored audio are readable by a
dashboard session or by an API key with **Reads logs** (scope
`"observability": true`) for tools and agents. A key with **Admin** (scope
`"admin": true`) can also manage API keys and prices through `/api/tokens` and
`/api/prices`, as the dashboard does; treat it like the owner's password:

```bash
curl -fsSL https://ai.raygen.dev/install.sh | sh   # installs gw to ~/.local/bin (Node 18+)
echo "$KEY" | gw login                             # or export GW_TOKEN
gw runs -q "why did it stall" --range 7d
gw run <run-id>          # the conversation, with reasoning and tool calls
gw log <request-id>      # bodies, headers, trace, stored audio
gw trace <trace-id>      # span waterfall
gw audio <request-id> request -o turn.wav
gw tail --status error

# with an admin key
gw tokens                                        # keys, limits, and access
gw tokens create laptop --models 'muse-*' --rpm 60 --expires 30d
gw tokens edit laptop --clear rpm --observability
gw tokens revoke laptop
gw prices set muse-glimmer-1.5-30b-uncensored 10 50   # $ per 1M input, output
```

Cost on the dashboard, in logs, and in agent runs uses these prices, and
saving new prices reprices past traffic.

Each model host also runs `gw agent`, which pushes CPU, RAM, swap, GPU
utilization, VRAM, temperature and power (nvidia-smi or amdgpu sysfs), disk,
network, and the biggest processes every 30 seconds to `POST /api/hosts`, using
a key whose scope names the host (`"host": "legion"`). The Hosts page, `gw
hosts`, and the MCP `get_host_metrics` tool read it back (30-day retention).
Run it as a service:

```ini
# ~/.config/systemd/user/gw-agent.service  (then: systemctl --user enable --now gw-agent; loginctl enable-linger)
[Unit]
Description=gw agent: report system metrics to ai.raygen.dev
After=network-online.target

[Service]
ExecStart=%h/.local/bin/gw agent
Restart=always
RestartSec=30

[Install]
WantedBy=default.target
```

The same reads are an MCP server at `POST /mcp` (Streamable HTTP, JSON
responses, `Authorization: Bearer <key>`). `skills/gateway-observability`
teaches an agent the debugging workflow.

## Repository layout

```
src/
  worker.ts       Worker entry: request context, CORS preflight, legacy Durable Objects
  app.ts          Elysia 2 route definitions (built with AOT plugin)
  auth.ts         password, sessions, tokens, rate limiting
  passkeys.ts     WebAuthn registration and authentication
  proxy.ts        OpenAI/native/audio forwarding, stream metering, capture
  runs.ts         agent run grouping, run list, and transcript rebuild
  trace.ts        per-request spans and OTLP JSON parsing
  traces.ts       span storage and trace queries
  audio.ts        audio extraction and R2 storage
  hosts.ts        host system metrics storage and series
  mcp.ts          MCP server over the read API
  upstreams.ts    VPC fetch, model discovery/routing, health probes
  analytics.ts    usage/TTFT/audio extraction and record writing
  stats.ts        request schema, SQL aggregation, captured bodies in R2
  store.ts        recording, budgets, rate limits, prices, retention
  db.ts           auth schema and queries (users, passkeys, sessions, tokens)
  pg.ts           Postgres client through Hyperdrive, schema creation
  legacy.ts       one-time import from the old Durable Objects
  env.ts          Env and UPSTREAMS parsing
  openapi.ts      OpenAPI 3.1 spec
  docs.ts         Scalar HTML page
  crypto.ts/http.ts/context.ts
web/              SvelteKit dashboard (static build to web/build)
cli/gw.ts         gw CLI and host agent (cli/agent.ts), bundled to web/build/gw.mjs, and install.sh
skills/           Amp skill for debugging with gw
scripts/build-worker.ts  Bun + Elysia AOT build for workerd
scripts/build-cli.ts     Bun build of the gw CLI
tests/            Vitest unit tests
wrangler.jsonc    Worker, assets, Hyperdrive, R2, Analytics Engine, VPC bindings
```

## Notes

- Workers VPC is in beta and free on all Workers plans; VPC service bindings
  enforce the target host/port and prevent SSRF.
- The default SvelteKit dashboard is served from the Worker's static assets;
  API, docs, and native paths run the Worker first.
- `dist/` and `web/build/` are generated by `pnpm build` and are not committed.
- Local `.dev.vars` overrides `wrangler.jsonc` vars; never commit secrets.
