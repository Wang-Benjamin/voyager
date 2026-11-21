import "server-only";
import { AppError } from "./errors";
import { ChatDecoder, ProviderBodyError, readChatBody, type ChatOptions } from "./chat-stream";

const diagnosticReasons = {
  no_eligible_endpoint: /no endpoints|no providers|no available providers|0 endpoints/i,
  privacy_policy: /data polic|privacy|zero.data.retention|\bzdr\b|training|guardrail/i,
  structured_output: /json.schema|response_format|structured.output|schema/i,
  invalid_parameter: /invalid.argument|invalid.request|unsupported|unrecognized|unknown parameter/i,
  token_limit: /context.length|max_tokens|max_completion_tokens|token.limit/i,
  model_unavailable: /model.not.found|model.*(?:unavailable|does not exist|not supported)/i,
  price_filter: /max_price|price.limit|price.filter/i,
  billing: /insufficient.credits|payment|credit.balance|billing/i,
  rate_limit: /rate.limit|too many requests|quota/i,
  authentication: /api.key|authentication|unauthorized|forbidden/i,
};
const diagnosticCodes = new Set([
  "invalid_request_error",
  "invalid_request",
  "invalid_json_schema",
  "invalid_api_key",
  "insufficient_quota",
  "rate_limit_exceeded",
  "model_not_found",
  "context_length_exceeded",
  "provider_error",
  "provider_unavailable",
  "no_available_provider",
  "content_policy_violation",
  "INVALID_ARGUMENT",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
]);
function providerLabel(url: string) {
  try {
    switch (new URL(url).hostname) {
      case "openrouter.ai":
        return "openrouter";
      case "api.geoapify.com":
        return "geoapify";
      case "places.googleapis.com":
        return "google_places";
      case "routes.googleapis.com":
        return "google_routes";
    }
  } catch {}
  return "other";
}
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
async function failureDiagnostic(response: Response) {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = response.body?.getReader();
  } catch {
    return { reasons: ["unreadable_error_response"] };
  }
  if (!reader) return { reasons: ["empty_error_response"] };
  let stopReason: string | undefined;
  const timer = setTimeout(() => {
    stopReason = "error_body_timeout";
    void reader.cancel().catch(() => {});
  }, 1500);
  try {
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8192) {
        void reader.cancel().catch(() => {});
        return { reasons: ["error_body_too_large"] };
      }
      text += decoder.decode(value, { stream: true });
    }
    if (stopReason) return { reasons: [stopReason] };
    text += decoder.decode();
    if (!text.trim()) return { reasons: ["empty_error_response"] };
    let payload: Record<string, unknown>;
    try {
      payload = record(JSON.parse(text));
    } catch {
      return { reasons: ["non_json_error_response"] };
    }
    const error = Object.keys(record(payload.error)).length ? record(payload.error) : payload;
    const metadata = record(error.metadata);
    const signals = [
      error.message,
      error.code,
      error.status,
      payload.error,
      metadata.failed_routing_step,
    ];
    if (Array.isArray(metadata.ineligibility_reasons))
      signals.push(
        ...metadata.ineligibility_reasons.slice(0, 20).map((value) => record(value).reason),
      );
    const message = signals.filter((value) => typeof value === "string").join(" ");
    // Only fixed classifications and allowlisted codes leave the error response.
    const reasons = Object.entries(diagnosticReasons)
      .filter(([, pattern]) => pattern.test(message))
      .map(([reason]) => reason);
    const code = error.code ?? error.status;
    const providerCode =
      typeof code === "number" && Number.isInteger(code) && code >= 100 && code <= 599
        ? code
        : typeof code === "string" && diagnosticCodes.has(code)
          ? code
          : undefined;
    return { reasons: reasons.length ? reasons : ["unclassified_error"], providerCode };
  } catch {
    return { reasons: [stopReason ?? "unreadable_error_response"] };
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}
function logFailure(
  url: string,
  status: number | null,
  diagnostic: { reasons: string[]; providerCode?: string | number },
) {
  console.error(
    JSON.stringify({
      event: "provider_request_failed",
      provider: providerLabel(url),
      status,
      ...diagnostic,
    }),
  );
}

