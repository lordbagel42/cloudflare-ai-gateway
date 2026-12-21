import { describe, expect, it } from "vitest";
import { readJsonObject, stringField } from "../src/http";
import { openApiSpec } from "../src/openapi";

describe("OpenAPI spec", () => {
  it("documents inference, native, auth, token, and analytics routes", () => {
    expect(openApiSpec.openapi).toBe("3.1.0");
    const paths = Object.keys(openApiSpec.paths);
    for (const path of [
      "/v1/chat/completions",
      "/v1/models",
      "/v1/audio/transcriptions",
      "/v1/audio/speech",
      "/health",
      "/props",
      "/slots",
      "/metrics",
      "/tokenize",
      "/v1/stream",
      "/api/tokens",
      "/api/tokens/short-lived",
      "/api/auth/passkeys/login/options",
      "/api/stats",
      "/api/runs",
      "/api/runs/{runId}",
      "/api/upstreams",
    ]) {
      expect(paths).toContain(path);
    }
  });
});

describe("request parsing helpers", () => {
  it("rejects invalid JSON and non-object bodies", async () => {
    const invalid = new Request("http://example.test", {
      method: "POST",
      body: "{bad",
    });
    await expect(readJsonObject(invalid)).rejects.toThrow(/valid JSON/);
    const array = new Request("http://example.test", {
      method: "POST",
      body: "[1,2]",
    });
    await expect(readJsonObject(array)).rejects.toThrow(/JSON object/);
  });

  it("validates string fields", () => {
    expect(
      stringField({ name: "  laptop  " }, "name", { required: true }),
    ).toBe("laptop");
    expect(() => stringField({}, "name", { required: true })).toThrow(
      /required/,
    );
    expect(() => stringField({ name: 5 }, "name")).toThrow(/must be a string/);
  });
});
