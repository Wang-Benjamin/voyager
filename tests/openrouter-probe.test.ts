import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tripInputSchema } from "@/lib/domain/schema";
import { probeBody, runProbe } from "../scripts/probe-openrouter.mjs";

const request = vi.fn<typeof fetch>();
const env = {
  OPENROUTER_API_KEY: "test-only-private-key",
  OPENROUTER_MODEL: "inclusionai/ling-3.2-flash:free",
};
beforeEach(() => {
  request.mockReset();
});
afterEach(() => vi.useRealTimers());

const catalog = {
  data: [
    {
      id: "test/fast:free",
      pricing: { prompt: "0", completion: "0" },
      supported_parameters: [
        "structured_outputs",
        "response_format",
        "max_tokens",
        "reasoning",
        "temperature",
      ],
      reasoning: { mandatory: false },
      top_provider: { max_completion_tokens: 8192 },
    },
  ],
};
const automaticEnv = { ...env, OPENROUTER_MODEL: "openrouter/free" };
describe("realistic synthetic itinerary probe", () => {
  it("requires --run and validates the requested trip length before any request", async () => {
    expect(await runProbe(["--itinerary", "--days", "14"], {}, request)).toMatchObject({
      dryRun: true,
      requests: 0,
      dayCount: 14,
      batchCount: 5,
      maximumInferenceRequests: 5,
    });
    await expect(
      runProbe(["--itinerary", "--days", "15"], automaticEnv, request),
    ).rejects.toThrow();
    await expect(runProbe(["--days", "3"], automaticEnv, request)).rejects.toThrow("--itinerary");
    await expect(runProbe(["--itinerary", "--check-key"], automaticEnv, request)).rejects.toThrow(
      "separately",
    );
    expect(request).not.toHaveBeenCalled();
  });
  it.each([1, 3, 14])(
    "tests a complete %s-day itinerary with application prompts, schema, policy, model capabilities and batch sizes",
    async (days) => {
      request.mockImplementation(async (url, options) => {
        if (String(url).endsWith("/models")) {
          expect(options?.headers).toBeUndefined();
          return Response.json(catalog);
        }
        const body = JSON.parse(options!.body as string);
        const prompt = JSON.parse(body.messages[1].content);
        expect(tripInputSchema.safeParse(prompt.input).success).toBe(true);
        expect(prompt.dates.length).toBeLessThanOrEqual(3);
        expect(body.max_tokens).toBeLessThanOrEqual(8192);
        expect(body.model).toBe("test/fast:free");
        expect(body.reasoning).toEqual({ enabled: false, exclude: true });
        expect(body.provider).toMatchObject({
          data_collection: "allow",
          max_price: { prompt: 0, completion: 0 },
          zdr: false,
          sort: "latency",
        });
        return Response.json({
          model: body.model,
          choices: [
            {
              message: {
                content: JSON.stringify({
                  clarification: null,
                  limitations: [],
                  days: prompt.dates.map((date: string) => ({
                    date,
                    title: "Synthetic day",
                    activities: [
                      {
                        candidateId: prompt.candidates[0].id,
                        description: "A synthetic test stop.",
                        startTime: "09:00",
                        duration: 60,
                        cost: null,
                        costBasis: "person",
                      },
                    ],
                  })),
                }),
              },
            },
          ],
        });
      });
      const result = await runProbe(
        ["--run", "--itinerary", "--days", String(days)],
        automaticEnv,
        request,
      );
      expect(result).toMatchObject({
        outcome: "success",
        completedDays: days,
        requests: 1 + Math.ceil(days / 3),
      });
      expect(JSON.stringify(result)).not.toMatch(
        /Sample museum|Synthetic diagnostic data|test-only-private-key/,
      );
    },
  );
  it("reports model-policy incompatibility without silently using a mandatory-reasoning model", async () => {
    request.mockResolvedValue(
      Response.json({ data: [{ ...catalog.data[0], reasoning: { mandatory: true } }] }),
    );
    expect(await runProbe(["--run", "--itinerary"], automaticEnv, request)).toMatchObject({
      outcome: "no_suitable_models",
      requests: 1,
      completedDays: 0,
    });
    expect(request).toHaveBeenCalledOnce();
  });
  it("preserves timing and reasoning-presence metadata on timeouts without leaking reasoning text", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    request.mockResolvedValueOnce(Response.json(catalog)).mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"model":"test/fast:free","choices":[{"delta":{"reasoning":"secret internal reasoning"}}]}\n\n',
              ),
            );
          },
          cancel,
        }),
      ),
    );
    const result = runProbe(
      ["--run", "--itinerary"],
      { ...automaticEnv, LLM_FIRST_CONTENT_TIMEOUT_MS: "20" },
      request,
    );
    await vi.advanceTimersByTimeAsync(21);
    const value = await result;
    expect(value).toMatchObject({
      outcome: "timeout",
      completedDays: 0,
      attempts: [
        expect.objectContaining({
          timeoutPhase: "first_content",
          firstByteMs: expect.any(Number),
          firstFrameMs: expect.any(Number),
          reasoningObserved: true,
        }),
      ],
    });
    expect(JSON.stringify(value)).not.toContain("secret internal reasoning");
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("keeps privacy errors and opt-in redacted diagnostics visible instead of returning a basic plan as probe success", async () => {
    request.mockResolvedValueOnce(Response.json(catalog)).mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: 404,
            message: `No endpoints matching privacy policy ${env.OPENROUTER_API_KEY}`,
          },
        },
        { status: 404 },
      ),
    );
    const result = await runProbe(["--run", "--itinerary", "--show-error"], automaticEnv, request);
    expect(result).toMatchObject({
      outcome: "provider_error",
      requests: 2,
      attempts: [
        expect.objectContaining({
          status: 404,
          reasons: expect.arrayContaining(["privacy_policy"]),
          errorMessage: expect.stringContaining("[redacted]"),
        }),
      ],
    });
    expect(JSON.stringify(result)).not.toContain(env.OPENROUTER_API_KEY);
  });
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
      data_collection: "allow",
      max_price: { prompt: 0, completion: 0 },
    });
    expect(body.response_format.type).toBe("json_schema");
    expect(request.mock.calls[0][1]!.redirect).toBe("error");
  });
  it.each(["false", "true"])(
    "uses the same ZDR setting as the app (%s) with project collection settings",
    async (value) => {
      const configured = { ...env, OPENROUTER_REQUIRE_ZDR: value };
      const dryRun = await runProbe([], configured, request);
      expect(dryRun).toHaveProperty("provider.zdr", value === "true");
      expect(dryRun).toHaveProperty("provider.data_collection", "allow");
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
      provider: { zdr: false, data_collection: "allow" },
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
