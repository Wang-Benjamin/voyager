const diagnosticReasons = {
  no_eligible_endpoint:
    /no endpoints|no providers|no available providers|0 endpoints|no (?:available |eligible |compatible |suitable )?models(?: available| found| match| support| meet| satisfy| to route)/i,
  privacy_policy: /data polic|privacy|zero.data.retention|\bzdr\b|training|guardrail/i,
  structured_output: /json.schema|response_format|structured.output|schema/i,
  reasoning_required:
    /reasoning (?:is )?(?:mandatory|required)|reasoning.{0,100}cannot be disabled/i,
  invalid_parameter: /invalid.argument|invalid.request|unsupported|unrecognized|unknown parameter/i,
  token_limit: /context.length|max_tokens|max_completion_tokens|token.limit/i,
  model_unavailable:
    /model.not.found|not a valid model (?:id|identifier)|model.*(?:unavailable|does not exist|not supported)/i,
  price_filter: /max_price|price.limit|price.filter/i,
  billing: /insufficient.credits|payment|credit.balance|billing/i,
  rate_limit: /rate.limit|too many requests|quota|resource.exhausted/i,
  daily_limit: /daily.limit|requests.per.day|per.day.limit|free.model.daily/i,
  token_rate_limit: /tokens.per.minute|tokens.per.second|\btpm\b|token.rate.limit/i,
  provider_overloaded: /overload|at capacity|capacity.exceed/i,
  authentication: /api.key|authentication|unauthorized|forbidden/i,
};
const diagnosticCodes = new Set([
  "invalid_request_error",
  "invalid_request",
  "invalid_json_schema",
  "invalid_api_key",
  "insufficient_quota",
  "rate_limit_exceeded",
  "rate_limited",
  "rate_limit",
  "overloaded",
  "model_not_found",
  "context_length_exceeded",
  "max_tokens_exceeded",
  "token_limit_exceeded",
  "string_too_long",
  "authentication",
  "permission_denied",
  "payment_required",
  "invalid_prompt",
  "not_found",
  "precondition_failed",
  "payload_too_large",
  "unprocessable",
  "refusal",
  "timeout",
  "unmapped",
  "provider_error",
  "provider_overloaded",
  "provider_unavailable",
  "no_available_provider",
  "content_policy_violation",
  "server",
  "INVALID_ARGUMENT",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
]);
const limitSources = new Set([
  "openrouter_guardrail_budget",
  "openrouter_workspace_budget",
  "openrouter_key_limit",
  "openrouter_in_flight_budget",
  "openrouter_credits",
]);
const providerNames = new Set([
  "Baidu",
  "Baidu Qianfan",
  "Liquid",
  "Ant Digital",
  "Particle AI",
  "NVIDIA",
  "OpenAI",
  "Anthropic",
  "Google",
  "Google AI Studio",
  "Groq",
  "Cerebras",
  "Chutes",
  "DeepInfra",
  "Fireworks",
  "Together",
  "SambaNova",
  "Novita",
  "SiliconFlow",
  "Azure",
  "DeepSeek",
  "Mistral",
  "xAI",
]);
export type ProviderDiagnostic = {
  reasons: string[];
  providerCode?: string | number;
  errorType?: string;
  upstreamCode?: string | number;
  upstreamProvider?: string;
  generationId?: string;
  limitSource?: string;
  retryAfterSeconds?: number;
  retryBlocked?: boolean;
  rateLimit?: { limit?: number; remaining?: number; resetAt?: string };
};
export function diagnosticRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function safeCode(value: unknown) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599)
    return value;
  if (typeof value === "string" && diagnosticCodes.has(value)) return value;
}
function count(value: string | null) {
  if (value !== null && /^\d{1,10}$/.test(value)) {
    const number = Number(value);
    if (number <= 1000000000) return number;
  }
}
function headerDiagnostic(headers: Headers, now: number): Partial<ProviderDiagnostic> {
  const result: Partial<ProviderDiagnostic> = {};
  const retry = headers.get("retry-after");
  if (retry !== null) {
    let seconds: number | undefined;
    if (/^\d{1,15}$/.test(retry)) seconds = Number(retry);
    else if (
      /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retry)
    )
      seconds = Math.max(0, Math.ceil((Date.parse(retry) - now) / 1000));
    if (seconds !== undefined && Number.isFinite(seconds)) {
      if (seconds <= 604800) result.retryAfterSeconds = seconds;
      else result.retryBlocked = true;
    }
  }
  const limit = count(headers.get("x-ratelimit-limit"));
  const remaining = count(headers.get("x-ratelimit-remaining"));
  const reset = headers.get("x-ratelimit-reset");
  const resetMs = reset !== null && /^\d{13}$/.test(reset) ? Number(reset) : NaN;
  const resetAt =
    resetMs >= 1577836800000 && resetMs <= now + 604800000
      ? new Date(resetMs).toISOString()
      : undefined;
  if (remaining === 0 && resetMs > now + 604800000) result.retryBlocked = true;
  if (limit !== undefined || remaining !== undefined || resetAt !== undefined)
    result.rateLimit = {
      ...(limit !== undefined ? { limit } : {}),
      ...(remaining !== undefined ? { remaining } : {}),
      ...(resetAt !== undefined ? { resetAt } : {}),
    };
  return result;
}
export function classifyProviderFailure(
  payload: unknown,
  status: number,
  headers = new Headers(),
  now = Date.now(),
): ProviderDiagnostic {
  const data = diagnosticRecord(payload);
  const error = Object.keys(diagnosticRecord(data.error)).length
    ? diagnosticRecord(data.error)
    : data;
  const metadata = diagnosticRecord(error.metadata);
  const raw = metadata.raw;
  const rawText = typeof raw === "string" ? raw.slice(0, 8192) : "";
  let rawRecord = diagnosticRecord(raw);
  try {
    if (rawText) rawRecord = diagnosticRecord(JSON.parse(rawText));
  } catch {}
  const rawError = diagnosticRecord(rawRecord.error);
  const signals = [
    error.message,
    error.code,
    error.status,
    data.error,
    metadata.failed_routing_step,
    metadata.error_type,
    metadata.provider_code,
    rawText,
    rawRecord.message,
    rawError.message,
  ];
  if (Array.isArray(metadata.ineligibility_reasons))
    signals.push(
      ...metadata.ineligibility_reasons.slice(0, 20).map((value) => diagnosticRecord(value).reason),
    );
  const message = signals
    .filter((value) => typeof value === "string")
    .map((value) => value.slice(0, 8192))
    .join(" ");
  const reasons = Object.entries(diagnosticReasons)
    .filter(([, pattern]) => pattern.test(message))
    .map(([reason]) => reason);
  if ((status === 429 || error.code === 429) && !reasons.includes("rate_limit"))
    reasons.push("rate_limit");
  const result: ProviderDiagnostic = {
    reasons: reasons.length ? reasons : ["unclassified_error"],
    ...headerDiagnostic(headers, now),
  };
  const providerCode = safeCode(error.code ?? error.status);
  if (providerCode !== undefined) result.providerCode = providerCode;
  if (typeof metadata.error_type === "string" && diagnosticCodes.has(metadata.error_type))
    result.errorType = metadata.error_type;
  const upstreamCode = safeCode(metadata.provider_code);
  if (upstreamCode !== undefined) result.upstreamCode = upstreamCode;
  const provider = metadata.provider_name ?? data.provider;
  if (typeof provider === "string" && providerNames.has(provider))
    result.upstreamProvider = provider;
  const id = data.id ?? metadata.generation_id;
  if (typeof id === "string" && /^gen-\d{8,16}-[a-zA-Z0-9]{6,80}$/.test(id))
    result.generationId = id;
  if (typeof metadata.limit_source === "string" && limitSources.has(metadata.limit_source))
    result.limitSource = metadata.limit_source;
  return result;
}

