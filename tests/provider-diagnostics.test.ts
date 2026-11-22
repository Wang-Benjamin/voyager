import { describe, expect, it } from "vitest";
import { classifyProviderFailure, readFailureDiagnostic } from "@/lib/server/provider-diagnostics";

describe("bounded provider metadata", () => {
  it.each([
    ["No compatible models found for the request", "no_eligible_endpoint"],
    ["No models available to route to", "no_eligible_endpoint"],
    ["free is not a valid model ID", "model_unavailable"],
    ["Reasoning is mandatory for this endpoint and cannot be disabled.", "reasoning_required"],
  ])("classifies router validation failures without copying their messages", (message, reason) => {
    const diagnostic = classifyProviderFailure({ error: { code: 400, message } }, 400);
    expect(diagnostic.reasons).toContain(reason);
    expect(diagnostic).not.toHaveProperty("message");
  });
  it.each([
    "max_tokens_exceeded",
    "string_too_long",
    "invalid_prompt",
    "unprocessable",
    "not_found",
  ])("retains the documented canonical error type %s", (errorType) => {
    expect(
      classifyProviderFailure({ error: { metadata: { error_type: errorType } } }, 400),
    ).toHaveProperty("errorType", errorType);
  });
  it("allows an explicit bounded diagnostic hook without adding messages to normal diagnostics", async () => {
    const received: string[] = [];
    const message = "Request rejected because a field is missing";
    const diagnostic = await readFailureDiagnostic(
      Response.json({ error: { code: 400, message } }, { status: 400 }),
      undefined,
      (value) => received.push(value),
    );
    expect(received).toEqual([message]);
    expect(diagnostic).not.toHaveProperty("message");
    expect(JSON.stringify(diagnostic)).not.toContain(message);
  });
  it("omits arbitrary metadata strings and malformed header values", () => {
    const secret = "sk-or-secret-family-notes";
    const result = classifyProviderFailure(
      {
        id: secret,
        provider: secret,
        error: {
          code: secret,
          message: secret,
          metadata: {
            error_type: secret,
            provider_code: secret,
            provider_name: secret,
            limit_source: secret,
            raw: secret,
          },
        },
      },
      429,
      new Headers({
        "Retry-After": secret,
        "X-RateLimit-Limit": "1000000000000000",
        "X-RateLimit-Remaining": secret,
        "X-RateLimit-Reset": secret,
      }),
    );
    expect(result).toEqual({ reasons: ["rate_limit"] });
    expect(JSON.stringify(result)).not.toContain(secret);
  });
  it("parses HTTP-date retry hints and blocks retries for extreme future hints", () => {
    const now = Date.parse("2026-11-21T18:00:00Z");
    expect(
      classifyProviderFailure(
        {},
        429,
        new Headers({ "Retry-After": "Sat, 21 Nov 2026 18:01:00 GMT" }),
        now,
      ).retryAfterSeconds,
    ).toBe(60);
    for (const retry of [
      "-1",
      "Infinity",
      "999999",
      "2 private-words",
      "Tue, 21 Nov 2090 18:01:00 GMT",
    ])
      expect(
        classifyProviderFailure({}, 429, new Headers({ "Retry-After": retry }), now),
      ).not.toHaveProperty("retryAfterSeconds");
    for (const retry of ["999999", "Tue, 21 Nov 2090 18:01:00 GMT"])
      expect(
        classifyProviderFailure({}, 429, new Headers({ "Retry-After": retry }), now),
      ).toHaveProperty("retryBlocked", true);
    expect(
      classifyProviderFailure(
        {},
        429,
        new Headers({
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(now + 8 * 86400000),
        }),
        now,
      ),
    ).toHaveProperty("retryBlocked", true);
  });
  it("classifies nested raw errors without copying their messages and preserves known limit sources", () => {
    const result = classifyProviderFailure(
      {
        error: {
          code: 429,
          message: "Provider returned error",
          metadata: {
            limit_source: "openrouter_key_limit",
            provider_code: 429,
            raw: JSON.stringify({
              error: { message: "Tokens per minute exceeded: private prompt" },
            }),
          },
        },
      },
      429,
    );
    expect(result).toMatchObject({
      reasons: expect.arrayContaining(["rate_limit", "token_rate_limit"]),
      limitSource: "openrouter_key_limit",
      upstreamCode: 429,
    });
    expect(JSON.stringify(result)).not.toContain("private prompt");
  });
});
