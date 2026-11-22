import { pathToFileURL } from "node:url";
import nextEnv from "@next/env";
import { z } from "zod";
import { tripInputSchema } from "../src/lib/domain/schema.ts";
import { prepareModelInput, planningMessages } from "../src/lib/server/model-input.ts";
import { ChatDecoder, readChatBody, ProviderBodyError } from "../src/lib/server/chat-stream.ts";
import {
  classifyProviderFailure,
  readFailureDiagnostic,
  diagnosticRecord,
} from "../src/lib/server/provider-diagnostics.ts";
import {
  defaultPlanningModel,
  isFreeModel,
  freeModelProviderPreferences,
  reasoningPreferences,
  routingModels,
  selectPlanningModels,
  modelTimeouts,
} from "../src/lib/server/openrouter-config.ts";

export function parseProbeArgs(args) {
  let run = false;
  let checkKey = false;
  let help = false;
  let showError = false;
  let model;
  let itinerary = false;
  let days = 3;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--run") run = true;
    else if (args[index] === "--check-key") checkKey = true;
    else if (args[index] === "--help") help = true;
    else if (args[index] === "--show-error") showError = true;
    else if (args[index] === "--itinerary") itinerary = true;
    else if (args[index] === "--days" && args[index + 1]) {
      days = Number(args[++index]);
      if (!Number.isInteger(days) || days < 1 || days > 14) throw new Error("Use 1–14 days.");
    } else if (args[index] === "--model" && args[index + 1] && !model) model = args[++index];
    else
      throw new Error("Use --run, --check-key, --model <free-model-id>, --show-error, or --help.");
  }
  if (args.includes("--days") && !itinerary) throw new Error("Use --days with --itinerary.");
  return { run, checkKey, help, model, showError, itinerary, days };
}