async function readBody(response: Response, signal: AbortSignal, maximumBytes: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new ProviderBodyError("empty_response");
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    signal.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximumBytes) {
        void reader.cancel().catch(() => {});
        throw new ProviderBodyError("response_too_large");
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}
export function parseChatResponse(text: string): unknown {
  const decoder = new ChatDecoder();
  decoder.push(text);
  return decoder.result();
}
function upstreamError(status: number) {
  if (status === 429)
    return new AppError(
      429,
      "PROVIDER_LIMIT",
      "The travel service is busy or its free allowance is used up. Keep editing your trip and try again later.",
      true,
    );
  if ([401, 402, 403].includes(status))
    return new AppError(
      503,
      "PROVIDER_SETUP",
      "This service isn't ready yet. The app owner needs to check its configuration.",
    );
  return new AppError(
    502,
    "PROVIDER_FAILED",
    "The travel service couldn't complete this request. Please try again.",
    true,
  );
}
function transportError(url: string, status: number | null, error: unknown, signal: AbortSignal) {
  const timedOut =
    signal.reason?.name === "TimeoutError" ||
    (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name));
  logFailure(url, status, { reasons: [timedOut ? "timeout" : "network_error"] });
  return timedOut
    ? new AppError(
        504,
        "PROVIDER_TIMEOUT",
        "The travel service stopped responding. Your preferences are kept here. Please try again in a moment.",
        true,
      )
    : new AppError(
        502,
        "PROVIDER_UNAVAILABLE",
        "The travel service is unavailable right now. Please try again later.",
        true,
      );
}
export async function providerJson<T>(
  url: string,
  options: RequestInit = {},
  timeout = 12000,
  mode: "json" | "chat-stream" = "json",
  chat: ChatOptions = {},
): Promise<T> {
  const started = performance.now();
  const contentDeadline = new AbortController();
  let firstContentMs: number | undefined;
  let timeoutPhase: "first_content" | "idle_content" | "total" | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number, phase: "first_content" | "idle_content") => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timeoutPhase = phase;
      contentDeadline.abort(new DOMException("Provider content deadline exceeded", "TimeoutError"));
    }, ms);
  };
  const decoder = new ChatDecoder((content) => {
    firstContentMs ??= Math.round(performance.now() - started);
    if (mode === "chat-stream") arm(chat.idleTimeout ?? timeout, "idle_content");
    chat.onContent?.(content);
  });
  if (mode === "chat-stream") arm(chat.firstContentTimeout ?? timeout, "first_content");
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout), contentDeadline.signal])
    : AbortSignal.any([AbortSignal.timeout(timeout), contentDeadline.signal]);
  try {
    const headers = new Headers(options.headers);
    if (!headers.has("Accept"))
      headers.set("Accept", mode === "chat-stream" ? "text/event-stream" : "application/json");
    let response: Response;
    try {
      response = await fetch(url, {
        ...options,
        headers,
        signal,
        cache: "no-store",
        redirect: "error",
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw transportError(url, null, error, signal);
    }
    if (!response.ok) {
      logFailure(url, response.status, await failureDiagnostic(response));
      throw upstreamError(response.status);
    }
    let data: unknown;
    try {
      data =
        mode === "chat-stream"
          ? await readChatBody(response, signal, decoder)
          : JSON.parse(await readBody(response, signal, 2 * 1024 * 1024));
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (
        signal.aborted ||
        (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))
      )
        throw transportError(url, response.status, error, signal);
      const reason =
        error instanceof ProviderBodyError
          ? error.reason
          : error instanceof SyntaxError
            ? "invalid_json_response"
            : "interrupted_response";
      logFailure(url, response.status, { reasons: [reason] });
      throw new AppError(
        502,
        "PROVIDER_RESPONSE",
        reason === "output_truncated"
          ? "The suggested trip was too long to finish. Try planning fewer days at a time."
          : "The travel service's response was incomplete. Your preferences are kept here. Please try again.",
        true,
      );
    }
    if (mode === "chat-stream" && record(data).error) {
      const failure = record(record(data).error);
      logFailure(url, response.status, await failureDiagnostic(Response.json({ error: failure })));
      throw upstreamError(typeof failure.code === "number" ? failure.code : 502);
    }
    return data as T;
  } finally {
    clearTimeout(timer);
    if (mode === "chat-stream") {
      if (signal.aborted && signal.reason?.name === "TimeoutError") timeoutPhase ??= "total";
      chat.onMetrics?.({
        ...decoder.metrics,
        firstContentMs,
        durationMs: Math.round(performance.now() - started),
        ...(timeoutPhase ? { timeoutPhase } : {}),
      });
    }
  }
}
