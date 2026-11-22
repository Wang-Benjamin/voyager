import { beforeEach, describe, expect, it, vi } from "vitest";
import { probeBody, runProbe } from "../scripts/probe-openrouter.mjs";

const request = vi.fn<typeof fetch>();
const env = {
  OPENROUTER_API_KEY: "test-only-private-key",
  OPENROUTER_MODEL: "inclusionai/ling-3.2-flash:free",
};
beforeEach(() => {
  request.mockReset();
});

describe("operator OpenRouter probe", () => {
  it("allows mandatory reasoning and leaves bounded headroom for the final JSON", async () => {
    request.mockImplementation(async (_url, options) => {
      const body = JSON.parse(options!.body as string);
      if (body.reasoning?.enabled === false || body.reasoning?.effort === "none")
        return Response.json(
          {
            error: {
              code: 400,
              message: "Reasoning is mandatory for this endpoint and cannot be disabled.",
            },
          },
          { status: 400 },
        );
      return Response.json({
        model: "test/mandatory-reasoning:free",
        choices: [{ message: { reasoning: "private internal reasoning", content: '{"ok":true}' } }],
        usage: { completion_tokens_details: { reasoning_tokens: 1400 } },
      });
    });
    const result = await runProbe(["--run", "--show-error"], env, request);
    expect(result).toMatchObject({ outcome: "success", reasoningTokens: 1400, requests: 1 });
    expect(request).toHaveBeenCalledOnce();
    const body = JSON.parse(request.mock.calls[0][1]!.body as string);
    expect(body.reasoning).toEqual({ exclude: true });
    expect(body.max_tokens).toBe(2048);
    expect(JSON.stringify(result)).not.toContain("private internal reasoning");
    expect(result).not.toHaveProperty("errorMessage");
  });
  it("makes no requests by default, including in key-check mode", async () => {
    expect(await runProbe([], env, request)).toMatchObject({
      dryRun: true,
      requests: 0,
      requestedModel: env.OPENROUTER_MODEL,
    });
    expect(await runProbe(["--check-key"], env, request)).toMatchObject({
      dryRun: true,
      requests: 0,
      action: "check_key",
    });
    expect(await runProbe(["--help"], env, request)).toHaveProperty("usage");
    expect(request).not.toHaveBeenCalled();
  });
  it("rejects paid model IDs, unofficial key destinations, invalid options and missing keys before fetching", async () => {
    await expect(runProbe(["--run", "--model", "paid/model"], env, request)).rejects.toThrow(
      "free",
    );
    await expect(
      runProbe(
        ["--run"],
        { ...env, OPENROUTER_BASE_URL: "https://untrusted.example/api/v1" },
        request,
      ),
    ).rejects.toThrow("official");
    await expect(
      runProbe(
        ["--run"],
        { ...env, OPENROUTER_BASE_URL: "https://openrouter.ai@untrusted.example/api/v1" },
        request,
      ),
    ).rejects.toThrow("official");
    await expect(
      runProbe(["--run"], { OPENROUTER_API_KEY: "replace_with_key" }, request),
    ).rejects.toThrow("OPENROUTER_API_KEY");
    await expect(runProbe(["--unexpected"], env, request)).rejects.toThrow("--help");
    await expect(
      runProbe(["--check-key", "--model", env.OPENROUTER_MODEL], env, request),
    ).rejects.toThrow("separately");
    expect(request).not.toHaveBeenCalled();
  });
  it("makes exactly one request on 429 and returns safe evidence without retrying", async () => {
    request.mockResolvedValue(
      Response.json(
        {
          error: {
            code: 429,
            message: "Private upstream response",
            metadata: {
              error_type: "rate_limit_exceeded",
              provider_code: "rate_limited",
              provider_name: "Ant Digital",
              raw: "confidential travel notes",
            },
          },
        },
        { status: 429, headers: { "Retry-After": "60" } },
      ),
    );
    const result = await runProbe(["--run"], env, request);
    expect(result).toMatchObject({
      status: 429,
      requests: 1,
      outcome: "provider_error",
      errorType: "rate_limit_exceeded",
      upstreamProvider: "Ant Digital",
      retryAfterSeconds: 60,
      durationMs: expect.any(Number),
    });
    expect(request).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toMatch(/private|confidential|test-only/i);
    const body = JSON.parse(request.mock.calls[0][1]!.body as string);
    expect(body.max_tokens).toBe(2048);
    expect(body.reasoning).toEqual({ exclude: true });
    expect(body.provider).toMatchObject({
      require_parameters: true,
      zdr: false,
      data_collection: "deny",
      max_price: { prompt: 0, completion: 0 },
    });
    expect(body.response_format.type).toBe("json_schema");
    expect(request.mock.calls[0][1]!.redirect).toBe("error");
  });
  it.each(["false", "true"])(
    "uses the same ZDR setting as the app (%s) while denying data collection",
    async (value) => {
      const configured = { ...env, OPENROUTER_REQUIRE_ZDR: value };
      const dryRun = await runProbe([], configured, request);
      expect(dryRun).toHaveProperty("provider.zdr", value === "true");
      expect(dryRun).toHaveProperty("provider.data_collection", "deny");
      expect(request).not.toHaveBeenCalled();
      request.mockResolvedValue(Response.json({ error: { code: 429 } }, { status: 429 }));
      const result = await runProbe(["--run"], configured, request);
      expect(result).toHaveProperty("provider.zdr", value === "true");
      const body = JSON.parse(request.mock.calls[0][1]!.body as string);
      expect(body.provider).toEqual(dryRun.provider);
    },
  );
  it("defaults to automatic free selection without ZDR and rejects invalid privacy configuration before fetching", async () => {
    expect(await runProbe([], {}, request)).toMatchObject({
      requestedModel: "openrouter/free",
      provider: { zdr: false, data_collection: "deny" },
      requests: 0,
    });
    await expect(
      runProbe(["--run"], { ...env, OPENROUTER_REQUIRE_ZDR: "invalid" }, request),
    ).rejects.toThrow("true or false");
    expect(request).not.toHaveBeenCalled();
  });
  it("uses the shared stream decoder and emits metrics without echoing model content", async () => {
    const id = "gen-1795285108-4BqNbhTCDNi4Suwf8iGw";
    request.mockResolvedValue(
      new Response(
        `data: ${JSON.stringify({ id, model: "inclusionai/ling-3.2-flash:free", choices: [{ delta: { content: '{"ok":true}' } }] })}\n\ndata: [DONE]\n\n`,
      ),
    );
    await expect(runProbe(["--run"], env, request)).resolves.toMatchObject({
      outcome: "success",
      status: 200,
      generationId: id,
      firstContentMs: expect.any(Number),
      durationMs: expect.any(Number),
    });
    request.mockResolvedValue(
      new Response(
        'data: {"choices":[{"delta":{"content":"private model text"}}]}\n\ndata: [DONE]\n\n',
      ),
    );
    const invalid = await runProbe(["--run"], env, request);
    expect(invalid.outcome).toBe("invalid_output");
    expect(JSON.stringify(invalid)).not.toContain("private model text");
  });
  it("checks daily request counters without exposing key labels or account identifiers", async () => {
    request.mockResolvedValue(
      Response.json({
        data: {
          label: "private-key-prefix",
          organization_id: "private-organization",
          usage: 123,
          is_free_tier: true,
          free_model_daily_requests: { used: 50, limit: 50, remaining: 0 },
        },
      }),
    );
    const result = await runProbe(["--run", "--check-key"], env, request);
    expect(result).toMatchObject({
      action: "check_key",
      outcome: "success",
      freeTier: true,
      freeModelDailyRequests: { used: 50, limit: 50, remaining: 0 },
    });
    expect(request.mock.calls[0][0]).toBe("https://openrouter.ai/api/v1/key");
    expect(request.mock.calls[0][1]!.method).toBe("GET");
    expect(request.mock.calls[0][1]).not.toHaveProperty("body");
    expect(JSON.stringify(result)).not.toMatch(/private|usage|organization|test-only/i);
  });
  it("normalizes failures without leaking exception details or URLs", async () => {
    request.mockRejectedValue(new Error("https://private.example/?key=private-secret"));
    const result = await runProbe(["--run"], env, request);
    expect(result).toMatchObject({
      outcome: "response_error",
      reasons: ["request_or_response_failed"],
    });
    expect(JSON.stringify(result)).not.toMatch(/private|https/);
    expect(() => probeBody("paid/model")).toThrow("free");
  });
  it("shows only the bounded redacted error message when explicitly enabled for a synthetic request", async () => {
    const payload = {
      error: {
        code: 400,
        message: `Rejected field. key=${env.OPENROUTER_API_KEY} api_key=another-key Bearer third-key user_abcdef123 org_abcdef123 key_abcdef123 sk-or-v1-abcdef1234567890 user@example.com https://example.com/?token=hidden\n${"x".repeat(1000)}`,
        metadata: { raw: "private raw body", original_request: "private account data" },
      },
      user_id: "private-account-id",
    };
    request.mockImplementation(async () => Response.json(payload, { status: 400 }));
    const regular = await runProbe(["--run"], env, request);
    expect(regular).not.toHaveProperty("errorMessage");
    request.mockClear();
    const detailed = await runProbe(["--run", "--show-error"], env, request);
    expect(detailed).toMatchObject({ status: 400, outcome: "provider_error", requests: 1 });
    const message = (detailed as { errorMessage: string }).errorMessage;
    expect(message).toContain("Rejected field.");
    expect(message.length).toBeLessThanOrEqual(400);
    expect(message).not.toMatch(/test-only|another-key|third-key|abcdef123|example\.com|hidden|\n/);
    expect(JSON.stringify(detailed)).not.toMatch(
      /private raw|private account|private-account-id|original_request/,
    );
    expect(request).toHaveBeenCalledOnce();
    const body = JSON.parse(request.mock.calls[0][1]!.body as string);
    expect(body.messages[1].content).toBe('Return {"ok":true}.');
    expect(body).not.toHaveProperty("showError");
  });
  it("keeps detailed mode request-free without --run and disallows it for account checks", async () => {
    expect(await runProbe(["--show-error"], env, request)).toMatchObject({
      dryRun: true,
      showError: true,
      requests: 0,
    });
    await expect(runProbe(["--run", "--check-key", "--show-error"], env, request)).rejects.toThrow(
      "synthetic",
    );
    expect(request).not.toHaveBeenCalled();
  });
  it("includes redacted SSE error messages only on opt-in and never echoes successful model content", async () => {
    request.mockResolvedValue(
      new Response(
        'data: {"error":{"code":400,"message":"No compatible models found for this request"}}\n\n',
      ),
    );
    expect(await runProbe(["--run", "--show-error"], env, request)).toMatchObject({
      status: 200,
      outcome: "provider_error",
      reasons: ["no_eligible_endpoint"],
      errorMessage: "No compatible models found for this request",
    });
    request.mockResolvedValue(
      new Response(
        'data: {"choices":[{"delta":{"content":"private output"}}]}\n\ndata: [DONE]\n\n',
      ),
    );
    const result = await runProbe(["--run", "--show-error"], env, request);
    expect(result).not.toHaveProperty("errorMessage");
    expect(JSON.stringify(result)).not.toContain("private output");
  });
});
