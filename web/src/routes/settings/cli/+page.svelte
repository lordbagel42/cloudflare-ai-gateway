<script lang="ts">
import Icon from "#lib/components/Icon.svelte";

const origin = typeof location === "undefined" ? "https://ai.raygen.dev" : location.origin;
let copied = $state("");

async function copy(text: string) {
  await navigator.clipboard.writeText(text);
  copied = text;
  setTimeout(() => {
    if (copied === text) copied = "";
  }, 1500);
}

const blocks = [
  {
    title: "Send requests",
    text: "OpenAI-compatible endpoints. Use any API key as a bearer token.",
    code: `${origin}/v1`,
  },
  {
    title: "Install gw",
    text: "The terminal client for logs, runs, traces, stats, API keys, and prices. Needs Node 18 or newer.",
    code: `curl -fsSL ${origin}/install.sh | sh`,
  },
  {
    title: "Sign gw in",
    text: "Paste a key. To read logs, the key needs “Reads logs”. To manage API keys and prices, it needs “Admin”.",
    code: "echo <key> | gw login && gw whoami",
  },
  {
    title: "Connect an agent over MCP",
    text: "Tools to search logs and read runs and traces. Send a key with “Reads logs” as a bearer token.",
    code: `${origin}/mcp`,
  },
];

const commands: [string, string][] = [
  ["gw stats --range 24h", "Requests, tokens, latency, and errors"],
  ["gw logs --status 5xx", "Find failed requests"],
  ["gw run <run-id>", "Read an agent run step by step"],
  ["gw tokens", "List API keys and their limits"],
  ["gw tokens create laptop --models 'muse-*' --rpm 60", "Make a limited key"],
  ["gw tokens edit laptop --admin", "Give a key admin access"],
  ["gw prices set <model> 10 50", "Set input and output prices per 1M tokens"],
];
</script>

<svelte:head>
  <title>CLI and API · Settings · AI Gateway</title>
</svelte:head>

<div class="settings-pane">
  <div class="pane-header">
    <div>
      <h2 class="pane-title">CLI and API</h2>
      <p class="pane-subtitle">
        How clients, scripts, and agents connect. Make a key for each one under
        <a href="/settings/keys">API keys</a>.
      </p>
    </div>
    <div class="header-actions">
      <a class="btn" href="/docs" target="_blank" rel="noreferrer"><Icon name="docs" size={15} />Docs</a>
      <a class="btn" href="/openapi.json" target="_blank" rel="noreferrer"><Icon name="external" size={15} />OpenAPI</a>
    </div>
  </div>

  <div class="grid-2">
    {#each blocks as block}
      <div class="card connect-card">
        <div class="card-title">{block.title}</div>
        <div class="card-subtitle">{block.text}</div>
        <div class="code-line">
          <code>{block.code}</code>
          <button class="btn btn-sm btn-ghost btn-icon" title="Copy" aria-label="Copy {block.title}" onclick={() => copy(block.code)}>
            <Icon name={copied === block.code ? "check" : "copy"} size={14} />
          </button>
        </div>
      </div>
    {/each}
  </div>

  <div class="card card-flush">
    <div class="card-header" style="padding:18px 20px 0;margin-bottom:10px">
      <div><div class="card-title">Common gw commands</div><div class="card-subtitle">Run <span class="mono">gw --help</span> for all of them. Every command takes --json.</div></div>
    </div>
    <div class="table-wrap">
      <table class="table">
        <tbody>
          {#each commands as [command, what]}
            <tr>
              <td class="mono" style="font-size:12px">{command}</td>
              <td class="muted">{what}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </div>
</div>
