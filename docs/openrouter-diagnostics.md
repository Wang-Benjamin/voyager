# Investigate OpenRouter failures

Restart the server after changing environment values. Match `provider_request_failed` to `llm_request_completed` and `itinerary_generation_completed` using `requestId`. The completion log shows the configured `requestedModel`, ordered `requestedModels`, and returned `model` when supplied by OpenRouter; a higher-priority shell/deployment environment can override `.env.local`.

## Application fallbacks and retries

Generation and revision send an ordered `models` list. The default list contains only `openrouter/free`, which asks OpenRouter to select a free model supporting the request's required capabilities. The completion log's returned `model` identifies the model that actually served the request. Automatic selection does not guarantee capacity or bypass eligibility filters. See [the Free Models Router](https://openrouter.ai/docs/guides/routing/routers/free-router).

Privacy policy and model selection are independent:

| Setting                      | Default           | Effect                                                                                       |
| ---------------------------- | ----------------- | -------------------------------------------------------------------------------------------- |
| `OPENROUTER_MODEL`           | `openrouter/free` | Automatically choose a compatible free model; an explicit `AUTHOR/MODEL:free` pins one model |
| `OPENROUTER_REQUIRE_ZDR`     | `false`           | Request-level ZDR is optional; set `true` to require it                                      |
| Provider `data_collection`   | `deny`            | Continues excluding providers that collect data, independently of the ZDR flag               |
| `OPENROUTER_FALLBACK_MODELS` | empty             | Additional ordered free model IDs, separate from automatic selection                         |

Only `true` or `false` are accepted for `OPENROUTER_REQUIRE_ZDR`, case-insensitively. The app and probe use the same parser. Invalid configuration fails before a model request; the app reports a nonretryable `PROVIDER_SETUP` error. Both dry-run and live probe output show the effective provider flags. `llm_request_completed` logs `requireZdr` and `dataCollection` alongside requested/returned models.

Request-level `zdr: false` does not disable ZDR enforced by an account or guardrail. `data_collection: "deny"` also remains active by choice, so making ZDR optional may still leave a small eligible pool. If a privacy 404 persists, inspect those policies; do not assume that the flag alone makes every free endpoint eligible. See [ZDR enforcement](https://openrouter.ai/docs/guides/features/zdr#per-request-zdr-enforcement) and [data-policy filtering](https://openrouter.ai/docs/guides/routing/provider-selection#requiring-providers-to-comply-with-data-policies).

Earlier, on November 21, 2026, a Particle-1 free probe with `zdr: true` and `data_collection: "deny"` returned HTTP 404 with `no_eligible_endpoint` and `privacy_policy`. Its provider-wide privacy description did not establish endpoint eligibility. That historical failure does not prove compatibility under the current optional-ZDR policy; a new probe is needed under the actual account settings. Specific models are not certified by syntax validation or automatically added as fallbacks.

`OPENROUTER_FALLBACK_MODELS` sets additional comma-separated IDs; unset appends the current default router after an explicit primary, and empty disables extra model fallbacks. Ordering is preserved and duplicates removed, with a maximum of three distinct free models. Runtime `require_parameters`, `data_collection: "deny"`, configurable `zdr`, and zero-price constraints apply to every model and provider. A 404 privacy rejection is reported as nonretryable `PROVIDER_POLICY`, since repeating the unchanged request is not useful. See [OpenRouter model fallbacks](https://openrouter.ai/docs/guides/routing/model-fallbacks).

Some eligible endpoints require reasoning. A confirmed 400 response, `Reasoning is mandatory for this endpoint and cannot be disabled.`, was caused by the previous hardcoded `reasoning.enabled: false` in both the app and probe. Requests now use shared `reasoning: { exclude: true }`, which keeps model-default reasoning enabled where required and omits its text from Chat Completions output. No effort level is forced, since supported efforts vary by endpoint. Reasoning still counts against the completion-token budget and can delay visible content; the existing total deadline still applies across all batches and retries. Application ceilings now include reasoning headroom, as described below. The tiny probe's ceiling was raised from 64 to 2,048 tokens to leave space for reasoning and its final JSON answer. Dry-run and live probe output include `reasoning` preferences and `maxTokens`. See [OpenRouter reasoning documentation](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens).

`reasoning_required` is a fixed diagnostic classification for mandatory-reasoning conflicts. Such conflicts are reported to app clients as nonretryable `PROVIDER_SETUP` errors, while the original upstream status remains in server diagnostics. The app and probe do not print reasoning text; previews and saved itineraries are derived only from final content.

If OpenRouter still returns 429 before any model content, the app permits at most two additional HTTP attempts across the whole generation/revision, including all batches and their output repairs. `LLM_MAX_429_RETRIES=0` disables these retries; `1` permits one, and the default/max is `2`. Waits start at one then two seconds, add 0–249ms jitter, and honor longer numeric/HTTP-date `Retry-After` or exhausted-limit reset hints. A hint is never shortened to fit a deadline. Retries require at least ten seconds left after waiting and share the existing 90-second model budget. Every HTTP attempt consumes app quota; OpenRouter's internal provider/model attempts and account allowance are separate.

Known daily limits, rate-limit errors after content begins, authentication/configuration failures, local app quotas and non-429 transport errors are not automatically retried. A confirmed truncated finish has its own bounded output-recovery path below. Cancellation stops pending waits. A retry clears only the current batch's provisional previews, preserving completed earlier batches. `llm_retry_scheduled` records delay, retry number and remaining budget, while `llm_request_completed` distinguishes outbound `attempt` from `validationAttempt`. Neither logs private trip content. The policy follows OpenRouter's [429 guidance](https://openrouter.ai/docs/api_reference/limits#handling-429-errors) and does not bypass account-wide limits.

## Truncated output and long trips

`output_truncated` with HTTP 200 means the model reported `finish_reason: "length"`; it does not mean the selected trip dates exceeded the app's 14-day limit. A two-day moderate itinerary previously received only 2,100 completion tokens. Hidden reasoning and final JSON share that ceiling, even with `reasoning.exclude: true`. The old decoder also stopped before the trailing usage frame, obscuring how much was spent on reasoning.

Requests now reserve 4,096 tokens of reasoning headroom plus twice the estimated JSON size, with a minimum initial ceiling of 8,192 and a maximum of 16,000 tokens. Output remains concise and schema-bounded. A truncated batch gets at most one extra attempt with double its original ceiling (capped at 16,000), sharing that extra attempt with schema repair. Recovery requires at least ten seconds remaining. It restarts only that batch with the complete scoped request, rather than appending untrusted partial JSON. Repeated failure returns a readable incomplete-response message and preserves preferences.

Trips and revisions use sequential batches of at most three requested dates. Fourteen days require five successful requests. Each batch receives only its proportional share of the trip budget, previous stop names, and its own alias/schema validation. Completed previews stay visible during later batch repairs; only the complete validated itinerary becomes the final result. All batches and 429 waits share the same 90-second model deadline and app quota. This reduces per-response size without promising free-provider capacity or completion within every host deadline.

Compare `llm_request_completed` fields `maxTokens`, `finishReason`, `completionTokens`, `reasoningTokens`, `batchIndex`, `batchCount`, `attempt` and `validationAttempt`. After a truncated finish, the decoder permits at most one second to collect trailing usage, then cancels the reader. Missing provider usage remains absent rather than being inferred. `llm_output_retry_scheduled` records the batch, increased ceiling and remaining deadline; it never includes generated text or travel preferences. The synthetic probe is still a single tiny 2,048-token request, so its success does not establish full itinerary reliability.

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

Use Node.js 24 for the diagnostic command. It loads the same Next.js environment files and precedence as the app. By default it makes **zero requests**, needs no API key, and displays the effective model and zero-price/privacy constraints:

```sh
npm run diagnose:openrouter
```

When ready, this makes exactly one streamed inference request using a fixed synthetic prompt, strict `{ "ok": true }` schema, model-default reasoning with reasoning text omitted, and a 2,048-token ceiling:

```sh
npm run diagnose:openrouter -- --run
```

The probe retains the app's schema-capable, no-data-collection, optional-ZDR, zero-price routing preferences. It tests the configured primary or `--model` override, with no additional model fallback list or automatic HTTP retries. When the selected ID is `openrouter/free`, OpenRouter chooses a model from its eligible pool; the probe still sends only one HTTP request. Credentials only go to official HTTPS OpenRouter hosts; redirects are rejected. The probe does not access Firebase or Geoapify, use private trip data, save raw responses, or run as part of CI. Provider allowance is consumed independently of the application's database counters.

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
