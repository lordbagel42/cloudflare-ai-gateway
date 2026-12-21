import type { TokenScope } from "#lib/api";

export const ENDPOINTS = [
  { value: "chat", label: "Chat" },
  { value: "responses", label: "Responses" },
  { value: "completion", label: "Completions" },
  { value: "embeddings", label: "Embeddings" },
  { value: "systemone", label: "Decisions" },
  { value: "audio_transcription", label: "Transcription" },
  { value: "audio_translation", label: "Translation" },
  { value: "audio_speech", label: "Speech" },
  { value: "native", label: "Native llama.cpp" },
];

export const PERIODS = [
  { value: "hour", label: "per hour" },
  { value: "day", label: "per day" },
  { value: "week", label: "per week" },
  { value: "month", label: "per month" },
  { value: "total", label: "in total" },
] as const;

/** Form state for a scope; empty strings and empty lists mean "no limit". */
export interface ScopeDraft {
  models: string;
  upstreams: string[];
  endpoints: string[];
  budgetTokens: string;
  budgetRequests: string;
  period: string;
  rpm: string;
  maxOutput: string;
  ips: string;
  observability: boolean;
  admin: boolean;
  host: string;
}

export function toDraft(scope: TokenScope | null | undefined): ScopeDraft {
  return {
    models: scope?.models?.join(", ") ?? "",
    upstreams: [...(scope?.upstreams ?? [])],
    endpoints: [...(scope?.endpoints ?? [])],
    budgetTokens: scope?.budget?.tokens ? String(scope.budget.tokens) : "",
    budgetRequests: scope?.budget?.requests
      ? String(scope.budget.requests)
      : "",
    period: scope?.budget?.period ?? "month",
    rpm: scope?.rpm ? String(scope.rpm) : "",
    maxOutput: scope?.maxOutputTokens ? String(scope.maxOutputTokens) : "",
    ips: scope?.ips?.join(", ") ?? "",
    observability: scope?.observability === true,
    admin: scope?.admin === true,
    host: scope?.host ?? "",
  };
}

const list = (text: string) =>
  text
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);

const count = (text: string) => {
  const value = Number(text.replace(/[_,\s]/g, ""));
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
};

export function fromDraft(draft: ScopeDraft): TokenScope | null {
  const scope: TokenScope = {};
  const models = list(draft.models);
  if (models.length) scope.models = models;
  if (draft.upstreams.length) scope.upstreams = draft.upstreams;
  if (draft.endpoints.length) scope.endpoints = draft.endpoints;
  const tokens = count(draft.budgetTokens);
  const requests = count(draft.budgetRequests);
  if (tokens || requests) {
    scope.budget = {
      period: draft.period as NonNullable<TokenScope["budget"]>["period"],
      ...(tokens ? { tokens } : {}),
      ...(requests ? { requests } : {}),
    };
  }
  const rpm = count(draft.rpm);
  if (rpm) scope.rpm = rpm;
  const maxOutput = count(draft.maxOutput);
  if (maxOutput) scope.maxOutputTokens = maxOutput;
  const ips = list(draft.ips);
  if (ips.length) scope.ips = ips;
  if (draft.observability) scope.observability = true;
  if (draft.admin) scope.admin = true;
  if (draft.host.trim()) scope.host = draft.host.trim();
  return Object.keys(scope).length ? scope : null;
}

/** Short labels for the token table. */
export function scopeChips(scope: TokenScope | null): string[] {
  if (!scope) return [];
  const chips: string[] = [];
  if (scope.models) chips.push(...scope.models);
  if (scope.upstreams) chips.push(...scope.upstreams.map((u) => `@${u}`));
  if (scope.endpoints) {
    chips.push(
      ...scope.endpoints.map(
        (e) => ENDPOINTS.find((x) => x.value === e)?.label ?? e,
      ),
    );
  }
  if (scope.rpm) chips.push(`${scope.rpm}/min`);
  if (scope.maxOutputTokens) chips.push(`≤${scope.maxOutputTokens} out`);
  if (scope.ips) chips.push(...scope.ips);
  if (scope.admin) chips.push("admin");
  if (scope.observability) chips.push("reads logs");
  if (scope.host) chips.push(`reports ${scope.host}`);
  return chips;
}
