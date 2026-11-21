import "server-only";
import { AppError } from "./errors";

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

export async function providerJson<T>(
  url: string,
  options: RequestInit = {},
  timeout = 12000,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(timeout),
      cache: "no-store",
      redirect: "error",
    });
  } catch (error) {
    const timedOut = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name);
    logFailure(url, null, { reasons: [timedOut ? "timeout" : "network_error"] });
    if (timedOut)
      throw new AppError(
        504,
        "PROVIDER_TIMEOUT",
        "The travel service took too long. Your trip is unchanged. Try again in a moment.",
        true,
      );
    throw new AppError(
      502,
      "PROVIDER_UNAVAILABLE",
      "The travel service is unavailable right now. Please try again later.",
      true,
    );
  }
  if (!response.ok) {
    logFailure(url, response.status, await failureDiagnostic(response));
    if (response.status === 429)
      throw new AppError(
        429,
        "PROVIDER_LIMIT",
        "The travel service is busy or its free allowance is used up. Keep editing your trip and try again later.",
        true,
      );
    if ([401, 403, 402].includes(response.status))
      throw new AppError(
        503,
        "PROVIDER_SETUP",
        "This service isn't ready yet. The app owner needs to check its configuration.",
      );
    throw new AppError(
      502,
      "PROVIDER_FAILED",
      "The travel service couldn't complete this request. Please try again.",
      true,
    );
  }
  try {
    return (await response.json()) as T;
  } catch {
    logFailure(url, response.status, { reasons: ["invalid_json_response"] });
    throw new AppError(
      502,
      "PROVIDER_RESPONSE",
      "The travel service returned an unreadable response. Please try again.",
      true,
    );
  }
}
