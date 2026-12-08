# Architecture and domain contracts

## Boundaries

The browser owns temporary drafts and form state. The server owns saved-plan mutations, membership, sharing capabilities, API keys, quotas, and validation. Providers generate suggestions or report place facts; they never write to storage directly.

`src/lib/domain/` contains pure schemas, money/schedule logic, revision merging, and demo fixtures. `src/lib/server/` contains provider adapters, identity checks, and repositories. `src/components/` contains the app shell, shared primitives, and focused feature surfaces. The catch-all API route is a dispatcher; business behavior lives in services.

## Planning

Trip dates are inclusive, date-only ISO values. Each date has exactly one day. Start times are local wall-clock times in the destination's IANA time zone. The v1 range is 1–14 days, 1–50 travelers, and at most 12 activities per day. A trip has one destination area, time zone, and budget currency.

New planning forms start with empty city/start/end fields. Generation rejects start dates before today, interpreted in the browser's IANA time zone (`X-Voyager-Timezone`, validated by Intl; UTC fallback). End dates are constrained to the start date through start + 13 days. These dynamic limits apply to generation, not historical saved-document validation.

City suggestions use Google Autocomplete (New) through `GET /api/destinations?q=...`, with Geoapify only for temporary Google service failures. The client debounces by 300ms, cancels superseded requests and supports IME/keyboard selection. Concurrent server lookups coalesce, but Google content is not retained as a cross-request cache. Searches have global provider quotas and a per-user rate limit. Demo suggestions remain local; manual city entry remains available when suggestions fail.

Budgets cover activities, meals, and local transport. Currency amounts are stored as integer minor units. Per-person amounts are multiplied once by group size. Unknown costs remain null, and totals display warnings when incomplete. No automatic foreign-exchange conversion is attempted. Qualitative provider price levels are not converted into monetary prices.

