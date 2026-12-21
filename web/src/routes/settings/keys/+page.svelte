<script lang="ts">
import { onMount } from "svelte";
import {
  ApiError,
  api,
  formatDate,
  formatRelative,
  type ShortLivedCreated,
  type TokenCreated,
  type TokenInfo,
  type UpstreamStatus,
  type StatsGroup,
  type StatsResponse,
  formatNumber,
  formatTokens,
  formatUsd,
} from "#lib/api";
import Icon from "#lib/components/Icon.svelte";
import ScopeEditor from "#lib/components/ScopeEditor.svelte";
import { fromDraft, PERIODS, type ScopeDraft, scopeChips, toDraft } from "#lib/scope";

let tokens = $state<TokenInfo[]>([]);
/** Last 30 days of traffic per key name. */
let usage = $state<Record<string, StatsGroup>>({});
let priced = $state(false);
let loading = $state(true);
let error = $state("");

let createName = $state("");
let createExpiry = $state("never");
let creating = $state(false);
let created = $state<TokenCreated | null>(null);

let shortName = $state("");
let shortTtl = $state("3600");
let shortCreating = $state(false);
let shortCreated = $state<ShortLivedCreated | null>(null);

let createLimits = $state(false);
let createDraft = $state<ScopeDraft>(toDraft(null));
let modelIds = $state<string[]>([]);
let upstreamNames = $state<string[]>([]);

let editingId = $state<string | null>(null);
let editName = $state("");
let editExpiry = $state("keep");
let editDraft = $state<ScopeDraft>(toDraft(null));
let saving = $state(false);

let pendingDelete = $state<string | null>(null);
let busyId = $state<string | null>(null);
let copied = $state<string | null>(null);

const expiryOptions = [
  { value: "never", label: "Never expires" },
  { value: "3600", label: "1 hour" },
  { value: "86400", label: "24 hours" },
  { value: "604800", label: "7 days" },
  { value: "2592000", label: "30 days" },
];

const ttlOptions = [
  { value: "300", label: "5 minutes" },
  { value: "900", label: "15 minutes" },
  { value: "3600", label: "1 hour" },
  { value: "21600", label: "6 hours" },
  { value: "86400", label: "24 hours" },
];

async function load() {
  try {
    const result = await api<{ tokens: TokenInfo[] }>("/api/tokens");
    tokens = result.tokens;
    error = "";
  } catch (err) {
    error = err instanceof ApiError ? err.message : "Could not load tokens.";
  } finally {
    loading = false;
  }
}

onMount(() => {
  void load();
  void api<StatsResponse>(`/api/stats?range=30d&limit=1&tz=${new Date().getTimezoneOffset()}`)
    .then((stats) => {
      usage = Object.fromEntries(stats.keys.map((k) => [k.key, k]));
      priced = Object.keys(stats.prices).length > 0;
    })
    .catch(() => {});
  void api<{ upstreams: UpstreamStatus[] }>("/api/upstreams")
    .then((result) => {
      upstreamNames = result.upstreams.map((u) => u.name);
      modelIds = [...new Set(result.upstreams.flatMap((u) => u.models))]
        .filter((m) => !m.includes("*"))
        .sort();
    })
    .catch(() => {});
});

const editExpiryOptions = [
  { value: "keep", label: "Keep current" },
  { value: "never", label: "Never expires" },
  { value: "3600", label: "1 hour from now" },
  { value: "86400", label: "24 hours from now" },
  { value: "604800", label: "7 days from now" },
  { value: "2592000", label: "30 days from now" },
  { value: "7776000", label: "90 days from now" },
];

function startEdit(token: TokenInfo) {
  editingId = token.id;
  editName = token.name;
  editExpiry = "keep";
  editDraft = toDraft(token.scope);
}

async function saveEdit(token: TokenInfo) {
  if (saving) return;
  saving = true;
  error = "";
  try {
    const body: Record<string, unknown> = {
      name: editName.trim() || token.name,
      scope: fromDraft(editDraft),
    };
    if (editExpiry === "never") body.expiresAt = null;
    else if (editExpiry !== "keep") body.expiresAt = Date.now() + Number(editExpiry) * 1000;
    await api(`/api/tokens/${token.id}`, { method: "PATCH", body: JSON.stringify(body) });
    editingId = null;
    await load();
  } catch (err) {
    error = err instanceof ApiError ? err.message : "Could not update token.";
  } finally {
    saving = false;
  }
}

