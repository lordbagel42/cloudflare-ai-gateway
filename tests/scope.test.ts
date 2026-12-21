import { describe, expect, it } from "vitest";
import { HttpError } from "../src/http";
import {
  assertScopes,
  canAdminister,
  canObserve,
  clampOutput,
  ipAllowed,
  type OwnedScope,
  parseScope,
  periodStart,
} from "../src/scope";

const request = {
  endpoint: "chat" as const,
  model: "qwen3-4b",
  upstream: "rx550",
  ip: "203.0.113.9",
};

function denial(
  scopes: OwnedScope[],
  overrides: Partial<Record<keyof typeof request, string | null>>,
) {
  try {
    assertScopes(scopes, { ...request, ...overrides } as Parameters<
      typeof assertScopes
    >[1]);
    return null;
  } catch (error) {
    return error instanceof HttpError ? `${error.status} ${error.code}` : error;
  }
}

describe("token scopes", () => {
  it("enforces both a short-lived token's scope and its parent's", () => {
    const scopes: OwnedScope[] = [
      { keyId: "child", scope: { models: ["qwen3-*", "julia-1"] } },
      { keyId: "parent", scope: { upstreams: ["rx550"], endpoints: ["chat"] } },
    ];
    expect(denial(scopes, {})).toBeNull();
    expect(denial(scopes, { model: "julia-1" })).toBeNull();
    expect(denial(scopes, { model: "qwen3" })).toBe("403 model_not_allowed");
    expect(denial(scopes, { model: "muse-glimmer" })).toBe(
      "403 model_not_allowed",
    );
    expect(denial(scopes, { model: null })).toBe("403 model_required");
    expect(denial(scopes, { upstream: "legion" })).toBe(
      "403 upstream_not_allowed",
    );
    expect(denial(scopes, { endpoint: "native" })).toBe(
      "403 endpoint_not_allowed",
    );
  });

  it("grants admin only when every key in the chain has it", () => {
    const admin = { keyId: "parent", scope: { admin: true } };
    expect(canAdminister([admin])).toBe(true);
    expect(canObserve([admin])).toBe(true);
    // A short-lived child cannot claim admin its parent lacks, and a plain
    // child of an admin key gets nothing.
    expect(
      canAdminister([
        { keyId: "child", scope: { admin: true } },
        { keyId: "parent", scope: { observability: true } },
      ]),
    ).toBe(false);
    expect(canAdminister([{ keyId: "child", scope: {} }, admin])).toBe(false);
    expect(canObserve([{ keyId: "k", scope: { observability: true } }])).toBe(
      true,
    );
    expect(
      canAdminister([{ keyId: "k", scope: { observability: true } }]),
    ).toBe(false);
    expect(canAdminister([])).toBe(false);
    expect(parseScope({ admin: true })).toEqual({ admin: true });
    expect(() => parseScope({ admin: "yes" })).toThrow(HttpError);
  });

  it("matches client IPs exactly or by IPv4 CIDR", () => {
    expect(ipAllowed(["203.0.113.0/24"], "203.0.113.9")).toBe(true);
    expect(ipAllowed(["203.0.113.0/24"], "203.0.114.9")).toBe(false);
    expect(ipAllowed(["10.0.0.0/8"], "10.255.1.2")).toBe(true);
    expect(ipAllowed(["10.0.0.0/8"], "11.0.0.1")).toBe(false);
    expect(ipAllowed(["0.0.0.0/0"], "8.8.8.8")).toBe(true);
    expect(ipAllowed(["2001:db8::1"], "2001:DB8::1")).toBe(true);
    expect(ipAllowed(["203.0.113.9"], null)).toBe(false);
  });

  it("caps every output length field, and adds one when the request has none", () => {
    const scopes: OwnedScope[] = [
      { keyId: "a", scope: { maxOutputTokens: 500 } },
      { keyId: "b", scope: { maxOutputTokens: 200 } },
    ];
    const over = { max_tokens: 4000, max_completion_tokens: 100 };
    expect(clampOutput(scopes, over, "max_tokens")).toBe(true);
    expect(over).toEqual({ max_tokens: 200, max_completion_tokens: 100 });
    const unlimited = { n_predict: -1 };
    clampOutput(scopes, unlimited, "max_tokens");
    expect(unlimited).toEqual({ n_predict: 200 });
    const missing: Record<string, unknown> = {};
    clampOutput(scopes, missing, "max_output_tokens");
    expect(missing).toEqual({ max_output_tokens: 200 });
    const under = { max_tokens: 50 };
    expect(clampOutput(scopes, under, "max_tokens")).toBe(false);
  });

  it("rejects malformed scopes and treats an empty one as unrestricted", () => {
    expect(parseScope({})).toBeNull();
    expect(parseScope({ budget: { period: "day" } })).toBeNull();
    expect(() => parseScope({ endpoints: ["admin"] })).toThrow(HttpError);
    expect(() => parseScope({ rpm: 0 })).toThrow(HttpError);
    expect(() => parseScope({ ips: ["10.0.0.0/33"] })).toThrow(HttpError);
    expect(parseScope({ budget: { tokens: 1000 } })).toEqual({
      budget: { tokens: 1000, period: "month" },
    });
  });

  it("starts budget windows at UTC boundaries, weeks on Monday", () => {
    // Sunday 2026-12-20 15:30 UTC.
    const now = Date.UTC(2026, 11, 20, 15, 30);
    expect(periodStart("hour", now)).toBe(Date.UTC(2026, 11, 20, 15));
    expect(periodStart("day", now)).toBe(Date.UTC(2026, 11, 20));
    expect(periodStart("week", now)).toBe(Date.UTC(2026, 11, 14));
    expect(periodStart("month", now)).toBe(Date.UTC(2026, 11, 1));
    expect(periodStart("total", now)).toBe(0);
  });
});
