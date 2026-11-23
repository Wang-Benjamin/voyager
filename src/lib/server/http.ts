import "server-only";
import { AppError } from "./errors";
import {
  readFailureDiagnostic,
  classifyProviderFailure,
  type ProviderDiagnostic,
} from "./provider-diagnostics";
import { ChatDecoder, ProviderBodyError, readChatBody, type ChatOptions } from "./chat-stream";

function providerLabel(url: string) {
  try {
    switch (new URL(url).hostname) {
      case "openrouter.ai":
        return "openrouter";
      case "api.geoapify.com":
        return "geoapify";
      case "maps.googleapis.com":
        return "google_maps";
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
function logFailure(
  url: string,
  status: number | null,
  diagnostic: ProviderDiagnostic,
  requestId?: string,
) {
  console.error(
    JSON.stringify({
      event: "provider_request_failed",
      provider: providerLabel(url),
      status,
      ...diagnostic,
      ...(requestId && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(requestId)
        ? { requestId }
        : {}),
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
function upstreamError(status: number, diagnostic: ProviderDiagnostic) {
  if (status === 429)
    return new AppError(
      429,
      "PROVIDER_LIMIT",
      "The travel service is busy or its free allowance is used up. Keep editing your trip and try again later.",
      true,
    );
  if (status === 404 && diagnostic.reasons.includes("privacy_policy"))
    return new AppError(
      503,
      "PROVIDER_POLICY",
      "The travel service isn't available with this app's privacy settings. The app owner needs to check its configuration.",
    );
  if (status === 400 && diagnostic.reasons.includes("reasoning_required"))
    return new AppError(
      503,
      "PROVIDER_SETUP",
      "The travel service settings aren't compatible with the selected model. The app owner needs to check its configuration.",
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
export class ProviderRequestError extends AppError {
  readonly diagnostic: ProviderDiagnostic;
  readonly contentReceived: boolean;
  readonly providerStatus: number;
  constructor(status: number, diagnostic: ProviderDiagnostic, contentReceived = false) {
    const mapped = upstreamError(status, diagnostic);
    super(mapped.status, mapped.code, mapped.message, mapped.retryable);
    this.diagnostic = diagnostic;
    this.contentReceived = contentReceived;
    this.providerStatus = status;
  }
}
export class ProviderTransportError extends AppError {
  readonly contentReceived: boolean;
  readonly timeoutPhase?: "first_content" | "idle_content" | "total";
  constructor(
    timedOut: boolean,
    contentReceived: boolean,
    phase?: "first_content" | "idle_content" | "total",
  ) {
    super(
      timedOut ? 504 : 502,
      timedOut ? "PROVIDER_TIMEOUT" : "PROVIDER_UNAVAILABLE",
      timedOut
        ? "AI planning is taking longer than expected. Your preferences are kept here. Please try again."
        : "The AI service is unavailable right now. Please try again later.",
      true,
    );
    this.contentReceived = contentReceived;
    this.timeoutPhase = phase;
  }
}
export class ProviderResponseError extends AppError {
  readonly reason: string;
  readonly contentReceived: boolean;
  constructor(reason: string, contentReceived = false) {
    super(
      502,
      "PROVIDER_RESPONSE",
      "The travel service's response was incomplete. Your preferences are kept here. Please try again.",
      true,
    );
    this.reason = reason;
    this.contentReceived = contentReceived;
  }
}
function transportError(
  url: string,
  status: number | null,
  error: unknown,
  signal: AbortSignal,
  requestId?: string,
  contentReceived = false,
  phase?: "first_content" | "idle_content" | "total",
) {
  const timedOut =
    signal.reason?.name === "TimeoutError" ||
    (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name));
  logFailure(url, status, { reasons: [timedOut ? "timeout" : "network_error"] }, requestId);
  return new ProviderTransportError(timedOut, contentReceived, phase);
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
  let headersMs: number | undefined;
  let firstByteMs: number | undefined;
  let firstFrameMs: number | undefined;
  let responseType: "sse" | "json" | "other" | undefined;
  let timeoutPhase: "first_content" | "idle_content" | "total" | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number, phase: "first_content" | "idle_content") => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timeoutPhase = phase;
      contentDeadline.abort(new DOMException("Provider content deadline exceeded", "TimeoutError"));
    }, ms);
  };
  const decoder = new ChatDecoder(
    (content) => {
      firstContentMs ??= Math.round(performance.now() - started);
      if (mode === "chat-stream") arm(chat.idleTimeout ?? timeout, "idle_content");
      chat.onContent?.(content);
    },
    () => {
      firstFrameMs ??= Math.round(performance.now() - started);
    },
  );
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
      headersMs = Math.round(performance.now() - started);
      const contentType = response.headers.get("Content-Type") ?? "";
      responseType = contentType.includes("text/event-stream")
        ? "sse"
        : contentType.includes("application/json")
          ? "json"
          : "other";
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw transportError(url, null, error, signal, chat.requestId, false, timeoutPhase);
    }
    if (!response.ok) {
      let diagnostic: ProviderDiagnostic;
      try {
        diagnostic = await readFailureDiagnostic(response, signal);
      } catch (error) {
        if (options.signal?.aborted) throw error;
        throw transportError(url, response.status, error, signal, chat.requestId);
      }
      logFailure(url, response.status, diagnostic, chat.requestId);
      throw new ProviderRequestError(response.status, diagnostic);
    }
    let data: unknown;
    try {
      data =
        mode === "chat-stream"
          ? await readChatBody(response, signal, decoder, () => {
              firstByteMs ??= Math.round(performance.now() - started);
            })
          : JSON.parse(await readBody(response, signal, 2 * 1024 * 1024));
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (
        signal.aborted ||
        (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))
      )
        throw transportError(
          url,
          response.status,
          error,
          signal,
          chat.requestId,
          firstContentMs !== undefined,
          timeoutPhase,
        );
      const reason =
        error instanceof ProviderBodyError
          ? error.reason
          : error instanceof SyntaxError
            ? "invalid_json_response"
            : "interrupted_response";
      logFailure(url, response.status, { reasons: [reason] }, chat.requestId);
      throw new ProviderResponseError(reason, firstContentMs !== undefined);
    }
    if (mode === "chat-stream" && record(data).error) {
      const failure = record(record(data).error);
      const diagnostic = classifyProviderFailure(data, response.status, response.headers);
      logFailure(url, response.status, diagnostic, chat.requestId);
      throw new ProviderRequestError(
        typeof failure.code === "number" ? failure.code : 502,
        diagnostic,
        firstContentMs !== undefined,
      );
    }
    return data as T;
  } finally {
    clearTimeout(timer);
    if (mode === "chat-stream") {
      if (signal.aborted && signal.reason?.name === "TimeoutError") timeoutPhase ??= "total";
      chat.onMetrics?.({
        ...decoder.metrics,
        headersMs,
        firstByteMs,
        firstFrameMs,
        responseType,
        firstContentMs,
        durationMs: Math.round(performance.now() - started),
        ...(timeoutPhase ? { timeoutPhase } : {}),
      });
    }
  }
}