function budgetLine(token: TokenInfo): { text: string; share: number } | null {
  const budget = token.scope?.budget;
  if (!budget) return null;
  const used = token.usage ?? { tokens: 0, requests: 0 };
  const period = PERIODS.find((p) => p.value === budget.period)?.label ?? "";
  const parts: string[] = [];
  let share = 0;
  if (budget.tokens) {
    parts.push(`${formatTokens(used.tokens)} / ${formatTokens(budget.tokens)} tokens`);
    share = Math.max(share, used.tokens / budget.tokens);
  }
  if (budget.requests) {
    parts.push(`${used.requests} / ${budget.requests} req`);
    share = Math.max(share, used.requests / budget.requests);
  }
  return { text: `${parts.join(" · ")} ${period}`, share: Math.min(1, share) };
}

async function copySecret(value: string, marker: string) {
  try {
    await navigator.clipboard.writeText(value);
    copied = marker;
    setTimeout(() => {
      if (copied === marker) copied = null;
    }, 1800);
  } catch {
    error = "Clipboard access failed. Select and copy the token manually.";
  }
}

async function handleCreate(event: SubmitEvent) {
  event.preventDefault();
  if (creating) return;
  creating = true;
  error = "";
  try {
    const body: Record<string, unknown> = {
      name: createName.trim() || "API token",
    };
    if (createExpiry !== "never") {
      body.expiresInSeconds = Number(createExpiry);
    }
    if (createLimits) body.scope = fromDraft(createDraft);
    const result = await api<TokenCreated>("/api/tokens", {
      method: "POST",
      body: JSON.stringify(body),
    });
    created = result;
    createName = "";
    createDraft = toDraft(null);
    createLimits = false;
    await load();
  } catch (err) {
    error = err instanceof ApiError ? err.message : "Could not create token.";
  } finally {
    creating = false;
  }
}

async function handleShortLived(event: SubmitEvent) {
  event.preventDefault();
  if (shortCreating) return;
  shortCreating = true;
  error = "";
  try {
    const result = await api<ShortLivedCreated>("/api/tokens/short-lived", {
      method: "POST",
      body: JSON.stringify({
        name: shortName.trim() || "Short-lived",
        ttlSeconds: Number(shortTtl),
      }),
    });
    shortCreated = result;
    shortName = "";
    await load();
  } catch (err) {
    error =
      err instanceof ApiError
        ? err.message
        : "Could not mint a short-lived token.";
  } finally {
    shortCreating = false;
  }
}

async function revokeToken(token: TokenInfo) {
  if (busyId) return;
  busyId = token.id;
  error = "";
  try {
    const result = await api<{ token: TokenInfo }>(`/api/tokens/${token.id}`, {
      method: "PATCH",
      body: JSON.stringify({ revoked: true }),
    });
    tokens = tokens.map((item) => (item.id === token.id ? result.token : item));
  } catch (err) {
    error = err instanceof ApiError ? err.message : "Could not revoke token.";
  } finally {
    busyId = null;
  }
}

async function deleteToken(id: string) {
  if (busyId) return;
  busyId = id;
  error = "";
  try {
    await api(`/api/tokens/${id}`, { method: "DELETE" });
    tokens = tokens.filter((item) => item.id !== id);
    pendingDelete = null;
  } catch (err) {
    error = err instanceof ApiError ? err.message : "Could not delete token.";
  } finally {
    busyId = null;
  }
}

function statusClass(status: TokenInfo["status"]): string {
  if (status === "active") return "badge-ok";
  if (status === "expired") return "badge-warn";
  return "badge-err";
}
</script>

<svelte:head>
  <title>API keys · Settings · AI Gateway</title>
</svelte:head>

