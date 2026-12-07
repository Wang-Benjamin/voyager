# Investigate OpenRouter failures

Restart the server after changing environment values. Match `provider_request_failed` to `llm_request_completed` and `itinerary_generation_completed` using `requestId`. The completion log shows the actual requested `requestedModel`, selected candidate `requestedModels`, and returned `model` when supplied by OpenRouter; a higher-priority shell/deployment environment can override `.env.local`.

## Application model policy and recovery

Voyager interprets `OPENROUTER_MODEL=openrouter/free` as application-controlled automatic selection. It does not forward that router ID during itinerary generation. The public catalog supplies free-model IDs, structured-output support, completion capacity and reasoning properties. Mandatory-reasoning models and unknown reasoning configurations are excluded; optional reasoning is disabled with `reasoning: { enabled: false, exclude: true }`. For non-reasoning models the parameter is omitted. No unsupported effort level is forced. Provider sorting uses `latency`.

`OPENROUTER_FALLBACK_MODELS` specifies additional ordered free IDs. With an automatic primary, an operator's explicit fallbacks follow the first automatic choice, and remaining slots are filled automatically. With an explicit primary and an empty fallback value, only that model is used. At most three capable candidates are selected; capability metadata is not a guarantee of account-specific endpoint eligibility.

All model requests retain `max_price: { prompt: 0, completion: 0 }`, `data_collection: OPENROUTER_DATA_COLLECTION` (project default `"allow"`), schema support and provider fallbacks. `OPENROUTER_REQUIRE_ZDR` defaults to `false`, accepts only `true`/`false`, and is independent of model selection. Neither optional ZDR nor failover overrides stricter account/guardrail privacy. Failure handlers preserve the configured collection policy and never permit paid endpoints.

Public metadata is cached for five minutes and concurrent reads are coalesced. Lookup is limited to four seconds. Transiently failing models cool down in-process for at least a minute; supplied retry/reset hints can extend that period. Restarting or using another server process resets these cooldowns; provider quotas remain authoritative.

Each batch covers at most three dates. Output ceilings reserve concise JSON space without allowing an uncontrolled reasoning budget: at least 2,048, at most 8,192 and never above the selected model's capacity. Each batch gets one schema/truncation repair; at most two additional model failovers and two pre-content 429 retries are shared by the whole operation. Failover covers pre-answer timeouts, network/protocol failures, unavailable/ineligible endpoints and exhausted output repair. A new model receives its own supported settings and a fresh preview parser. Post-content network failures are not retried. Daily-limit signals are not routed around. Backoff honors `Retry-After` and exhausted-limit reset hints.

All work shares the same 90-second model deadline, 20-second first-answer deadline per attempt and 15-second idle deadline. Every outbound inference attempt atomically reserves daily and rolling-minute capacity (defaults 80/day and 25/60 seconds). There is no unbounded retry loop. Cancellation and insufficient time prevent more attempts.

Generation can return `generationMethod: "basic"` when AI is unavailable. This is an explicitly labelled complete itinerary assembled from retrieved places, with available source prices (otherwise unknown) and review requirements for unprocessed free-text constraints. It is not proof of AI recovery. Revisions preserve the existing itinerary on failure. `planning_basic_fallback` and overall `outcome: "basic_fallback"` distinguish this path from model success.

## What the repeated failures established

| Evidence                                                                             | Cause and current handling                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP 200 with unreadable JSON                                                        | Transport success did not guarantee a completed JSON answer. SSE comments, fragmented content, embedded errors and incomplete output require separate parsing/validation.                                                                                                                                                           |
| Ling/Ant Digital HTTP 429 while daily allowance remained                             | A remaining daily allowance does not establish upstream model capacity. Respect throttle hints and try another capable model within bounds.                                                                                                                                                                                         |
| Particle HTTP 404 mentioning privacy                                                 | Model availability does not establish eligibility under privacy/guardrail settings. Fail over without weakening policy.                                                                                                                                                                                                             |
| HTTP 400 saying reasoning cannot be disabled                                         | The selected endpoint required reasoning. Apply per-model settings; automatic production selection now excludes mandatory reasoning.                                                                                                                                                                                                |
| Two-day output truncated at 2,100 tokens                                             | Reasoning and visible JSON shared the ceiling. Completion capacity and reasoning behavior must be considered together.                                                                                                                                                                                                              |
| ERNIE generated 7,448 tokens at 165.8 tokens/s, then `cancelled`/499 near 45 seconds | The app's first-visible-content deadline cancelled ongoing generation. The public model catalog marks this endpoint as mandatory/high reasoning. Hidden reasoning is strongly consistent with the evidence; the token breakdown is needed to quantify it. Increasing only the output ceiling did not resolve the deadline mismatch. |

