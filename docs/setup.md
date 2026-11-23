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

Firebase Admin 14.5.1 loads `jwks-rsa` 4.1.0, which synchronously requires the ESM-only `jose` 6 package. Production failed at `import_auth_sdk` with `ERR_REQUIRE_ESM` before any credential or token verification. The scoped npm override uses `jose` 5.10.0's CommonJS entry only beneath Firebase Admin's `jwks-rsa`; its required JWK import/public-key export APIs remain available. Keep the lockfile committed and install with `npm ci`. This works around [the upstream loader compatibility bug](https://github.com/auth0/node-jwks-rsa/issues/507); remove the override when an upstream release passes the runtime regression test. `tests/firebase-auth-runtime.test.ts` launches a fresh Node process with `--no-experimental-require-module` to reproduce the production loading restriction, initializes the real Auth SDK, resolves synthetic JWKS keys and verifies valid signatures while rejecting forged/expired tokens and unknown key IDs. It uses no live Firebase account or network requests. Existing Firebase ID-token verification and revocation checks remain enabled.

For deployed account failures, reproduce one sign-in and inspect the matching Vercel runtime log event `account_service_failed`. Match its `requestId` to the failed `/api/session` response's `error.requestId`. The `phase` distinguishes `import_auth_sdk`, `initialize_admin`, `initialize_auth`, `verify_id_token`, and `load_profile`; `runtime`, `errorType`, `code`, and `causeCode` identify runtime/SDK/network failures. Configuration checks reveal missing settings, inconsistent browser/server project IDs, whether the service-account email belongs to that project, malformed/non-RSA private keys and accidental emulator settings. These are diagnostic hints, not additional authorization rules; a cross-project service account can be deliberately authorized. The `publicKeyFingerprint` is a SHA-256 hash of the derived public key in SPKI DER format, not a service-account key ID. Matching fingerprints confirm that local and deployed private keys derive the same public key without disclosing either key. Parsing and a matching fingerprint do not prove that Google still accepts the key or that the service account has permission. Secret values remain hidden; do not log or publish them. Deploy diagnostic changes before reproducing, and keep runtime/settings changes separate so the result identifies which change fixed the failure.

Diagnostic version 2 adds `moduleLoad` only when `phase` is `import_auth_sdk`. Inspect `moduleLoad.errorChain[0].message`, `wrappedCode`, `wrappedErrorType` and `stackFrames` for the underlying error that Turbopack stringifies while dropping its code/cause. Up to three cause records and four stack frames per record are captured; messages/frames have fixed size limits, oversized text is omitted and cyclic causes are stopped. Bearer tokens from the request, known credential/configuration environment values and their escaped/URL-encoded forms, PEM private keys, JWTs, email addresses, URL credentials/query strings, labelled passwords/secrets and long opaque values are redacted before truncation. Application paths become `<app>` paths. Never log the raw error as a fallback.

The `moduleLoad.nativeResolution` object checks CommonJS resolution from the application/parent-package context, reports resolved package versions and checks whether Firebase Auth's declared `import` and `require` export files exist. For example, `authRequireExport.exists: true` with `authImportExport.exists: false` identifies a missing ESM entry file even when the CommonJS package entry resolves. When Next.js rewrites the SDK import to a hashed alias, `externalModule` also probes the exact validated alias from the exception using the generated server-chunk directory as its resolution context. A resolved canonical SDK plus an unresolved external alias distinguishes an alias-resolution problem from a missing normal package. The diagnostic filesystem/resolution calls opt out of Turbopack asset tracing so probes inspect the deployed files without adding them to the artifact. These probes do not execute the SDK, retry authentication or make network requests. A native resolution result is supporting evidence, not proof that dynamic ESM loading succeeds. If the metadata probes fail, the redacted original exception is retained. Use the new log from a newly deployed build; API responses continue to contain only the generic error and request ID.

## 2. OpenRouter: free AI planning

Create an API key at [OpenRouter](https://openrouter.ai/settings/keys). Leave `OPENROUTER_MODEL=openrouter/free` for Voyager's automatic capability-aware selection. The app reads the public catalog, excludes mandatory-reasoning models, and chooses up to three suitable free candidates. It sends one explicit model per request, disables optional reasoning, and omits unsupported parameters. An explicit `AUTHOR/MODEL:free` pins a model; additional comma-separated `OPENROUTER_FALLBACK_MODELS` preserve operator priority. An explicitly empty fallback list with a pinned primary uses that model alone. Model IDs are validated and paid fallback is prohibited.

`OPENROUTER_REQUIRE_ZDR=false` makes request-level ZDR optional. Only `true`/`false` are accepted. `OPENROUTER_DATA_COLLECTION=allow` is the approved project default; providers may retain prompts and responses and train under their own policies. Set it to `deny` to opt back out. Only `allow`/`deny` are accepted. Zero-price provider constraints remain enforced. Account/guardrail privacy settings can be stricter. Public capabilities do not guarantee that an endpoint meets your account's policy or currently has capacity. In OpenRouter Privacy settings, allow providers that may train on inputs for **free models** if you want that wider pool. Request preferences cannot override stricter account/key guardrails. OpenRouter input/output logging and its own use of inputs/outputs are separate options and need not be enabled. Keep paid plugins and automatic credit top-ups disabled.

The application defaults to 40 outbound inference requests per UTC day and 16 per rolling 60 seconds across all users. `LLM_DAILY_LIMIT` and `LLM_MINUTE_LIMIT` can lower these ceilings. Both reservations are atomic. Every batch, repair, failover and HTTP retry consumes quota; public catalog reads do not. Operator probes consume the provider's allowance independently of these database counters. Check [current OpenRouter limits](https://openrouter.ai/docs/api_reference/limits) before demonstrating the app.

At most three requested dates are generated per batch; fourteen days normally use five inference requests. Each batch permits one schema or truncation repair. At most two model failovers and two pre-content 429 retries are shared across the operation, bounded by the same 90-second deadline and app quotas. Retry hints are honored, daily limits are not bypassed, and cancellation stops pending work. `LLM_MAX_429_RETRIES` defaults to two and can be reduced. Failed models cool down in-process for at least a minute.

`LLM_FIRST_CONTENT_TIMEOUT_MS` defaults/caps at 20,000, `LLM_IDLE_TIMEOUT_MS` at 15,000 and `LLM_TOTAL_TIMEOUT_MS` at 90,000. Existing 45,000 first-content settings are now capped at 20,000. Overall generation is limited to 115 seconds and the browser allows 130 seconds. Hosting must support streaming for the required duration. Raising an environment value beyond the cap does not raise the deadline.

If AI is unavailable, generation offers a visibly labelled basic plan using retrieved places. It retains structured trip preferences, unknown costs and explicit review requirements for dietary, mobility and free-text requests. It is not presented as AI success. AI editing failures preserve the existing trip. Valid destination/place data is still required.

Restart the server after updating code or environment values. Use the realistic synthetic probe described in [OpenRouter diagnostics](openrouter-diagnostics.md); its itinerary mode shares the app's model-selection policy, prompts, schema, output ceilings and deadlines. The older tiny probe tests raw connectivity only. Live services remain disconnected during implementation.

## 3. Geoapify: outage fallback

Create a free project at [Geoapify](https://myprojects.geoapify.com/), and set `GEOAPIFY_API_KEY`. Enable only the features you need. The adapter is called only after a Google timeout, network error, HTTP 429/5xx, or invalid service response. Empty results, invalid keys, disabled APIs, and app quota exhaustion do not switch providers. Planning facts are retrieved afresh; legacy placeCache entries are no longer used. It uses geocoding and places endpoints and starts with a conservative 2,000-request application counter beneath the free plan's 3,000-credit/day allowance. Credits and request counts are not identical; confirm actual usage in the provider dashboard.

The app displays Geoapify/OpenStreetMap source attribution and links. Geoapify does not provide a Google-style customer-review corpus, so live ratings/reviews use Google.

## 4. Google Maps: primary place source, maps, and routes

Create a **separate Google Cloud project** at [Google Maps Platform](https://console.cloud.google.com/google/maps-apis/overview), and attach its required billing account. Keep this separate from Firebase so the Firebase project stays on Spark.

Enable **Maps JavaScript API, Places API (New), Geocoding API, Time Zone API, and Routes API**. Create a JavaScript map ID. Use separate API keys:

- `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY`: only Maps JavaScript API, restricted to exact local and deployed HTTP referrers. A browser map key is public by design; restrictions matter.
- `GOOGLE_MAPS_SERVER_API_KEY`: Places API (New), Geocoding API, Time Zone API, and Routes API. Keep it server-only. Vercel Hobby has no default fixed egress IP, so do not apply an arbitrary IP restriction that would break server calls.
- `GOOGLE_MAPS_MAP_ID`: the JavaScript map ID from your Maps project.

The backend uses fixed field masks. Planning category searches request current place identities, coordinates and regular opening periods using Text Search Enterprise fields. City suggestions use Autocomplete (New); city coordinates and IANA time zones use Geocoding and Time Zone. Reopening saved Google stops requests fresh Place Details; unchanged collaboration polls do not repeat these lookups. Ratings/hours use Place Details Enterprise; opening reviews uses Enterprise + Atmosphere. Reviews and photos are never requested in bulk. Routes avoid traffic-aware and waypoint-optimization features, and transit requests are split into individual legs as needed.

Current global monthly free allowances include 10,000 each for Dynamic Maps, Autocomplete, Geocoding, Time Zone and Compute Routes Essentials, and 1,000 each for Text Search Enterprise, Place Details Enterprise and Enterprise + Atmosphere. Planning requests opening-hour fields, so **Text Search Enterprise**, not Pro, is the relevant allowance. The app caps the shared search counter at 700 even if an older env still says 3,500; details/reviews default to 700 each. Geocoding, time zone and autocomplete default to 1,000 each, while maps/routes default to 7,000. These counters include planning, manual lookup and matching. Provider-side quotas must also be reduced where supported; budget alerts are only notifications and do not stop charges. See [Google's current pricing table](https://developers.google.com/maps/billing-and-pricing/pricing).

Google is pay-as-you-go. These controls target $0 small-demo usage but are not a guaranteed billing hard cap, especially for exposed browser SDK keys or other applications sharing the billing account. Check [pricing](https://developers.google.com/maps/billing-and-pricing/pricing), [cost management](https://developers.google.com/maps/billing-and-pricing/manage-costs), and [Places policies](https://developers.google.com/maps/documentation/places/web-service/policies) before enabling services.

Google is the primary source throughout connected mode. Place IDs bind generation, manual location resolution, maps and details to the same listing. Firestore and tab recovery storage retain Google Place IDs and user scheduling choices, but strip Google names, addresses, coordinates, hours and source URLs; these are refreshed for presentation. Autocomplete and planning responses are not kept in persistent or cross-request Google content caches; simultaneous requests can share in-flight work. During an outage, fallback facts retain Geoapify/OpenStreetMap provenance; they are not labelled Google results.

The AI receives anonymous Google candidate aliases and requested categories, not Google place facts. Server-side logic attaches Google's canonical data and fits times to known hours and estimated travel gaps. Google stop costs remain unknown. AI explanations are general suggestions, not verified venue claims. Account/profile fields are excluded by an explicit preference whitelist; recognized email addresses, labelled credentials and the signed-in account's known username/email are redacted. Do not enter secrets in travel notes. No Google content is sent to training-enabled inference providers.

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
