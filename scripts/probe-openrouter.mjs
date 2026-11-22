import { pathToFileURL } from "node:url";
import nextEnv from "@next/env";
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
} from "../src/lib/server/openrouter-config.ts";

export function parseProbeArgs(args) {
  let run = false;
  let checkKey = false;
  let help = false;
  let showError = false;
  let model;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--run") run = true;
    else if (args[index] === "--check-key") checkKey = true;
    else if (args[index] === "--help") help = true;
    else if (args[index] === "--show-error") showError = true;
    else if (args[index] === "--model" && args[index + 1] && !model) model = args[++index];
    else
      throw new Error("Use --run, --check-key, --model <free-model-id>, --show-error, or --help.");
  }
  return { run, checkKey, help, model, showError };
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
async function keySummary(response, signal) {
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
      if (bytes > 65536) throw new Error("Oversized key response");
      text += decoder.decode(value, { stream: true });
    }
    return safeKeySummary(JSON.parse(text + decoder.decode()));
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
/** @param {string[]} args @param {Record<string, string | undefined>} [env] @param {typeof fetch} [request] */
export async function runProbe(args, env = process.env, request = fetch) {
  const options = parseProbeArgs(args);
  if (options.help)
    return {
      usage:
        "npm run diagnose:openrouter -- [--run] [--check-key | --model author/model:free] [--show-error]",
    };
  if (options.checkKey && options.model)
    throw new Error("Use --check-key separately from --model.");
  if (options.checkKey && options.showError)
    throw new Error("Use --show-error only for the synthetic generation probe.");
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