export async function runItineraryProbe(options, env, request = fetch) {
  const configuredModel = options.model || env.OPENROUTER_MODEL?.trim() || defaultPlanningModel;
  const configured = routingModels(configuredModel, env.OPENROUTER_FALLBACK_MODELS);
  const provider = freeModelProviderPreferences(env);
  const base = officialBase(env.OPENROUTER_BASE_URL);
  const batches = Math.ceil(options.days / 3);
  const result = {
    event: "openrouter_probe",
    action: "synthetic_itinerary",
    configuredModel,
    dayCount: options.days,
    batchCount: batches,
    provider,
  };
  if (!options.run)
    return {
      ...result,
      dryRun: true,
      requests: 0,
      maximumInferenceRequests: batches,
      next: "Add --run to fetch public model metadata and make up to one synthetic request per batch. No retries or basic fallback are used.",
    };
  const key = env.OPENROUTER_API_KEY?.trim();
  if (!key || key.startsWith("replace_")) throw new Error("Set OPENROUTER_API_KEY first.");
  const started = performance.now();
  const timeouts = modelTimeouts(env);
  const total = AbortSignal.timeout(timeouts.totalMs);
  const attempts = [];
  let requests = 0;
  let completedDays = 0;
  const finish = (fields) => ({
    ...result,
    requests,
    completedDays,
    attempts,
    ...fields,
    durationMs: Math.round(performance.now() - started),
  });
  try {
    requests++;
    const catalogSignal = AbortSignal.any([total, AbortSignal.timeout(4000)]);
    const response = await request(`${base}/models`, {
      signal: catalogSignal,
      redirect: "error",
      cache: "no-store",
    });
    if (!response.ok)
      return finish({
        outcome: "catalog_error",
        status: response.status,
        ...(await readFailureDiagnostic(response, total)),
      });
    const models = selectPlanningModels(
      JSON.parse(await boundedText(response, catalogSignal)),
      configured,
    );
    if (!models.length) return finish({ outcome: "no_suitable_models" });
    const route = models[0];
    const dateAfter = (offset) => {
      const date = new Date("2030-06-01T12:00:00Z");
      date.setUTCDate(date.getUTCDate() + offset);
      return date.toISOString().slice(0, 10);
    };
    const dates = Array.from({ length: options.days }, (_, index) => dateAfter(index));
    const places = Array.from({ length: 18 }, (_, index) => ({
      id: `synthetic-${index}`,
      name: `Sample ${["museum", "park", "cafe"][index % 3]} ${index + 1}`,
      category: ["museum", "nature", "food"][index % 3],
      address: "Synthetic test location",
      location: { lat: 40 + index / 1000, lng: -74 + index / 1000 },
      hours: null,
      openingHours: null,
      source: {
        provider: "geoapify",
        id: `synthetic-${index}`,
        url: "https://example.test",
        retrievedAt: "2030-01-01T00:00:00Z",
      },
    }));
    const previousStops = [];
    for (let batch = 0; batch < batches; batch++) {
      const batchDates = dates.slice(batch * 3, (batch + 1) * 3);
      const input = {
        destination: "Sample city (synthetic test)",
        startDate: batchDates[0],
        endDate: batchDates.at(-1),
        travelers: 2,
        budget:
          (Math.floor((60000 * (batch * 3 + batchDates.length)) / dates.length) -
            Math.floor((60000 * batch * 3) / dates.length)) /
          100,
        currency: "USD",
        budgetBasis: "group",
        interests: ["museum", "nature", "food"],
        dietary: "",
        pace: "moderate",
        transport: "transit",
        accessibility: "",
        notes: "Synthetic diagnostic data.",
      };
      const prepared = prepareModelInput(tripInputSchema.parse(input), places, batchDates);
      const attemptStarted = performance.now();
      const local = new AbortController();
      let timeoutPhase = "first_content";
      let firstContentMs;
      let firstByteMs;
      let firstFrameMs;
      let headersMs;
      let timer = setTimeout(
        () => local.abort(new DOMException("First-content deadline", "TimeoutError")),
        timeouts.firstContentMs,
      );
      const decoder = new ChatDecoder(
        () => {
          firstContentMs ??= Math.round(performance.now() - attemptStarted);
          timeoutPhase = "idle_content";
          clearTimeout(timer);
          timer = setTimeout(
            () => local.abort(new DOMException("Content stalled", "TimeoutError")),
            timeouts.idleMs,
          );
        },
        () => {
          firstFrameMs ??= Math.round(performance.now() - attemptStarted);
        },
      );
      const signal = AbortSignal.any([total, local.signal]);
      const body = {
        model: route.id,
        stream: true,
        max_tokens: Math.min(prepared.maxTokens, route.maxTokens),
        temperature: route.temperature,
        reasoning: route.reasoning,
        stream_options: { include_usage: true },
        provider,
        messages: planningMessages(input, batchDates, prepared.candidates, previousStops),
        response_format: {
          type: "json_schema",
          json_schema: { name: "itinerary", strict: true, schema: z.toJSONSchema(prepared.schema) },
        },
      };
      const attempt = {
        batchIndex: batch + 1,
        requestedModel: route.id,
        maxTokens: body.max_tokens,
        reasoning: route.reasoning,
      };
      let status;
      try {
        requests++;
        const response = await request(`${base}/chat/completions`, {
          method: "POST",
          signal,
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            "X-Title": "Voyager synthetic itinerary probe",
          },
          redirect: "error",
          cache: "no-store",
          body: JSON.stringify(body),
        });
        headersMs = Math.round(performance.now() - attemptStarted);
        const contentType = response.headers.get("Content-Type") ?? "";
        attempt.responseType = contentType.includes("text/event-stream")
          ? "sse"
          : contentType.includes("application/json")
            ? "json"
            : "other";
        status = response.status;
        if (!response.ok) {
          const diagnostic = await readFailureDiagnostic(
            response,
            signal,
            options.showError
              ? (message) => {
                  attempt.errorMessage = redactProbeMessage(message, key);
                }
              : undefined,
          );
          attempts.push({ ...attempt, status, headersMs, ...diagnostic });
          return finish({ outcome: "provider_error" });
        }
        const completion = await readChatBody(response, signal, decoder, () => {
          firstByteMs ??= Math.round(performance.now() - attemptStarted);
        });
        if ("error" in completion) {
          const message = diagnosticRecord(completion.error).message;
          if (options.showError && typeof message === "string")
            attempt.errorMessage = redactProbeMessage(message, key);
          attempts.push({
            ...attempt,
            ...decoder.metrics,
            status,
            ...classifyProviderFailure(completion, status, response.headers),
          });
          return finish({ outcome: "provider_error" });
        }
        let output;
        try {
          output = prepared.schema.parse(JSON.parse(completion.choices[0].message.content));
        } catch {
          attempts.push({ ...attempt, ...decoder.metrics, status, outcome: "invalid_output" });
          return finish({ outcome: "invalid_output" });
        }
        if (
          output.clarification ||
          output.days.length !== batchDates.length ||
          output.days.some((day, index) => day.date !== batchDates[index])
        ) {
          attempts.push({ ...attempt, ...decoder.metrics, status, outcome: "invalid_output" });
          return finish({ outcome: "invalid_output" });
        }
        completedDays += output.days.length;
        previousStops.push(
          ...output.days.map((day) => ({
            date: day.date,
            names: day.activities.map(
              (activity) => prepared.aliases.get(activity.candidateId).name,
            ),
          })),
        );
        attempts.push({
          ...attempt,
          ...decoder.metrics,
          status,
          headersMs,
          firstByteMs,
          firstFrameMs,
          firstContentMs,
          durationMs: Math.round(performance.now() - attemptStarted),
          outcome: "success",
        });
      } catch (error) {
        attempts.push({
          ...attempt,
          ...decoder.metrics,
          status,
          headersMs,
          firstByteMs,
          firstFrameMs,
          firstContentMs,
          durationMs: Math.round(performance.now() - attemptStarted),
          outcome: signal.aborted ? "timeout" : "response_error",
          ...(signal.aborted ? { timeoutPhase: total.aborted ? "total" : timeoutPhase } : {}),
          reasons: [
            error instanceof ProviderBodyError
              ? error.reason
              : signal.aborted
                ? "timeout"
                : "request_or_response_failed",
          ],
        });
        return finish({ outcome: signal.aborted ? "timeout" : "response_error" });
      } finally {
        clearTimeout(timer);
      }
    }
    return finish({ outcome: "success" });
  } catch {
    return finish({ outcome: total.aborted ? "timeout" : "catalog_error" });
  }
}
function redactProbeMessage(message, key) {
  return message
    .slice(0, 8192)
    .replaceAll(key, "[redacted]")
    .replace(/(?:sk|gsk|AIza)[-_a-zA-Z0-9]{12,}/g, "[redacted]")
    .replace(/Bearer\s+[^\s,;"']+/gi, "Bearer [redacted]")
    .replace(
      /((?:api[-_ ]?key|token|secret|password|authorization)["']?\s*[:=]\s*)["']?[^\s,;"']+/gi,
      "$1[redacted]",
    )
    .replace(/https?:\/\/[^\s<>"']+/gi, "[url]")
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[email]")
    .replace(/\b(?:user|org|key)_[a-zA-Z0-9_-]{6,}\b/g, "[identifier]")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}
export function probeBody(model, env = {}) {
  if (!isFreeModel(model))
    throw new Error("Choose openrouter/free or an explicit author/model:free identifier.");
  return {
    model,
    stream: true,
    max_tokens: 2048,
    temperature: 0.3,
    reasoning: reasoningPreferences,
    stream_options: { include_usage: true },
    messages: [
      { role: "system", content: "Return only the JSON object required by the schema." },
      { role: "user", content: 'Return {"ok":true}.' },
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "diagnostic_probe",
        strict: true,
        schema: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: false,
        },
      },
    },
    provider: freeModelProviderPreferences(env),
  };
}
function officialBase(value) {
  const url = new URL(value || "https://openrouter.ai/api/v1");
  if (
    url.protocol !== "https:" ||
    !["openrouter.ai", "eu.openrouter.ai", "us.openrouter.ai"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.port && url.port !== "443") ||
    url.pathname.replace(/\/$/, "") !== "/api/v1"
  )
    throw new Error("This probe only supports official HTTPS OpenRouter API endpoints.");
  return url.origin + "/api/v1";
}
function safeKeySummary(value) {
  const data = diagnosticRecord(diagnosticRecord(value).data);
  if (!Object.keys(data).length) throw new Error("Unreadable key data");
  const daily = diagnosticRecord(data.free_model_daily_requests);
  const freeModelDailyRequests = {};
  for (const key of ["used", "limit", "remaining"]) {
    const number = daily[key];
    if (
      typeof number === "number" &&
      Number.isSafeInteger(number) &&
      number >= 0 &&
      number <= 1000000000
    )
      freeModelDailyRequests[key] = number;
  }
  return {
    ...(typeof data.is_free_tier === "boolean" ? { freeTier: data.is_free_tier } : {}),
    ...(Object.keys(freeModelDailyRequests).length ? { freeModelDailyRequests } : {}),
  };
}
async function boundedText(response, signal, maximumBytes = 2 * 1024 * 1024) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Unreadable key response");
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    let text = "";
    let bytes = 0;
    const decoder = new TextDecoder();
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximumBytes) throw new Error("Oversized diagnostic response");
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
async function keySummary(response, signal) {
  return safeKeySummary(JSON.parse(await boundedText(response, signal, 65536)));
}
/** @param {string[]} args @param {Record<string, string | undefined>} [env] @param {typeof fetch} [request] */
export async function runProbe(args, env = process.env, request = fetch) {
  const options = parseProbeArgs(args);
  if (options.help)
    return {
      usage:
        "npm run diagnose:openrouter -- [--run] [--check-key | --model author/model:free] [--show-error] [--itinerary --days 1..14]",
    };
  if (options.checkKey && options.model)
    throw new Error("Use --check-key separately from --model.");
  if (options.checkKey && options.showError)
    throw new Error("Use --show-error only for the synthetic generation probe.");
  if (options.itinerary && options.checkKey)
    throw new Error("Use --itinerary separately from --check-key.");
  if (options.itinerary) return runItineraryProbe(options, env, request);
  const model = options.model || env.OPENROUTER_MODEL?.trim() || defaultPlanningModel;
  const body = options.checkKey ? undefined : probeBody(model, env);
  const base = officialBase(env.OPENROUTER_BASE_URL);
  const action = options.checkKey ? "check_key" : "minimal_generation";
  if (!options.run)
    return {
      event: "openrouter_probe",
      dryRun: true,
      showError: options.showError,
      action,
      ...(body
        ? {
            requestedModel: model,
            maxTokens: body.max_tokens,
            reasoning: body.reasoning,
            provider: body.provider,
          }
        : {}),
      requests: 0,
      next: "Add --run to make exactly one request. The command never retries automatically.",
    };
  const key = env.OPENROUTER_API_KEY?.trim();
  if (!key || key.startsWith("replace_"))
    throw new Error("Set OPENROUTER_API_KEY in the server environment or .env.local first.");
  const started = performance.now();
  let errorMessage;
  const inspectMessage = options.showError
    ? (message) => {
        errorMessage = redactProbeMessage(message, key);
      }
    : undefined;
  const signal = AbortSignal.timeout(45000);
  const result = {
    event: "openrouter_probe",
    action,
    ...(body
      ? {
          requestedModel: model,
          maxTokens: body.max_tokens,
          reasoning: body.reasoning,
          provider: body.provider,
        }
      : {}),
    requests: 1,
  };
  const finish = (fields) => ({
    ...result,
    ...fields,
    durationMs: Math.round(performance.now() - started),
  });
  let status;
  try {
    const response = await request(`${base}/${options.checkKey ? "key" : "chat/completions"}`, {
      method: options.checkKey ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Accept: options.checkKey ? "application/json" : "text/event-stream",
        "X-Title": "Voyager",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
      redirect: "error",
      cache: "no-store",
    });
    status = response.status;
    if (!response.ok) {
      const diagnostic = await readFailureDiagnostic(response, signal, inspectMessage);
      return finish({
        status,
        outcome: "provider_error",
        ...diagnostic,
        ...(errorMessage ? { errorMessage } : {}),
      });
    }
    if (options.checkKey)
      return finish({ status, outcome: "success", ...(await keySummary(response, signal)) });
    let firstContentMs;
    const decoder = new ChatDecoder(() => {
      firstContentMs ??= Math.round(performance.now() - started);
    });
    const completion = await readChatBody(response, signal, decoder);
    if ("error" in completion) {
      const message = diagnosticRecord(completion.error).message;
      if (typeof message === "string") inspectMessage?.(message);
      return finish({
        status,
        outcome: "provider_error",
        ...decoder.metrics,
        ...classifyProviderFailure(completion, status, response.headers),
        ...(errorMessage ? { errorMessage } : {}),
      });
    }
    let valid = false;
    try {
      const answer = JSON.parse(completion.choices[0].message.content);
      valid = answer?.ok === true && Object.keys(answer).length === 1;
    } catch {}
    return finish({
      status,
      outcome: valid ? "success" : "invalid_output",
      ...decoder.metrics,
      firstContentMs,
    });
  } catch (error) {
    return finish({
      ...(status !== undefined ? { status } : {}),
      outcome: signal.aborted ? "timeout" : "response_error",
      reasons: [
        signal.aborted
          ? "timeout"
          : error instanceof ProviderBodyError
            ? error.reason
            : "request_or_response_failed",
      ],
    });
  }
}
async function main() {
  try {
    nextEnv.loadEnvConfig(process.cwd(), process.env.NODE_ENV !== "production", {
      info() {},
      error() {},
    });
    const result = await runProbe(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.outcome && result.outcome !== "success") process.exitCode = 1;
  } catch {
    process.stderr.write(
      "The diagnostic command could not start. Check its options, free-model ID, OPENROUTER_REQUIRE_ZDR boolean, official API base URL, and API-key configuration. Run with --help for usage.\n",
    );
    process.exitCode = 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