export async function readFailureDiagnostic(
  response: Response,
  signal?: AbortSignal,
  onErrorMessage?: (message: string) => void,
): Promise<ProviderDiagnostic> {
  signal?.throwIfAborted();
  const base = classifyProviderFailure({}, response.status, response.headers);
  const failed = (reason: string): ProviderDiagnostic => ({
    ...base,
    reasons: [...base.reasons.filter((item) => item !== "unclassified_error"), reason],
  });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = response.body?.getReader();
  } catch {
    return failed("unreadable_error_response");
  }
  if (!reader) return failed("empty_error_response");
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  let stopped = false;
  const timer = setTimeout(() => {
    stopped = true;
    void reader.cancel().catch(() => {});
  }, 1500);
  try {
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8192) {
        void reader.cancel().catch(() => {});
        return failed("error_body_too_large");
      }
      text += decoder.decode(value, { stream: true });
    }
    if (stopped) return failed("error_body_timeout");
    text += decoder.decode();
    if (!text.trim()) return failed("empty_error_response");
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return failed("non_json_error_response");
    }
    const record = diagnosticRecord(data);
    const message = diagnosticRecord(record.error).message ?? record.message;
    if (typeof message === "string") onErrorMessage?.(message.slice(0, 8192));
    return classifyProviderFailure(data, response.status, response.headers);
  } catch {
    if (signal?.aborted) throw signal.reason;
    return failed(stopped ? "error_body_timeout" : "unreadable_error_response");
  } finally {
    signal?.removeEventListener("abort", abort);
    clearTimeout(timer);
    reader.releaseLock();
  }
}
