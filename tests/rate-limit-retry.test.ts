import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { retryRateLimit } from "@/lib/server/rate-limit-retry";
import { ProviderRequestError } from "@/lib/server/http";
import { AppError } from "@/lib/server/errors";
import type { ProviderDiagnostic } from "@/lib/server/provider-diagnostics";

function limited(extra: Partial<ProviderDiagnostic> = {}, contentReceived = false) {
  return new ProviderRequestError(429, { reasons: ["rate_limit"], ...extra }, contentReceived);
}
function options() {
  return {
    signal: new AbortController().signal,
    deadlineAt: performance.now() + 90000,
    maxRetries: 2,
    state: { used: 0 },
    onRetry: vi.fn(),
  };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
});
afterEach(() => vi.useRealTimers());

describe("bounded 429 retries", () => {
  it("uses exponential backoff and stops after two retries", async () => {
    const error = limited();
    const request = vi.fn().mockRejectedValue(error);
    const config = options();
    const result = expect(retryRateLimit(request, config)).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    await result;
    expect(request).toHaveBeenCalledTimes(3);
    expect(config.onRetry.mock.calls).toEqual([
      [1, 1000],
      [2, 2000],
    ]);
  });
  it.each(["retry_after", "reset", "both"])("honors the longest %s hint", async (hint) => {
    const diagnostic: Partial<ProviderDiagnostic> = {
      ...(hint !== "reset" ? { retryAfterSeconds: 3 } : {}),
      ...(hint !== "retry_after"
        ? { rateLimit: { remaining: 0, resetAt: new Date(Date.now() + 5000).toISOString() } }
        : {}),
    };
    const delay = hint === "retry_after" ? 3000 : 5000;
    const request = vi.fn().mockRejectedValueOnce(limited(diagnostic)).mockResolvedValue("ok");
    const result = retryRateLimit(request, options());
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("ok");
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("keeps jitter positive without shortening provider hints", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.999);
    const config = options();
    const request = vi
      .fn()
      .mockRejectedValueOnce(limited({ retryAfterSeconds: 2 }))
      .mockResolvedValue("ok");
    const result = retryRateLimit(request, config);
    await vi.advanceTimersByTimeAsync(2249);
    await result;
    expect(config.onRetry).toHaveBeenCalledWith(1, 2249);
  });
  it("shares the retry allowance across validation attempts", async () => {
    const config = options();
    const first = vi.fn().mockRejectedValueOnce(limited()).mockResolvedValue("invalid schema");
    const firstResult = retryRateLimit(first, config);
    await vi.advanceTimersByTimeAsync(1000);
    await firstResult;
    const second = vi.fn().mockRejectedValue(limited());
    const secondResult = expect(retryRateLimit(second, config)).rejects.toHaveProperty(
      "code",
      "PROVIDER_LIMIT",
    );
    await vi.advanceTimersByTimeAsync(2000);
    await secondResult;
    expect(config.state.used).toBe(2);
    expect(second).toHaveBeenCalledTimes(2);
  });
  it.each([0, 10500, 60000])(
    "does not retry beyond the remaining deadline (%s ms)",
    async (remaining) => {
      const request = vi.fn().mockRejectedValue(limited({ retryAfterSeconds: 60 }));
      const config = { ...options(), deadlineAt: performance.now() + remaining };
      await expect(retryRateLimit(request, config)).rejects.toHaveProperty(
        "code",
        "PROVIDER_LIMIT",
      );
      expect(request).toHaveBeenCalledTimes(1);
      expect(config.onRetry).not.toHaveBeenCalled();
    },
  );
  it.each([
    limited({ reasons: ["rate_limit", "daily_limit"] }),
    limited({ retryBlocked: true }),
    limited({}, true),
    new ProviderRequestError(401, { reasons: ["authentication"] }),
    new AppError(429, "DAILY_LIMIT", "App quota exceeded"),
    new Error("Network failure"),
  ])("does not retry nontransient, local, or partial-content errors", async (error) => {
    const request = vi.fn().mockRejectedValue(error);
    await expect(retryRateLimit(request, options())).rejects.toBe(error);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("cancels a pending wait without starting another request", async () => {
    const controller = new AbortController();
    const request = vi.fn().mockRejectedValue(limited());
    const result = expect(
      retryRateLimit(request, { ...options(), signal: controller.signal }),
    ).rejects.toHaveProperty("name", "AbortError");
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await result;
    await vi.advanceTimersByTimeAsync(10000);
    expect(request).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("supports explicitly disabling retries", async () => {
    const request = vi.fn().mockRejectedValue(limited());
    await expect(retryRateLimit(request, { ...options(), maxRetries: 0 })).rejects.toHaveProperty(
      "code",
      "PROVIDER_LIMIT",
    );
    expect(request).toHaveBeenCalledTimes(1);
  });
});
