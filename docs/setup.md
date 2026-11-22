# Connect Voyager services

No service accounts are created or connected by the implementation. `.env.local` contains placeholders for the operator to replace. Keep it private; do not paste secrets into a chat or commit them.

## 1. Firebase: authentication and Firestore

1. Create a project at [Firebase Console](https://console.firebase.google.com/). Keep it on Spark; do not attach a billing account to this project.
2. Add a web app and copy its configuration into the `NEXT_PUBLIC_FIREBASE_*` values.
3. Enable **Authentication → Email/Password**. Add your eventual application domain to authorized domains.
4. Create a **Standard edition Cloud Firestore** database in a suitable US region.
5. Generate a service-account key through project settings. Put its project ID, client email, and private key into the server-only `FIREBASE_*` values. The private key supports escaped `\n` characters. Do not place any service-account value under a `NEXT_PUBLIC_` name.
6. Deploy `firestore.rules` and `firestore.indexes.json` using the official Firebase CLI after you have authenticated it. Example: `firebase deploy --only firestore --project YOUR_PROJECT_ID`. Do not leave the database in test mode.

For optional local Firebase emulators, use the official Firebase CLI's `firebase emulators:start --only auth,firestore`. Set `NEXT_PUBLIC_USE_FIREBASE_EMULATORS=true`, `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099`, and `FIRESTORE_EMULATOR_HOST=127.0.0.1:8080`; use a dedicated test project/config. The default local demo does not require Java, Firebase CLI, or emulators.

## 2. OpenRouter: free-only inference

Create an API key at [OpenRouter](https://openrouter.ai/settings/keys) and set `OPENROUTER_API_KEY`. The default `OPENROUTER_MODEL=openrouter/free` asks OpenRouter to choose an eligible free model automatically. JSON-schema output and throughput-prioritized provider routing remain enabled. Reasoning uses the selected model's default behavior; `reasoning.exclude: true` omits reasoning text without disabling mandatory reasoning. Automatic selection still requires compatible model capabilities, provider availability and account policies. See [routing and privacy configuration](openrouter-diagnostics.md#application-fallbacks-and-retries).

`OPENROUTER_REQUIRE_ZDR=false` makes request-level Zero Data Retention optional. Set it to `true` to require ZDR routing again; only `true` and `false` are accepted (case-insensitive). This setting controls endpoint privacy eligibility, independently of `OPENROUTER_MODEL`, which controls model selection. The app continues to send `data_collection: "deny"` in both modes, as selected for development. Providers that collect or train on request data may therefore remain excluded. A request with `zdr: false` cannot override stricter account or guardrail settings. See [OpenRouter ZDR enforcement](https://openrouter.ai/docs/guides/features/zdr#per-request-zdr-enforcement).

`OPENROUTER_MODEL` can alternatively pin an explicit `AUTHOR/MODEL:free` identifier. `OPENROUTER_FALLBACK_MODELS` accepts a comma-separated list in priority order; an unset variable appends the current default router after the primary, while an explicitly empty value disables additional model fallbacks. Leave it empty for automatic routing alone. Duplicate IDs are removed, and at most three distinct models are allowed. Paid model identifiers are rejected and zero-price routing constraints remain enabled. Before adopting a specific model, check its [capabilities](https://openrouter.ai/api/v1/models), endpoint data policies, and run one synthetic probe using your actual account settings. Provider-wide privacy information alone is insufficient.

Disable prompt/output logging and provider training in the account's privacy settings. The app does not opt into provider data collection or training when ZDR is optional. If no compatible free endpoint is available, generation fails clearly. Keep private account details out of prompts and use synthetic preferences for development tests. Do not enable paid web-search plugins or automatic credit top-ups for this demo.

The application defaults to 40 outbound model HTTP requests per UTC day across all users. Each batch, retry and schema repair consumes this allowance; a 14-day trip normally uses five requests. OpenRouter's internal provider/model attempts are separate; its own free allowance still applies across models. Current provider free-variant limits are 50 requests/day and 20/minute for an unfunded account; limits and model availability can change. Check [current OpenRouter limits](https://openrouter.ai/docs/api_reference/limits) before a demonstration. Manual itinerary editing remains available when inference is exhausted.

Each batch of at most three requested dates permits one extra output attempt for schema repair or truncated-output recovery. Each generation or revision permits at most two additional pre-content 429 retries across all batches (at most twelve outbound HTTP requests for a 14-day trip). `LLM_MAX_429_RETRIES` can reduce this to `0` or `1`; higher values are clamped to `2`. Retries wait for the longest of exponential backoff, `Retry-After`, and an exhausted limit's reset hint, plus a small positive jitter. A known daily limit, post-content rate-limit/network failure, cancellation, or insufficient time remaining prevents a 429 retry. The shared model deadline includes all attempts and waits; it never restarts. Other failures retain their existing error behavior.

Some eligible free endpoints require reasoning and reject `reasoning.enabled: false`. The app and probe share `reasoning: { exclude: true }`; they do not force an effort level or turn reasoning off. Reasoning tokens still consume the model's output budget and can delay the first visible content. The existing first-content, idle and total deadlines remain in effect. The synthetic probe allows up to 2,048 completion tokens so reasoning has room alongside its tiny JSON answer; this is a ceiling, not a target. See [reasoning controls and output budgets](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens).

Generation uses short place aliases, a balanced shortlist per batch, short descriptions, and a reasoning-aware output ceiling of at least 8,192 tokens. A truncated response can be retried once with a larger ceiling, capped at 16,000 tokens, if ten seconds remain. Trips of up to 14 days are generated sequentially in batches of at most three days. Later batches receive earlier stops and a proportional share of the trip budget; only a complete validated itinerary is returned. A retry resets only the current batch's previews, preserving earlier completed previews. Full source facts are restored by the server after validation. Revision prompts include only the selected days.

`LLM_FIRST_CONTENT_TIMEOUT_MS=45000` limits the initial wait for actual content, `LLM_IDLE_TIMEOUT_MS=15000` limits a stalled content stream, and `LLM_TOTAL_TIMEOUT_MS=90000` bounds all model attempts together. Keepalives do not extend these limits. Environment values can lower these limits; larger values are clamped to these defaults. Overall generation is limited to 115 seconds and the browser allows 130 seconds for planning requests. Hosting infrastructure must support streaming for that duration; the app cannot override a shorter host execution limit.

Correlate latency logs by `requestId`: `planning_places_retrieved` records duration/cache status/count; `llm_request_completed` records `requestedModels`, selected model, `requireZdr`, `dataCollection`, outbound attempt, batch index/count, validation attempt, output ceiling, first-content/total duration, finish reason, supplied token counts and timeout phase; `llm_retry_scheduled` records retry number, wait and remaining time; `itinerary_generation_completed` records total and per-stage duration. Logs exclude preferences, destinations, provider bodies, keys, and full URLs. Compare first-content time with total time to distinguish waiting for a model from a long completion. Live measurements are required before claiming provider speed improvements.

See [OpenRouter diagnostics](openrouter-diagnostics.md) for 429s and other provider failures. Failure logs retain allowlisted error types/provider codes, retry/reset headers, recognized provider names and returned generation IDs. The operator probe defaults to a dry run and requires `--run` for one synthetic generation or a read-only daily-quota check.

## 3. Geoapify: reusable recommendation facts

Create a free project at [Geoapify](https://myprojects.geoapify.com/), and set `GEOAPIFY_API_KEY`. Enable only the features you need. The adapter uses geocoding and places endpoints, caches reusable candidate data for 24 hours, and starts with a conservative 2,000-request application counter beneath the free plan's 3,000-credit/day allowance. Credits and request counts are not identical; confirm actual usage in the provider dashboard.

The app displays Geoapify/OpenStreetMap source attribution and links. Geoapify does not provide a Google-style customer-review corpus, so live ratings/reviews use Google.

## 4. Google Maps: maps, rich details, and routes

Create a **separate Google Cloud project** at [Google Maps Platform](https://console.cloud.google.com/google/maps-apis/overview), and attach its required billing account. Keep this separate from Firebase so the Firebase project stays on Spark.

Enable Maps JavaScript API, Places API (New), and Routes API. Create a JavaScript map ID. Use separate API keys:

- `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY`: only Maps JavaScript API, restricted to exact local and deployed HTTP referrers. A browser map key is public by design; restrictions matter.
- `GOOGLE_MAPS_SERVER_API_KEY`: only Places API (New) and Routes API. Keep it server-only. Vercel Hobby has no default fixed egress IP, so do not apply an arbitrary IP restriction that would break server calls.
- `GOOGLE_MAPS_MAP_ID`: the JavaScript map ID from your Maps project.

The backend uses fixed field masks. Basic matching requests use Text Search Pro. Ratings/hours use Place Details Enterprise; opening reviews uses Enterprise + Atmosphere. Reviews and photos are never requested in bulk. Routes avoid traffic-aware and waypoint-optimization features, and transit requests are split into individual legs as needed.

Current global free monthly allowances are 10,000 Dynamic Maps loads, 5,000 Text Search Pro requests, 10,000 Compute Routes Essentials requests, and 1,000 requests each for Place Details Enterprise and Enterprise + Atmosphere. The `.env` template sets application limits of 7,000 / 3,500 / 7,000 / 700 / 700 respectively, leaving headroom. Provider-side quotas must also be reduced where supported; budget alerts are only notifications and do not stop charges.

Google is pay-as-you-go. These controls target $0 small-demo usage but are not a guaranteed billing hard cap, especially for exposed browser SDK keys or other applications sharing the billing account. Check [pricing](https://developers.google.com/maps/billing-and-pricing/pricing), [cost management](https://developers.google.com/maps/billing-and-pricing/manage-costs), and [Places policies](https://developers.google.com/maps/documentation/places/web-service/policies) before enabling services.

The application stores independent place facts and schedules, not Google result copies. Google enrichment is fetched when displayed and bypasses application caches and LLM input. Do not add persistent ratings/review caches or scraped Google content.

## 5. Secrets, modes, and deployment

Generate two independent secrets:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Put separate outputs into `SESSION_SECRET` and `IP_HASH_SECRET`. Set `NEXT_PUBLIC_APP_URL` to the exact app origin. Switch **both** mode variables to `connected`, then restart/rebuild. Public Firebase configuration and the browser map key are intentionally bundled; all other credentials stay server-only.

For [Vercel Hobby](https://vercel.com/new), use one deployment owner and a supported personal Git repository. Configure the same values in the deployment environment before building. Hobby is for personal/noncommercial use and has repository collaboration restrictions. The app requires Node.js 22+; select a supported current Node runtime in project settings. No Vercel token is needed by application code.

Do not enable `ALLOW_DEMO_DEPLOYMENT` for real users. No Cloudinary account, Firebase Storage bucket, upload API, email invitation provider, or paid database feature is required.

## Connected smoke test

After credentials are supplied, test registration and profile completion, one generation, a revision, saving/reopening, Google ratings/reviews, routing, two-account collaboration, revocation, and sign-out. Check the provider dashboards to confirm free model pricing and the intended Google SKUs. Automated implementation tests do not assert that live credentials, account quotas, or regional provider eligibility are valid.