See OpenRouter's [free-router selection](https://openrouter.ai/docs/guides/routing/routers/free-router), [reasoning controls](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens), [provider routing](https://openrouter.ai/docs/guides/routing/provider-selection), and [streaming semantics](https://openrouter.ai/docs/api_reference/streaming).

A subsequent three-attempt trace completed through the basic fallback in about 3.1 seconds: Ling/Ant Digital returned 429, followed by privacy-related 404 rejections on the NVIDIA/Particle path. In that case model response generation never started. The blocking conditions were provider throttling and endpoint policy eligibility, not output size or a first-content timeout. Increasing token ceilings or waiting longer cannot resolve a privacy-policy rejection. The project subsequently approved collection-permitted routing; account settings must also allow the broader pool. public model capabilities alone cannot establish endpoint access.

## Test an actual itinerary workload

These dry runs make **zero requests**:

```sh
npm run diagnose:openrouter -- --itinerary --days 3
npm run diagnose:openrouter -- --itinerary --days 14
```

When ready for a live synthetic test, add `--run`:

```sh
npm run diagnose:openrouter -- --run --itinerary --days 3
```

Itinerary mode fetches public model metadata and uses one inference request per batch, with no automatic retries and no basic fallback. One/three/fourteen-day probes use at most one/one/five inference requests plus one catalog GET. It uses fixed fictional places and synthetic preferences, not Firebase, Geoapify or private trip data. Prompts, schema, model policy, output ceilings and deadlines are shared with the app. Returned output validates exact dates and candidate aliases; generated content is not printed or saved. `--model AUTHOR/MODEL:free` tests a specific compatible candidate. `--show-error` retains its existing opt-in redaction. A mandatory-reasoning model produces `no_suitable_models` in itinerary mode; raw connectivity mode can still investigate it.

Success requires complete AI output for every requested synthetic date. A tiny probe's success or a basic itinerary in the app does not satisfy that condition. Free capacity and account privacy eligibility still require testing with the actual account. Do not run a request loop or concurrent comparisons.

## Read the failure evidence

HTTP 429 is classified as `rate_limit` even when the provider message is generic. Nested provider text is scanned for fixed classifications such as `daily_limit`, `token_rate_limit`, and `provider_overloaded`. That text is never logged.

When supplied and valid, additional fields include:

| Field                                    | Meaning                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------ |
| `errorType`                              | Allowlisted OpenRouter `metadata.error_type`                             |
| `providerCode`                           | Top-level error code, retained for compatibility                         |
| `upstreamCode`                           | Allowlisted `metadata.provider_code`                                     |
| `upstreamProvider`                       | Recognized provider name, such as Ant Digital                            |
| `generationId`                           | Returned generation identifier for support correlation                   |
| `limitSource`                            | Recognized OpenRouter budget/credit limit source                         |
| `retryAfterSeconds`                      | Numeric or HTTP-date `Retry-After`, normalized to seconds                |
| `rateLimit.limit`, `rateLimit.remaining` | Numeric `X-RateLimit-Limit` and `X-RateLimit-Remaining`                  |
| `rateLimit.resetAt`                      | Millisecond-epoch `X-RateLimit-Reset`, normalized to a UTC ISO timestamp |
| `retryBlocked`                           | A valid retry/reset hint exceeds the supported waiting window            |

Absent fields mean unknown, not zero. Malformed values, retry/reset values beyond seven days, and unrecognized metadata strings are omitted. Valid hints beyond seven days set `retryBlocked` so omission cannot cause an early retry. Error-body reads remain limited to eight KiB and 1.5 seconds and stop on cancellation or the operation deadline; safe headers survive unreadable or oversized bodies. Errors embedded in HTTP 200 streams use the same sanitizer and retain the original headers.

For a private local inspection, place a debugger breakpoint in `classifyProviderFailure` and examine `error.metadata.raw` in memory. The application and probe deliberately never print or persist that raw value.