Google search/refresh/resolve requests include `priceRange` and `priceLevel` alongside the existing opening periods. These fields share the Enterprise tier already required by `regularOpeningHours`; no extra price-only HTTP request, reviews/Atmosphere tier or inference call is introduced. See [Google's field/SKU table](https://developers.google.com/maps/documentation/places/web-service/data-fields). `place-pricing.ts` validates Google's Money values and converts them to native-currency integer minor units. Malformed, mixed-currency or reversed prices become unavailable without losing the place. `costRange` is optional for old saved plans and supports an absent upper bound. [Google's price-range schema](https://developers.google.com/maps/documentation/places/web-service/reference/rest/v1/places#PriceRange) defines an inclusive lower and exclusive upper bound; displayed ranges are indicative spending bands. Source price ranges are per-person planning estimates, not verified museum admission fees. Explicit fixed ticket amounts remain traveler-entered. Google's official Places field schema supplies neither general admission fees nor typical visit durations, so no request or scraping is attempted for those unavailable fields.

The server attaches retrieved pricing after model generation, including basic-plan fallback. Google facts stay outside model input. Day/trip totals sum lower and upper bounds separately, multiply per-person prices once, preserve unbounded upper totals, and count missing or foreign-currency prices as excluded/incomplete. Native prices can still be inspected in activity details. An all-unknown total is never rendered as a free trip. Fixed user costs override reported ranges and survive reopening. Google price ranges/levels and source-supplied free amounts are stripped by the existing persistence boundary, just like Google names and hours; opening a stored reference retrieves prices and hours together. Fully hydrated active itineraries need no refresh on editing or reordering. A refresh deduplicates Place IDs across the whole trip and uses at most six concurrent requests.

Reordering is deterministic in the browser: retain the day's start, sequence existing visit durations with at least a 20-minute transfer gap, prefer available directed route legs, and otherwise allow rough coordinate-based travel time for the selected transport. Validate the affected stops against the hours already on the activities. A visit starting while closed or extending past its closing time produces a specific warning with opening/closing times and remaining visit time. Missing hours stay unverified rather than closed. Cost/location notices do not block reorder. Valid moves use the existing optimistic local update and idempotent saved-plan mutation/recovery. Conflicting moves retain the current order until reviewed. Validation makes zero LLM, Places, or Routes calls. The map separately debounces genuinely new ordered-coordinate/mode signatures and retains up to 20 previously displayed routes in workspace memory, without persistent or server-wide route caching.

Google geocodes the destination, retrieves its IANA time zone, and searches categories in parallel. Geoapify supplies a complete independent candidate collection only on temporary Google failure. Fresh results carry canonical source identities. The LLM receives a category-balanced shortlist of 12–18 aliases per batch; Google facts are omitted. Generation and revisions use sequential batches of at most three requested dates; fourteen days normally require five inference requests. Budgets are allocated by date in integer currency minor units. Used candidates are deprioritized in later batches. Every batch validates aliases and ordered dates; the server restores canonical facts and fits Google stops to known opening windows and estimated travel gaps.

`OPENROUTER_MODEL=openrouter/free` now means **Voyager-controlled automatic selection**, not a request to the random free router. The public model catalog is cached for five minutes with concurrent-read coalescing and a four-second fetch deadline. Selection requires a free variant, zero prompt/completion prices, structured output/JSON formatting, adequate completion capacity, and optional or absent reasoning. Mandatory or unknown reasoning support is excluded. Optional reasoning is explicitly disabled; unsupported reasoning and temperature parameters are omitted. No effort level is forced. Explicit ordered model settings remain supported subject to the same capability policy; at most three candidates are attempted. Failed candidates cool down for at least a minute in that server process, extended for supplied retry/reset hints. Catalog capability checks do not establish account-specific eligibility: runtime provider restrictions still enforce zero prices, configured data collection (project default allow), optional/configurable ZDR, and account/guardrail policy. Provider routing prioritizes latency. Failure handlers never change the configured privacy preference or allow paid fallback.

The initial output ceiling is 1.5 times the estimated JSON size plus 384 tokens, with a minimum of 2,048 and a maximum of 8,192, further capped by the selected model. Each batch permits one shared schema/truncation repair. Truncation can double the ceiling within that model's limit. Exhausted repairs may fail over to another model without replenishing the repair allowance. At most two model failovers and two pre-content 429 retries are shared across the whole operation; with N batches the ceiling is 2N + 4 HTTP attempts, subject to remaining time and quota. Retry hints are honored, known daily limits are not routed around, and pre-content timeouts, network/protocol failures and routing incompatibilities can advance to a different model. Post-content network failures are not retried. Each inference attempt atomically reserves one daily request and one rolling-minute slot (default 80/day and 25/60 seconds); concurrent reservations cannot exceed either allowance.

OpenRouter SSE is decoded incrementally with UTF-8/frame buffering, keepalive handling, and a bounded usage-footer drain after truncation. Defaults are 20 seconds to first visible content, 15 seconds of idle content, and 90 seconds across catalog lookup, all batches, repairs and retry waits. These limits can be lowered through environment values. Overall generation remains bounded to 115 seconds, and the browser permits 130 seconds. Keepalives and reasoning do not prolong these deadlines. Safe metrics distinguish headers, first body byte, first parsed frame and first answer content, plus bytes/frame counts, reasoning presence, finish reason and provider-supplied token counts. Raw reasoning, prompts, preferences, credentials and provider bodies are never logged.

When AI generation cannot complete, the approved fallback assembles a complete basic itinerary from the retrieved candidates. It uses structured interests, pace, known opening windows and proximity; it does not interpret free-text instructions or invent descriptions, costs, dietary/accessibility verification or places. Costs remain unknown. A persistent **Basic itinerary** notice requires reviewing costs and special requests. The optional `generationMethod` field survives saves, duplicates, exports and public projections; older trips remain compatible. Revisions never silently substitute a basic response for requested AI edits. Cancellation, clarification requests, invalid destinations and missing usable place facts do not become successful basic itineraries.

The browser receives actual planning stages and provisional day previews over NDJSON, followed by one validated final result or a readable error. A batch retry clears only that batch's previews; a basic fallback clears all AI previews. Partial AI output is never stored as a finished itinerary. `planning_basic_fallback` records the reason, and overall generation logs distinguish `basic_fallback` from AI success. Existing JSON clients remain supported.

Regeneration returns a proposal or clarification. Acceptance merges only selected day IDs into the current itinerary and rejects stale base revisions. Activity replacement additionally constrains the merge to one activity. Manual reordering applies immediately when local schedule checks pass; only affected scheduling conflicts require review. Removing an activity requires confirmation. Incomplete opening-hours grammars remain unknown rather than being guessed.

## Persistence and conflict behavior

Firebase Auth owns connected credentials. Every API request presenting a Firebase ID token verifies it server-side, including revocation. Profiles and unique, case-insensitive username reservations are separate from Auth; interrupted profile setup can resume on the next sign-in.

Clients wait for Firebase's persisted authentication state before sending account requests and refresh the displayed session when ID tokens change. A verified-expired ID token receives `401 TOKEN_EXPIRED`; the client force-refreshes and retries that rejected request once. Revoked, invalid, disabled, or deleted identities require sign-in again and clear the unusable client login. Verification infrastructure and profile-read failures return retryable `503 ACCOUNT_UNAVAILABLE` without signing users out. Failure diagnostics include the exact SDK import/initialization/verification/profile phase, request ID, Node version, bounded error type/code/cause and fixed reason labels. Configuration diagnostics include presence/consistency booleans, private-key parsing status and a SHA-256 fingerprint of the derived public key; they never contain private keys, project/email values or tokens. Only SDK import failures, before credentials are supplied to the SDK, additionally capture bounded, redacted module-loader messages, stack frames and cause chains. Native resolution and package/export-file probes read metadata without executing modules or calling Firebase. Detailed diagnostics remain server-only; verification/profile provider messages and stacks are omitted. Account creation/sign-in is confirmed only after Voyager successfully loads the session; interrupted registration resumes profile completion without recreating the Firebase account.

The Firestore Admin SDK bypasses rules, so API authorization is mandatory on every mutation. Firestore rules deny all direct client writes and restrict document reads to members. The database has server-only profile, username, sharing, usage, and usage records. Legacy place-cache records are no longer read.

Each saved plan is one bounded document, with owner ID, member IDs, per-user roles, revision, and recent mutation receipts. Documents are capped at 500 KiB, below Firestore's limit. The single-document design is appropriate for this small demo and provides atomic itinerary updates; it is not intended for high-contention, large-group document editing.

Every edit sends `expectedRevision` and a UUID `mutationId`. A transaction checks permission, replays known mutation IDs without repeating them, compares revision, validates immutable inputs, and commits a revision increment. A concurrent loser receives HTTP 409. Failed or uncertain commits remain in tab-local recovery storage and retry with the same ID. After a conflict, users can load the latest version or save their local version as a separate private trip. There is no silent last-write-wins merge.

The local demo repository uses a bounded, interprocess directory lock and atomic file rename. It is for local testing only; it must not back a multi-instance deployment. Connected mode uses Firestore transactions instead.

## Permissions and data lifecycle

| Operation                                       | Owner | Editor | Viewer | Guest                          |
| ----------------------------------------------- | ----- | ------ | ------ | ------------------------------ |
| Generate/edit a temporary draft                 | Yes   | Yes    | Yes    | Yes                            |
| Read saved plan                                 | Yes   | Yes    | Yes    | Through valid public view link |
| Edit shared itinerary/title                     | Yes   | Yes    | No     | No                             |
| Duplicate accessible plan into own private plan | Yes   | Yes    | Yes    | No                             |
| Manage roles/links                              | Yes   | No     | No     | No                             |
| Permanently delete saved plan                   | Yes   | No     | No     | No                             |

Only authenticated users save plans. Guests use sessionStorage. Saving after sign-in preserves their current draft. Account avatars are username initials; there is no upload endpoint or media storage integration.

Only owners manage access. Invitations address existing accounts by username and do not send email. Plans support up to 20 members. Duplicates have new ownership and no inherited collaborators or links. Deletion is permanent after an explicit named confirmation. Public links are random 256-bit capabilities, expire after 7 days, and are stored hashed. Link tokens live in URL fragments and POST bodies, not server URLs. Owners can revoke all current view links. Deleting a plan makes every related link unavailable immediately.

Public projections exclude owner/member metadata and raw dietary, mobility, and additional-request fields. Activity names, descriptions, schedules, group size, and budget remain part of the shared itinerary. Users should review that content before creating a public link.

Live connected collaborators use authorized Firestore listeners; local demo clients poll. Public share pages poll every 15 seconds while visible. A revoked link is rejected on the next request; previously viewed content cannot be recalled from someone's device.

## Provider data and budgets

Persist independent Geoapify/OpenStreetMap facts with source attribution and timestamps. Google ratings, reviews, names, addresses, and route geometry are fetched for live display and are not written to Firestore, sessionStorage, or an LLM prompt. Only permitted Google place IDs may be retained. Review authors and source links are displayed. Review-avatar images bypass the Next.js image optimizer to avoid server caching.

Google-sourced stops use their existing Place ID for details. Legacy, fallback and manual stops without a Google ID require a nearby name match before fetching Google listing details. An unmatched result returns unavailable Google fields plus a Google Maps search URL; it does not attach a similarly located venue's ratings or trigger a details/reviews request. Missing enrichment is an ordinary unavailable state. Configuration/API failures remain errors, and only retryable failures offer a retry action. The dialog suppresses request dispatch when its effect is cancelled before it starts; aborted or stale results cannot update it. Match diagnostics contain counts only, not names, addresses, coordinates or response bodies.

App quotas are transactionally enforced before external calls. Counters use UTC buckets and are conservative application limits, not a guarantee that a provider's reset boundary or billing account usage is identical. Configure provider-side quotas as well. Expired application records are logically ignored; no paid Firestore TTL feature or scheduled job is required. Operators may remove expired counters/cache/link records manually for longer-running pilots.

## API

All request/response bodies use JSON. Responses containing account/itinerary data use `Cache-Control: no-store`. Mutating browser requests are origin-checked. Request bodies are bounded to 600 KiB. Errors return `{ error: { code, message, retryable, fields?, requestId } }`; provider errors never expose keys or raw provider payloads.

| Method and route                       | Contract                                                               |
| -------------------------------------- | ---------------------------------------------------------------------- |
| `GET /api/session`                     | Profile, account-completion state, and configured app mode             |
| `POST /api/auth`                       | Local demo registration/login only; connected clients use Firebase SDK |
| `POST /api/logout`                     | Clear app cookie; client also signs out of Firebase                    |
| `POST/PATCH /api/profile`              | Create/update a validated unique username                              |
| `PATCH /api/profile/password`          | Local demo only; connected change uses Firebase reauthentication       |
| `POST /api/planner/generate`           | Validated TripInput → itinerary draft                                  |
| `POST /api/planner/revise`             | Itinerary, selected day IDs, feedback → proposal or clarification      |
| `GET/POST /api/plans`                  | List up to 100 accessible plans / create with mutation ID              |
| `GET/PATCH/DELETE /api/plans/:id`      | Read / revision-checked update / owner-only revision-checked deletion  |
| `PATCH /api/plans/:id/access`          | Owner-only username/role update with revision and mutation ID          |
| `GET/POST/DELETE /api/plans/:id/links` | Owner-only link summary / creation / revocation                        |
| `POST /api/shares/read`                | Validate capability → redacted itinerary                               |
| `POST /api/places/resolve`             | Name/address → independently sourced coordinates                       |
| `POST /api/places/details`             | Live Google place details; reviews requested separately                |
| `POST /api/routes`                     | Ordered coordinate stops and mode → geometry and per-leg estimates     |
| `POST /api/maps/authorize`             | Reserve application map-load allowance before SDK mount                |

## Deferred work

PDF export, revision history, bookings, live flight/lodging prices, multi-destination time-zone changes, background generation queues, and CRDT editing are outside this initial version. Production monitoring, retention policies, and load testing must be revisited before a public launch.

## Primary place identities and project AI privacy (2026-11-22)

The user-approved project policy permits upstream collection (`OPENROUTER_DATA_COLLECTION=allow`, optional request-level ZDR) while excluding account fields and redacting recognized credentials in travel text. OpenRouter account/guardrail settings remain authoritative; free-only pricing, bounded retries, optional reasoning and basic fallback remain unchanged.

Google supplies connected-mode city autocomplete, geocoding, time zones, recommendation places, manual location resolution, details and routes. Fresh searches use Google Place IDs from the start, so details need no second directory-name match. Geoapify is attempted only for transient Google transport/service failures (network/timeout, 429/5xx or malformed response), never to hide setup errors, exhausted app quotas or empty results. Candidate lists are no longer read from the old 24-hour cache.

Google place facts never enter inference messages. The LLM sees short candidate aliases and request categories; the server restores canonical facts and checks known hours/travel gaps locally. Costs remain unknown for these stops. Firestore and tab recovery writes retain Google IDs and schedule/user content but strip Google names, addresses, coordinates, hours and source URLs. API presentation refreshes unique Google IDs with bounded concurrency, preserving schedules and references if details fail. Firestore listeners trigger authenticated API refreshes rather than rendering raw reference documents. Revision-aware polling still checks permissions/link revocation before returning an unchanged result and avoids redundant Google lookups.
