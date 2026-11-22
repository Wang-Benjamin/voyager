# Architecture and domain contracts

## Boundaries

The browser owns temporary drafts and form state. The server owns saved-plan mutations, membership, sharing capabilities, API keys, quotas, and validation. Providers generate suggestions or report place facts; they never write to storage directly.

`src/lib/domain/` contains pure schemas, money/schedule logic, revision merging, and demo fixtures. `src/lib/server/` contains provider adapters, identity checks, and repositories. `src/components/` contains the app shell, shared primitives, and focused feature surfaces. The catch-all API route is a dispatcher; business behavior lives in services.

## Planning

Trip dates are inclusive, date-only ISO values. Each date has exactly one day. Start times are local wall-clock times in the destination's IANA time zone. The v1 range is 1–14 days, 1–50 travelers, and at most 12 activities per day. A trip has one destination area, time zone, and budget currency.

New planning forms start with empty city/start/end fields. Generation rejects start dates before today, interpreted in the browser's IANA time zone (`X-Voyager-Timezone`, validated by Intl; UTC fallback). End dates are constrained to the start date through start + 13 days. These dynamic limits apply to generation, not historical saved-document validation.

City suggestions use Geoapify's [city autocomplete endpoint](https://apidocs.geoapify.com/docs/geocoding/address-autocomplete/) through `GET /api/destinations?q=...`. The client debounces by 300ms and cancels superseded requests; server suggestions use a bounded ten-minute memory cache and in-flight deduplication. Searches retain the global Geoapify allowance and a per-user rate limit. Demo suggestions are limited to the three supported sample cities. Manual city entry remains available when suggestions fail.

Budgets cover activities, meals, and local transport. Currency amounts are stored as integer minor units. Per-person amounts are multiplied once by group size. Unknown costs remain null, and totals display warnings when incomplete. No automatic foreign-exchange conversion is attempted. Qualitative provider price levels are not converted into monetary prices.

Geoapify geocodes the destination and retrieves candidate places in parallel by interest, with a 24-hour cache and in-flight coalescing. The LLM receives a category-balanced shortlist of 12–18 places per batch (or all available when fewer), short `p1`-style aliases, and a reasoning-aware output budget. Trips and revisions are generated sequentially in batches of at most three requested dates, so a 14-day trip requires five successful model calls. Budgets are allocated proportionally by date in integer currency minor units, retaining the group/person basis; the allocations sum to the original budget. Later batches receive previously planned stop names and prioritize unused candidates to reduce repetition. Aliases are resolved separately for each batch before merging. Descriptions are limited to 180 characters and one short sentence. The server restores full names, addresses, coordinates, and source references. Runtime validation and JSON schema restrict aliases and dates. Revision context includes only selected days. Provider output is untrusted. The default model list contains `openrouter/free`, allowing OpenRouter to select an eligible free model, with model-default reasoning and throughput-prioritized routing. Shared `reasoning: { exclude: true }` omits reasoning text while allowing mandatory-reasoning endpoints; no effort or disabling parameter is forced. Reasoning still counts toward completion limits. Initial per-batch ceilings are at least 8,192 tokens, using 4,096 tokens of reasoning headroom plus twice the estimated JSON size, capped at 16,000. These are ceilings, not target lengths. The stream decoder also discards any reasoning fields returned by a provider, and only final content enters previews or saved trips. Explicit free-model overrides are respected. `OPENROUTER_REQUIRE_ZDR` defaults to `false` and accepts only `true`/`false`; setting it to `true` requires ZDR at the request level. Model selection is independent of this flag. Schema support, denied provider data collection and zero-priced endpoints remain required for all models and provider failover. Stricter account/guardrail privacy settings still apply when request-level ZDR is optional. No paid fallback is permitted. The app and operator probe share the provider configuration parser. See [routing and privacy configuration](openrouter-diagnostics.md#application-fallbacks-and-retries).

OpenRouter uses its [SSE streaming protocol](https://github.com/OpenRouterTeam/docs/blob/main/api_reference/streaming.mdx). Incremental decoding preserves split UTF-8/SSE frames, recognizes `[DONE]` without waiting for EOF, and cancels the reader on completion or disconnect. Complete day objects are schema-validated and source-resolved for provisional previews; the final result still requires full itinerary validation. Model streams are bounded to eight MiB including framing, ordinary JSON to two MiB. First-content, idle-content and shared total model deadlines default to 45/15/90 seconds. Keepalives do not reset content deadlines. Each batch permits at most one additional output attempt, shared between schema repair and recovery from `finish_reason: "length"`. Truncation retries double the token ceiling up to 16,000 and require ten seconds remaining. Only the current batch's provisional previews are cleared; completed earlier batches remain visible. No partial itinerary is returned as a successful result. All batches share the same total deadline. On a truncated finish, the stream drains for at most one second to collect trailing usage; finish reason and reasoning/completion counts are logged when supplied. Overall generation is limited to 115 seconds. Body timeouts, incomplete/truncated streams, malformed JSON, and errors inside HTTP 200 responses are distinguished. Fixed diagnostic classifications and bounded timing/model/token metadata exclude model text, preferences, keys, and full URLs.

Pre-content 429 responses permit at most two retries total across generation or revision, including schema repair. Exponential backoff with jitter honors longer retry/reset hints, reserves ten seconds for another attempt, and uses the same total deadline. Known daily limits, post-content rate-limit failures, cancellation and non-provider quota errors are not retried by the 429 policy. Every outbound HTTP request consumes quota; OpenRouter's internal provider/model attempts are separate. With N batches, at most 2N + 2 HTTP requests are possible: twelve for a 14-day trip (five initial batches, five output repairs, two global 429 retries), subject to the shared deadline and quota. Diagnostic body reads and retry waits honor cancellation. Retry scheduling and ordered/selected model metadata are logged without raw provider text.

The browser requests `Accept: application/x-ndjson` for generation. The server emits actual `finding_places`, `planning_days`, and `checking_plan` stages, ten-second keepalives, optional `preview` snapshots, then a final result or error. Previews contain source-resolved names/times and are never saved as an itinerary. No numeric percentage is inferred. The browser permits 130 seconds and returns on a validated terminal result. Clients without that Accept header retain the JSON contract. Stop planning cancels pending work and preserves preferences. Cancelled connections stop model work where possible; shared place retrieval may finish for its cache. Safe stage timing, first-content timing, token counts, cache status, model and attempt metadata support latency diagnosis without recording private inputs.

Regeneration returns a proposal or clarification. Acceptance merges only selected day IDs into the current itinerary and rejects stale base revisions. Activity replacement additionally constrains the merge to one activity. Manual reordering previews the new order and schedule before applying it. Removing an activity requires confirmation. Incomplete opening-hours grammars remain unknown rather than being guessed.

## Persistence and conflict behavior

Firebase Auth owns connected credentials. Every API request presenting a Firebase ID token verifies it server-side, including revocation. Profiles and unique, case-insensitive username reservations are separate from Auth; interrupted profile setup can resume on the next sign-in.

The Firestore Admin SDK bypasses rules, so API authorization is mandatory on every mutation. Firestore rules deny all direct client writes and restrict document reads to members. The database has server-only profile, username, sharing, usage, and reusable place-cache records.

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
