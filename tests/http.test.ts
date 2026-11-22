import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { providerJson } from "@/lib/server/http";
import { errorResponse } from "@/lib/server/errors";

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const logs = () => vi.mocked(console.error).mock.calls.map(([message]) => JSON.parse(message));

describe("provider failure diagnostics", () => {
  it("collects usage after a truncated finish frame without exposing partial output or reasoning", async () => {
    vi.useFakeTimers();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(value) {
            controller = value;
          },
          cancel,
        }),
      ),
    );
    const metrics = vi.fn();
    const result = expect(
      providerJson("https://openrouter.ai/api/v1/chat/completions", {}, 10000, "chat-stream", {
        onMetrics: metrics,
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_RESPONSE", reason: "output_truncated" });
    controller.enqueue(
      new TextEncoder().encode(
        'data: {"choices":[{"delta":{"content":"partial", "reasoning":"private thought"},"finish_reason":"length"}]}\n\n',
      ),
    );
    await vi.advanceTimersByTimeAsync(10);
    controller.enqueue(
      new TextEncoder().encode(
        'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":2100,"completion_tokens_details":{"reasoning_tokens":1800}}}\n\ndata: [DONE]\n\n',
      ),
    );
    await result;
    expect(metrics).toHaveBeenCalledWith(
      expect.objectContaining({
        finishReason: "length",
        completionTokens: 2100,
        reasoningTokens: 1800,
      }),
    );
    expect(cancel).toHaveBeenCalledOnce();
    expect(JSON.stringify(logs())).not.toMatch(/partial|private thought/);
  });
  it("bounds the wait for a missing usage footer after a known truncated finish", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode('data: {"choices":[{"finish_reason":"length"}]}\n\n'),
            );
          },
          cancel,
        }),
      ),
    );
    const result = expect(
      providerJson("https://openrouter.ai/api/v1/chat/completions", {}, 10000, "chat-stream"),
    ).rejects.toMatchObject({ reason: "output_truncated" });
    await vi.advanceTimersByTimeAsync(1001);
    await result;
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("reports mandatory-reasoning conflicts as nonretryable configuration errors", async () => {
    fetchMock.mockResolvedValue(
      Response.json(
        {
          error: {
            code: 400,
            message: "Reasoning is mandatory for this endpoint and cannot be disabled.",
          },
        },
        { status: 400 },
      ),
    );
    await expect(
      providerJson("https://openrouter.ai/api/v1/chat/completions", {}, 12000, "chat-stream"),
    ).rejects.toMatchObject({ code: "PROVIDER_SETUP", status: 503, retryable: false });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(logs()[0]).toMatchObject({ status: 400, reasons: ["reasoning_required"] });
    expect(JSON.stringify(logs())).not.toContain("Reasoning is mandatory");
  });
  it("captures typed upstream throttling and safe headers without logging raw provider details", async () => {
    const requestId = "47e93890-60f9-4a5b-ac2f-d90730e6c3b8";
    const generationId = "gen-1795285108-4BqNbhTCDNi4Suwf8iGw";
    const reset = Date.now() + 60000;
    fetchMock.mockResolvedValue(
      Response.json(
        {
          id: generationId,
          error: {
            code: 429,
            message: "Provider returned error",
            metadata: {
              error_type: "rate_limit_exceeded",
              provider_code: "rate_limited",
              provider_name: "Ant Digital",
              raw: "Daily limit exceeded; confidential preferences and secret-provider-key",
              original_request: "private trip",
            },
          },
        },
        {
          status: 429,
          headers: {
            "Retry-After": "60",
            "X-RateLimit-Limit": "50",
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": String(reset),
            "X-Private": "secret-header-value",
          },
        },
      ),
    );
    await expect(
      providerJson("https://openrouter.ai/api/v1/chat/completions", {}, 12000, "chat-stream", {
        requestId,
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_LIMIT", status: 429 });
    expect(logs()[0]).toMatchObject({
      event: "provider_request_failed",
      requestId,
      provider: "openrouter",
      status: 429,
      providerCode: 429,
      errorType: "rate_limit_exceeded",
      upstreamCode: "rate_limited",
      upstreamProvider: "Ant Digital",
      generationId,
      reasons: expect.arrayContaining(["rate_limit", "daily_limit"]),
      retryAfterSeconds: 60,
      rateLimit: { limit: 50, remaining: 0, resetAt: new Date(reset).toISOString() },
    });
    expect(JSON.stringify(logs())).not.toMatch(/confidential|secret|private trip|original_request/);
  });
  it("preserves metadata, generation IDs and response headers on errors after HTTP 200", async () => {
    const id = "gen-1795285108-4BqNbhTCDNi4Suwf8iGw";
    fetchMock.mockResolvedValue(
      new Response(
        `data: ${JSON.stringify({ id, provider: "Ant Digital", error: { code: 429, message: "Provider returned error", metadata: { error_type: "rate_limit_exceeded", provider_code: "rate_limited" } } })}\n\n`,
        { headers: { "Retry-After": "25" } },
      ),
    );
    await expect(
      providerJson("https://openrouter.ai/api/v1/chat/completions", {}, 12000, "chat-stream"),
    ).rejects.toMatchObject({ code: "PROVIDER_LIMIT" });
    expect(logs()[0]).toMatchObject({
      status: 200,
      generationId: id,
      upstreamProvider: "Ant Digital",
      errorType: "rate_limit_exceeded",
      upstreamCode: "rate_limited",
      retryAfterSeconds: 25,
    });
  });
  it("keeps safe rate-limit headers when the error body is unreadable", async () => {
    fetchMock.mockResolvedValue(
      new Response("<html>private error page</html>", {
        status: 429,
        headers: { "Retry-After": "15", "X-RateLimit-Remaining": "0" },
      }),
    );
    await expect(
      providerJson("https://openrouter.ai/api/v1/chat/completions"),
    ).rejects.toMatchObject({ code: "PROVIDER_LIMIT" });
    expect(logs()[0]).toMatchObject({
      reasons: ["rate_limit", "non_json_error_response"],
      retryAfterSeconds: 15,
      rateLimit: { remaining: 0 },
    });
    expect(JSON.stringify(logs())).not.toContain("private error page");
  });
  it("delivers split UTF-8 deltas immediately and finishes at DONE without waiting for EOF", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(value) {
            controller = value;
          },
          cancel,
        }),
      ),
    );
    let first!: () => void;
    const received = new Promise<void>((resolve) => {
      first = resolve;
    });
    const content: string[] = [];
    const result = providerJson(
      "https://openrouter.ai/api/v1/chat/completions",
      {},
      1000,
      "chat-stream",
      {
        onContent(value) {
          content.push(value);
          first();
        },
      },
    );
    const bytes = new TextEncoder().encode(
      'data: {"model":"test/free","choices":[{"delta":{"content":"東京"}}]}\r\n\r\n',
    );
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    await received;
    expect(content).toEqual(["東京"]);
    controller.enqueue(
      new TextEncoder().encode(
        'data: {"usage":{"prompt_tokens":20,"completion_tokens":5,"completion_tokens_details":{"reasoning_tokens":0}},"choices":[]}\n\ndata: [DONE]\n\n',
      ),
    );
    await expect(result).resolves.toMatchObject({ choices: [{ message: { content: "東京" } }] });
    expect(cancel).toHaveBeenCalledOnce();
  });
  it.each(["first_content", "idle_content"] as const)(
    "does not let keepalives bypass the %s deadline",
    async (phase) => {
      vi.useFakeTimers();
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const cancel = vi.fn();
      fetchMock.mockResolvedValue(
        new Response(
          new ReadableStream({
            start(value) {
              controller = value;
            },
            cancel,
          }),
        ),
      );
      const metrics = vi.fn();
      const result = expect(
        providerJson("https://openrouter.ai/api/v1/chat/completions", {}, 1000, "chat-stream", {
          firstContentTimeout: 20,
          idleTimeout: 20,
          onMetrics: metrics,
        }),
      ).rejects.toMatchObject({ code: "PROVIDER_TIMEOUT" });
      if (phase === "idle_content")
        controller.enqueue(
          new TextEncoder().encode('data: {"choices":[{"delta":{"content":"start"}}]}\n\n'),
        );
      await vi.advanceTimersByTimeAsync(10);
      controller.enqueue(new TextEncoder().encode(": OPENROUTER PROCESSING\n\n"));
      await vi.advanceTimersByTimeAsync(11);
      await result;
      expect(metrics).toHaveBeenCalledWith(expect.objectContaining({ timeoutPhase: phase }));
      expect(cancel).toHaveBeenCalledOnce();
    },
  );
  it("enforces the total deadline even when content deadlines allow more time", async () => {
    fetchMock.mockResolvedValue(new Response(new ReadableStream()));
    const metrics = vi.fn();
    await expect(
      providerJson("https://openrouter.ai/api/v1/chat/completions", {}, 25, "chat-stream", {
        firstContentTimeout: 1000,
        idleTimeout: 1000,
        onMetrics: metrics,
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_TIMEOUT" });
    expect(metrics).toHaveBeenCalledWith(expect.objectContaining({ timeoutPhase: "total" }));
  });
  it("cancels an in-progress provider stream when its caller disconnects", async () => {
    const cancel = vi.fn();
    fetchMock.mockResolvedValue(new Response(new ReadableStream({ cancel })));
    const controller = new AbortController();
    const result = expect(
      providerJson(
        "https://openrouter.ai/api/v1/chat/completions",
        { signal: controller.signal },
        1000,
        "chat-stream",
      ),
    ).rejects.toHaveProperty("name", "AbortError");
    controller.abort();
    await result;
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("reports body timeouts as timeouts rather than unreadable JSON", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new DOMException("private details", "TimeoutError"));
          },
        }),
      ),
    );
    await expect(
      providerJson("https://openrouter.ai/api/v1/chat/completions"),
    ).rejects.toMatchObject({ code: "PROVIDER_TIMEOUT", status: 504 });
    expect(logs()[0]).toMatchObject({ provider: "openrouter", status: 200, reasons: ["timeout"] });
  });
  it("decodes OpenRouter keepalives and preserves errors sent after HTTP 200", async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(
          ': OPENROUTER PROCESSING\n\ndata: {"error":{"code":429,"message":"Rate limit; private request"}}\n\n',
          { headers: { "Content-Type": "text/event-stream" } },
        ),
    );
    await expect(
      providerJson("https://openrouter.ai/api/v1/chat/completions", {}, 12000, "chat-stream"),
    ).rejects.toMatchObject({ code: "PROVIDER_LIMIT", status: 429, contentReceived: false });
    expect(logs()[0]).toMatchObject({
      provider: "openrouter",
      status: 200,
      reasons: ["rate_limit"],
    });
    expect(JSON.stringify(logs())).not.toContain("private request");
  });
  it("marks errors after streamed content as unsafe to retry and keeps diagnostics off the client", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        'data: {"choices":[{"delta":{"content":"{\\\"days\\\":["}}]}\n\n' +
          'data: {"error":{"code":429,"message":"Rate limit","metadata":{"provider_name":"Particle AI"}}}\n\n',
        { headers: { "Retry-After": "2" } },
      ),
    );
    let failure: unknown;
    try {
      await providerJson("https://openrouter.ai/api/v1/chat/completions", {}, 12000, "chat-stream");
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: "PROVIDER_LIMIT",
      contentReceived: true,
      diagnostic: { retryAfterSeconds: 2, upstreamProvider: "Particle AI" },
    });
    const body = await errorResponse(failure, "test-request").json();
    expect(JSON.stringify(body)).not.toMatch(
      /diagnostic|Particle AI|retryAfterSeconds|contentReceived/,
    );
    expect(body.error.code).toBe("PROVIDER_LIMIT");
  });
  it("cancels error-body reads when the operation deadline expires", async () => {
    const cancel = vi.fn();
    fetchMock.mockResolvedValue(new Response(new ReadableStream({ cancel }), { status: 429 }));
    const controller = new AbortController();
    const result = expect(
      providerJson(
        "https://openrouter.ai/api/v1/chat/completions",
        { signal: controller.signal },
        1000,
        "chat-stream",
      ),
    ).rejects.toHaveProperty("name", "TimeoutError");
    await Promise.resolve();
    controller.abort(new DOMException("Total deadline", "TimeoutError"));
    await result;
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("classifies guardrail metadata without copying metadata into logs", async () => {
    fetchMock.mockResolvedValue(
      Response.json(
        {
          error: {
            code: 404,
            message: "No endpoints available",
            metadata: {
              failed_routing_step: "Filter by Guardrails",
              ineligibility_reasons: [
                { reason: "zdr-violation-by-account", detail: "private request" },
              ],
            },
          },
        },
        { status: 404 },
      ),
    );
    await expect(
      providerJson("https://openrouter.ai/api/v1/chat/completions"),
    ).rejects.toMatchObject({ code: "PROVIDER_POLICY", status: 503, retryable: false });
    expect(logs()).toEqual([
      {
        event: "provider_request_failed",
        provider: "openrouter",
        status: 404,
        providerCode: 404,
        reasons: ["no_eligible_endpoint", "privacy_policy"],
      },
    ]);
  });
  it("classifies routing and privacy failures without logging response or request data", async () => {
    const privateValue = "nut allergy and confidential family notes";
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: 404,
            message: `No endpoints found matching your data policy (Zero data retention). ${privateValue}`,
            metadata: { raw: "secret-provider-token", original_request: privateValue },
          },
        }),
        { status: 404 },
      ),
    );
    let failure: unknown;
    try {
      await providerJson("https://openrouter.ai/api/v1/chat/completions?key=private-query-key", {
        method: "POST",
        headers: { Authorization: "Bearer private-header-key" },
        body: privateValue,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "PROVIDER_POLICY", status: 503, retryable: false });
    expect(logs()).toEqual([
      {
        event: "provider_request_failed",
        provider: "openrouter",
        status: 404,
        providerCode: 404,
        reasons: ["no_eligible_endpoint", "privacy_policy"],
      },
    ]);
    const response = await errorResponse(failure, "test-request").json();
    expect(response.error.message).toBe(
      "The travel service isn't available with this app's privacy settings. The app owner needs to check its configuration.",
    );
    expect(JSON.stringify(response)).not.toContain("endpoints");
  });

  it("extracts fixed schema and parameter classifications from a Google error", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: 400,
            status: "INVALID_ARGUMENT",
            message: "Invalid argument: unsupported response_format json_schema",
          },
        }),
        { status: 400 },
      ),
    );
    await expect(
      providerJson("https://places.googleapis.com/v1/places:searchText"),
    ).rejects.toMatchObject({ code: "PROVIDER_FAILED" });
    expect(logs()[0]).toMatchObject({
      provider: "google_places",
      status: 400,
      providerCode: 400,
      reasons: ["structured_output", "invalid_parameter"],
    });
  });

  it.each([
    [401, "PROVIDER_SETUP", 503],
    [402, "PROVIDER_SETUP", 503],
    [403, "PROVIDER_SETUP", 503],
    [404, "PROVIDER_FAILED", 502],
    [429, "PROVIDER_LIMIT", 429],
    [500, "PROVIDER_FAILED", 502],
  ])("preserves error behavior for upstream HTTP %i", async (status, code, outwardStatus) => {
    fetchMock.mockResolvedValue(new Response("{}", { status }));
    await expect(
      providerJson("https://api.geoapify.com/v2/places?apiKey=private-key"),
    ).rejects.toMatchObject({ code, status: outwardStatus });
    expect(logs()).toEqual([
      {
        event: "provider_request_failed",
        provider: "geoapify",
        status,
        reasons: [status === 429 ? "rate_limit" : "unclassified_error"],
      },
    ]);
  });

  it("omits arbitrary error codes, metadata, and messages", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: "secret-token-123",
            message: "Private traveler preferences",
            metadata: { token: "private" },
          },
        }),
        { status: 400 },
      ),
    );
    await expect(
      providerJson("https://unknown-host.example/private-path?token=private"),
    ).rejects.toMatchObject({ code: "PROVIDER_FAILED" });
    expect(logs()).toEqual([
      {
        event: "provider_request_failed",
        provider: "other",
        status: 400,
        reasons: ["unclassified_error"],
      },
    ]);
  });

  it.each([
    ["<html>private-key and preferences</html>", "non_json_error_response"],
    ["", "empty_error_response"],
    ["x".repeat(9000), "error_body_too_large"],
  ])("handles non-JSON, empty, or oversized error bodies safely", async (body, reason) => {
    fetchMock.mockResolvedValue(new Response(body, { status: 502 }));
    await expect(
      providerJson("https://routes.googleapis.com/directions/v2:computeRoutes"),
    ).rejects.toMatchObject({ code: "PROVIDER_FAILED" });
    expect(logs()[0]).toEqual({
      event: "provider_request_failed",
      provider: "google_routes",
      status: 502,
      reasons: [reason],
    });
  });

  it("cancels stalled error bodies instead of delaying the error indefinitely", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    fetchMock.mockResolvedValue(new Response(new ReadableStream({ cancel }), { status: 500 }));
    const result = expect(
      providerJson("https://openrouter.ai/api/v1/chat/completions"),
    ).rejects.toMatchObject({ code: "PROVIDER_FAILED" });
    await vi.advanceTimersByTimeAsync(1500);
    await result;
    expect(cancel).toHaveBeenCalledOnce();
    expect(logs()[0].reasons).toEqual(["error_body_timeout"]);
  });

  it("preserves the provider failure when its error stream is unreadable", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("private response details"));
          },
        }),
        { status: 500 },
      ),
    );
    await expect(
      providerJson("https://openrouter.ai/api/v1/chat/completions"),
    ).rejects.toMatchObject({ code: "PROVIDER_FAILED" });
    expect(logs()[0].reasons).toEqual(["unreadable_error_response"]);
  });

  it("preserves the provider failure when its error stream is already locked", async () => {
    const response = new Response("private response details", { status: 500 });
    const reader = response.body!.getReader();
    fetchMock.mockResolvedValue(response);
    try {
      await expect(
        providerJson("https://openrouter.ai/api/v1/chat/completions"),
      ).rejects.toMatchObject({ code: "PROVIDER_FAILED" });
      expect(logs()[0].reasons).toEqual(["unreadable_error_response"]);
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
  });

  it.each([
    new DOMException("private timeout URL", "TimeoutError"),
    new Error("private network token"),
  ])("logs bounded network diagnostics without exception text", async (error) => {
    fetchMock.mockRejectedValue(error);
    await expect(
      providerJson("https://openrouter.ai/api/v1/chat/completions"),
    ).rejects.toMatchObject({
      code: error.name === "TimeoutError" ? "PROVIDER_TIMEOUT" : "PROVIDER_UNAVAILABLE",
    });
    expect(logs()[0]).toEqual({
      event: "provider_request_failed",
      provider: "openrouter",
      status: null,
      reasons: [error.name === "TimeoutError" ? "timeout" : "network_error"],
    });
  });

  it("logs invalid successful JSON without logging its content", async () => {
    fetchMock.mockResolvedValue(new Response("not-json-private-data", { status: 200 }));
    await expect(providerJson("https://api.geoapify.com/v1/geocode/search")).rejects.toMatchObject({
      code: "PROVIDER_RESPONSE",
    });
    expect(logs()[0]).toMatchObject({
      provider: "geoapify",
      status: 200,
      reasons: ["invalid_json_response"],
    });
  });

  it("leaves successful calls unchanged and emits no failure logs", async () => {
    fetchMock.mockResolvedValue(Response.json({ result: "ok" }));
    await expect(providerJson("https://openrouter.ai/api/v1/chat/completions")).resolves.toEqual({
      result: "ok",
    });
    expect(console.error).not.toHaveBeenCalled();
  });
});
