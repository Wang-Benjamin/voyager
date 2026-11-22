import "server-only";
import { ProviderRequestError } from "./http";

type RetryState = { used: number };
type RetryOptions = {
  signal: AbortSignal;
  deadlineAt: number;
  maxRetries: number;
  state: RetryState;
  onRetry?: (retry: number, delayMs: number) => void;
};
function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}
export async function retryRateLimit<T>(
  request: () => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const { signal, deadlineAt, state } = options;
  const maximum = Number.isInteger(options.maxRetries)
    ? Math.min(2, Math.max(0, options.maxRetries))
    : 0;
  while (true) {
    signal.throwIfAborted();
    try {
      return await request();
    } catch (error) {
      signal.throwIfAborted();
      if (
        !(error instanceof ProviderRequestError) ||
        error.code !== "PROVIDER_LIMIT" ||
        error.contentReceived ||
        error.diagnostic.retryBlocked ||
        state.used >= maximum ||
        error.diagnostic.reasons.includes("daily_limit")
      )
        throw error;
      const resetAt = error.diagnostic.rateLimit?.resetAt;
      const resetDelay =
        error.diagnostic.rateLimit?.remaining === 0 && resetAt
          ? Math.max(0, Date.parse(resetAt) - Date.now())
          : 0;
      const delay =
        Math.max(
          1000 * 2 ** state.used,
          (error.diagnostic.retryAfterSeconds ?? 0) * 1000,
          resetDelay,
        ) + Math.floor(Math.random() * 250);
      if (!Number.isFinite(delay) || delay + 10000 > deadlineAt - performance.now()) throw error;
      state.used++;
      options.onRetry?.(state.used, delay);
      await wait(delay, signal);
    }
  }
}