<div class="settings-pane">
  <div class="pane-header">
    <div>
      <h2 class="pane-title">API keys</h2>
      <p class="pane-subtitle">
        Give each client its own key. A key can be limited to models, hosts,
        budgets, and rates, and can get log or admin access. The gateway shows a
        key once and keeps only its hash.
      </p>
    </div>
    <div class="header-actions">
      <a class="btn" href="/docs" target="_blank" rel="noreferrer">
        <Icon name="docs" size={15} />
        API reference
      </a>
    </div>
  </div>

  {#if error}
    <div class="notice notice-err" role="alert">
      <Icon name="alert" size={15} />
      <span>{error}</span>
    </div>
  {/if}

  {#if created}
    <div class="card" style="border-color: var(--border-strong)">
      <div class="card-header" style="margin-bottom:10px">
        <div>
          <div class="card-title">Token created: {created.tokenInfo.name}</div>
          <div class="card-subtitle">
            Copy it now. It will not be shown again.
          </div>
        </div>
        <button class="btn btn-sm btn-ghost" onclick={() => (created = null)}>
          Dismiss
        </button>
      </div>
      <div class="secret-box">
        <code>{created.token}</code>
        <button
          class="btn btn-sm"
          onclick={() => copySecret(created!.token, "created")}
        >
          <Icon name={copied === "created" ? "check" : "copy"} size={13} />
          {copied === "created" ? "Copied" : "Copy"}
        </button>
      </div>
      <div class="stat-foot" style="margin-top:10px">
        <span>Use as <span class="mono">Authorization: Bearer &lt;token&gt;</span> or <span class="mono">x-api-key</span></span>
      </div>
    </div>
  {/if}

  <div class="grid-2">
    <div class="card" style={createLimits ? "grid-column: 1 / -1" : ""}>
      <div class="card-header">
        <div>
          <div class="card-title">Create API token</div>
          <div class="card-subtitle">Long-lived credential for clients and scripts</div>
        </div>
        <Icon name="key" size={16} />
      </div>
      <form class="form-row" onsubmit={handleCreate}>
        <label class="field" style="flex:2">
          <span class="field-label">Name</span>
          <input
            class="input"
            placeholder="laptop-agents"
            maxlength="64"
            bind:value={createName}
            required
          />
        </label>
        <label class="field" style="flex:1">
          <span class="field-label">Expiry</span>
          <select class="select" bind:value={createExpiry}>
            {#each expiryOptions as option}
              <option value={option.value}>{option.label}</option>
            {/each}
          </select>
        </label>
        <button class="btn btn-primary" type="submit" disabled={creating}>
          <Icon name="plus" size={15} />
          {creating ? "Creating…" : "Create"}
        </button>
      </form>
      <button type="button" class="link-button scope-toggle" onclick={() => (createLimits = !createLimits)} aria-expanded={createLimits}>
        {createLimits ? "Remove limits and access" : "Limits and access: models, hosts, budgets, rate, log access…"}
      </button>
      {#if createLimits}
        <ScopeEditor bind:draft={createDraft} models={modelIds} upstreams={upstreamNames} />
      {/if}
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <div class="card-title">Mint short-lived token</div>
          <div class="card-subtitle">
            Also available to API clients at <span class="mono">POST /api/tokens/short-lived</span>
          </div>
        </div>
        <Icon name="clock" size={16} />
      </div>
      <form class="form-row" onsubmit={handleShortLived}>
        <label class="field" style="flex:2">
          <span class="field-label">Name</span>
          <input
            class="input"
            placeholder="ephemeral-worker"
            maxlength="64"
            bind:value={shortName}
          />
        </label>
        <label class="field" style="flex:1">
          <span class="field-label">Lifetime</span>
          <select class="select" bind:value={shortTtl}>
            {#each ttlOptions as option}
              <option value={option.value}>{option.label}</option>
            {/each}
          </select>
        </label>
        <button class="btn" type="submit" disabled={shortCreating}>
          <Icon name="zap" size={15} />
          {shortCreating ? "Minting…" : "Mint"}
        </button>
      </form>
      {#if shortCreated}
        <div class="secret-box" style="margin-top:12px">
          <code>{shortCreated.token}</code>
          <button
            class="btn btn-sm"
            onclick={() => copySecret(shortCreated!.token, "short")}
          >
            <Icon name={copied === "short" ? "check" : "copy"} size={13} />
            {copied === "short" ? "Copied" : "Copy"}
          </button>
        </div>
        <div class="stat-foot" style="margin-top:8px">
          <span>Expires {formatRelative(shortCreated.expiresAt)} ({formatDate(shortCreated.expiresAt)})</span>
        </div>
      {/if}
    </div>
  </div>

  <div class="card card-flush">
    <div class="card-header" style="padding: 18px 20px 12px; margin-bottom: 0; border-bottom: 1px solid var(--border)">
      <div>
        <div class="card-title">All API keys</div>
        <div class="card-subtitle">{tokens.length} token{tokens.length === 1 ? "" : "s"}</div>
      </div>
      <button class="btn btn-sm" onclick={() => load()}>
        <Icon name="refresh" size={13} />
        Refresh
      </button>
    </div>

    {#if loading}
      <div class="empty">Loading tokens…</div>
    {:else if tokens.length === 0}
      <div class="empty">
        <strong>No tokens yet</strong>
        Create a token above to start calling the gateway.
      </div>
    {:else}
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Status</th>
              <th>Limits and access</th>
              <th class="num">Last 30 days</th>
              <th class="hide-mobile">Expires</th>
              <th class="hide-mobile">Last used</th>
              <th style="text-align:right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {#each tokens as token (token.id)}
              <tr>
                <td>
                  <div style="font-weight:500">{token.name}</div>
                  <div class="mono faint" style="font-size:11.5px" title="Created {formatDate(token.createdAt)}">{token.prefix}…</div>
                </td>
                <td>
                  <div style="display:flex;gap:4px;flex-wrap:wrap">
                    <span class="badge {statusClass(token.status)}">{token.status}</span>
                    {#if token.kind === "short_lived"}<span class="badge badge-purple">short-lived</span>{/if}
                  </div>
                </td>
                <td class="limits-cell">
                  {#if token.scope}
                    <div class="chips">
                      {#each scopeChips(token.scope) as chip}<span class="chip">{chip}</span>{/each}
                    </div>
                    {#if budgetLine(token)}
                      {const line = $derived(budgetLine(token))}
                      <div class="budget" title={line?.text}>
                        <div class="budget-bar"><div class={["budget-fill", { over: (line?.share ?? 0) >= 1 }]} style="width:{(line?.share ?? 0) * 100}%"></div></div>
                        <span>{line?.text}</span>
                      </div>
                    {/if}
                  {:else if token.parentId && tokens.find((p) => p.id === token.parentId)?.scope}
                    <span class="faint">Parent's limits</span>
                  {:else}
                    <span class="faint">Unrestricted</span>
                  {/if}
                </td>
                <td class="num">
                  {#if usage[token.name]}
                    {const used = $derived(usage[token.name])}
                    <div>{priced ? formatUsd(used.costUsd) : `${formatNumber(used.requests)} req`}</div>
                    <div class="faint" style="font-size:11.5px">{priced ? `${formatNumber(used.requests)} req · ` : ""}{formatTokens(used.inputTokens + used.outputTokens)} tok</div>
                  {:else}<span class="faint">—</span>{/if}
                </td>
                <td class="muted hide-mobile" title={token.expiresAt ? formatDate(token.expiresAt) : undefined}>
                  {token.expiresAt ? formatRelative(token.expiresAt) : "Never"}
                </td>
                <td class="muted hide-mobile">{token.lastUsedAt ? formatRelative(token.lastUsedAt) : "Never"}</td>
                <td style="text-align:right">
                  <div style="display:inline-flex;gap:6px;justify-content:flex-end">
                    <button class="btn btn-sm" onclick={() => (editingId === token.id ? (editingId = null) : startEdit(token))}>
                      {editingId === token.id ? "Close" : "Edit"}
                    </button>
                    {#if token.status === "active"}
                      <button
                        class="btn btn-sm"
                        onclick={() => revokeToken(token)}
                        disabled={busyId === token.id}
                      >
                        Revoke
                      </button>
                    {/if}
                    {#if pendingDelete === token.id}
                      <button
                        class="btn btn-sm btn-danger"
                        onclick={() => deleteToken(token.id)}
                        disabled={busyId === token.id}
                      >
                        Confirm delete
                      </button>
                      <button
                        class="btn btn-sm btn-ghost"
                        onclick={() => (pendingDelete = null)}
                      >
                        Cancel
                      </button>
                    {:else}
                      <button
                        class="btn btn-sm btn-ghost"
                        onclick={() => (pendingDelete = token.id)}
                        title="Delete token"
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    {/if}
                  </div>
                </td>
              </tr>
              {#if editingId === token.id}
                <tr class="edit-row">
                  <td colspan="7" class="edit-cell">
                    <div class="edit-panel">
                      <div class="form-row">
                        <label class="field" style="flex:2">
                          <span class="field-label">Name</span>
                          <input class="input" maxlength="64" bind:value={editName} />
                        </label>
                        {#if token.kind !== "short_lived"}
                          <label class="field" style="flex:1">
                            <span class="field-label">Expiry · {token.expiresAt ? formatDate(token.expiresAt) : "never"}</span>
                            <select class="select" bind:value={editExpiry}>
                              {#each editExpiryOptions as option}<option value={option.value}>{option.label}</option>{/each}
                            </select>
                          </label>
                        {/if}
                      </div>
                      <ScopeEditor bind:draft={editDraft} models={modelIds} upstreams={upstreamNames} />
                      {#if token.parentId}
                        <div class="faint" style="font-size:12px">This token is also bound by the limits of the token that minted it.</div>
                      {/if}
                      <div class="edit-actions">
                        <button class="btn btn-sm btn-ghost" onclick={() => (editingId = null)}>Cancel</button>
                        <button class="btn btn-sm btn-primary" onclick={() => saveEdit(token)} disabled={saving}>{saving ? "Saving…" : "Save changes"}</button>
                      </div>
                    </div>
                  </td>
                </tr>
              {/if}
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </div>
</div>