OpenRouter documents its own free-request limits through `X-RateLimit-*` headers and upstream codes through `metadata.provider_code`. A recognized provider and rate-limit code suggest provider-side throttling, but missing headers alone do not establish the source. See [limits](https://openrouter.ai/docs/api_reference/limits#handling-429-errors) and [provider errors](https://openrouter.ai/docs/api_reference/errors-and-debugging#provider-errors).

## Run a controlled probe

Use Node.js 24 for the diagnostic command. The commands in this section are the original tiny raw-connectivity probe; prefer itinerary mode above for generation failures. It loads the same Next.js environment files and precedence as the app. By default it makes **zero requests**, needs no API key, and displays the effective model and zero-price/privacy constraints:

```sh
npm run diagnose:openrouter
```

When ready, this makes exactly one streamed inference request using a fixed synthetic prompt, strict `{ "ok": true }` schema, model-default reasoning with reasoning text omitted, and a 2,048-token ceiling:

```sh
npm run diagnose:openrouter -- --run
```

The raw connectivity probe retains the privacy/zero-price preferences but intentionally uses the configured router/model directly and model-default reasoning; it does not exercise the app's capability-aware selection or itinerary workload. It tests the configured primary or `--model` override, with no additional model fallback list or automatic HTTP retries. When the selected ID is `openrouter/free`, OpenRouter chooses a model from its eligible pool; the probe still sends only one HTTP request. Credentials only go to official HTTPS OpenRouter hosts; redirects are rejected. The probe does not access Firebase or Geoapify, use private trip data, save raw responses, or run as part of CI. Provider allowance is consumed independently of the application's database counters.

For a rejected request whose classifications are insufficient, use the opt-in error summary:

```sh
npm run diagnose:openrouter -- --run --show-error
```

This sends the same fixed synthetic request once, with the currently configured model, schema, reasoning preferences, token limit and privacy/price restrictions. On failure it adds `errorMessage`, the provider's top-level error message, capped at 400 characters after redacting the configured API key, common token/credential patterns, URLs, email addresses and recognized account identifier formats. It never includes `metadata.raw`, request bodies, arbitrary metadata or successful model output. Review the summary before sharing; redaction is not a guarantee that arbitrary provider text contains no identifying information. The flag is unavailable with `--check-key`. Without `--run`, it remains a zero-request dry run. Normal application logs and default probes continue omitting provider message text.

An HTTP 400 with no Activity entry can be a pre-generation request rejection; absence of an entry alone does not establish the specific cause. Capture `errorMessage` directly from the probe response before changing request parameters. Do not infer that the API key, privacy policy, model, token budget or schema caused the rejection from status 400 alone. Canonical allowlisted error types and fixed router/model eligibility classifications remain available without opting into message output.

To inspect daily free-request counters with one read-only request:

```sh
npm run diagnose:openrouter -- --run --check-key
```

Only the returned free-tier flag and daily `used`, `limit`, and `remaining` counters are printed. Key labels/prefixes, account IDs, credit balances and unrelated metadata are omitted. Daily counters do not report per-minute limits and may not gate exempt accounts/endpoints. Missing counters remain unknown. See [the key endpoint](https://openrouter.ai/docs/api_reference/limits#checking-your-limits).

Wait for the returned retry interval or reset time before another probe. Compare another known-compatible free model with one additional request:

```sh
npm run diagnose:openrouter -- --run --model AUTHOR/MODEL:free
```

Replace `AUTHOR/MODEL:free` with an available model supporting the required schema and privacy settings. Model changes do not bypass account-wide limits. Do not loop the command or run comparisons concurrently.

| Observation                                   | Next investigation                                                          |
| --------------------------------------------- | --------------------------------------------------------------------------- |
| Tiny probe also gets 429                      | Inspect provider codes, rate-limit headers and daily counters               |
| Tiny probe works; a real itinerary gets 429   | Compare token limits, requested output size and concurrent usage            |
| Another eligible model works while Ling fails | Investigate Ling/Ant Digital capacity or model-specific limits              |
| App times out while probe succeeds            | Compare prompt size, content/stall timing, app stages and hosting deadlines |

The command emits sanitized JSON and exits nonzero on request failure or invalid probe output. Retain evidence in the already-ignored test-results directory using npm's silent mode:

```sh
mkdir -p test-results
npm run --silent diagnose:openrouter -- --run > test-results/openrouter-probe.json
```

If evidence remains inconclusive, send OpenRouter support the generation ID from Activity, request time, model, provider, status and sanitized fields. Do not send API keys, authorization headers, raw provider bodies or private itinerary text.

## Transport evidence

`llm_request_completed` records `headersMs`, `firstByteMs`, `firstFrameMs`, `firstContentMs`, bounded `responseType`, `bodyBytes`, `streamFrames`, `keepaliveFrames`, `reasoningObserved`, finish reason, supplied token counts, batch index/count and output ceiling. Missing values mean unobserved/unknown, not zero. These distinguish a connection that only sends keepalives from parsed reasoning frames or an ordinary JSON response buffered to completion. Logs never contain reasoning text or request/response bodies. `llm_model_failover`, `llm_retry_scheduled` and `llm_output_retry_scheduled` show bounded recovery; correlate them with `requestId`.

## Approved project policy (2026-11-22)

`OPENROUTER_DATA_COLLECTION=allow` broadens provider eligibility; `deny` remains an explicit opt-out. `OPENROUTER_REQUIRE_ZDR=false` is independent. Account privacy settings, especially free-model training permission and guardrails, still apply. The app and probe share this validated policy. Account credentials are never added to inference payloads; preference text is redacted. Google place facts stay outside model messages. Changing eligibility cannot remove provider capacity limits or guarantee free-model availability.
