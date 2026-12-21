---

name: gateway-observability
description: Debug model calls through raygen's AI gateway (ai.raygen.dev, Glimmer, the RX 550 models) with the gw CLI. Use when asked why a request, agent run, conversation, or voice turn failed, stalled, was slow, or answered wrongly, or when given a request ID (req_...), run ID (run_...), trace ID, or a thread that used these models.
---

# Gateway observability

ai.raygen.dev records every request it proxies: status, latency, time to first token, tokens and tokens per second, the full request and response bodies, the conversation grouped into agent runs, OpenTelemetry spans, and any audio sent or returned (kept 180 days). `gw` reads all of it.

## Setup

1. If `gw` is missing, install it (needs Node 18+): `curl -fsSL https://ai.raygen.dev/install.sh | sh`, then make sure `~/.local/bin` is on PATH.
2. `gw` reads its key from `GW_TOKEN` (set from Amp secrets in orbs) or `~/.config/gw/token` (saved by `echo <key> | gw login`). Check it with `gw whoami`. A 403 means the key lacks log access; ask raygen for one, never print or commit a key. A key with admin access can also run `gw tokens` and `gw prices`; only change keys or prices when asked.
3. Without a shell, the same data is on the MCP server `https://ai.raygen.dev/mcp` (Streamable HTTP, `Authorization: Bearer <key>`), with tools `search_logs`, `get_request`, `list_runs`, `get_run`, `list_traces`, `get_trace`, `get_stats`, `get_live_metrics`, `get_host_metrics`, and `get_audio`.

## Find the evidence

Start from whatever you were given and narrow down:

- A thread or description of what happened: `gw runs -q "<words from the first message, a session ID, or a client name>" --range 7d`, then `gw run <run-id>`. Runs group requests by agent session, so one run is usually one thread or conversation.
- A time or symptom: `gw logs --range 1h --status error`, `gw logs --model muse-glimmer-1.5-30b-uncensored --min-ms 30000`, `gw logs -q <client or token name>`.
- A request ID from a response header (`x-gateway-request-id`) or log: `gw log <req-id>`.
- A trace ID (`x-gateway-trace-id` or the client's own traceparent): `gw trace <trace-id>`. `gw trace` also accepts a request ID.
- Something happening now: `gw tail` (same filters as `gw logs`), and `gw live` for slot use, KV cache, and queue depth on each llama.cpp host.
- The machine itself: `gw hosts --range 1h` shows each model host's CPU, RAM, swap, GPU utilization, VRAM, temperatures, power, and biggest processes, now and peaks over the range. Check it when a request was slow, a model failed to load, or output stalled: full VRAM, swapping, or a GPU near 90°C usually explain it.

## Read it

- `gw run <id>` prints each turn: what the user and tools sent, the model's reasoning, its reply, and tool calls with their results. Compare what the user said with what the model did.
- `gw log <id>` prints the exact request and response bodies, headers, stop reason, error type, and the trace. A `length` stop reason means the output hit max_tokens; `errorType` names gateway refusals such as `budget_exceeded` or `model_not_allowed`.
- `gw trace <id>` shows where time went: `auth`, `route`, `upstream.request` (time to the model host's response headers), `upstream.response` (generation), and a `first_token` event. Spans from the client, such as a voice agent's `agent.turn`, appear in the same trace when it sent `traceparent` and exported to `POST /v1/traces`.
- `gw audio <req-id> [request|response|request-N] -o file` downloads stored audio so you can transcribe or listen to what was actually said.
- `gw stats --range 24h` gives error rates, latency and TTFT percentiles, and per-model and per-host totals for spotting regressions.

Add `--json` to any command for exact fields, and `--full` to `gw log` and `gw run` for bodies longer than 4,000 characters. `gw api /api/...` runs any read route from https://ai.raygen.dev/docs.

## Report

Quote the request IDs, run IDs, and timestamps that support each conclusion, and say what the data shows versus what you infer. Logged prompts and audio are raygen's private data: summarize them in the thread, and do not copy them into commits, issues, or public places.
