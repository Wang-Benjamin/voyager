# UX contract

## Product context

Travelers plan and revise daily itineraries. English UI; Gregorian date-only trip dates; destination-local times. Accessibility target: WCAG 2.2 AA. Runtime behavior must follow the approved implementation plan and the avatar simplification requested on 2026-11-19.

## Business-context sources

| Domain                                       | Source                                         | Type                                               | Reviewed   |
| -------------------------------------------- | ---------------------------------------------- | -------------------------------------------------- | ---------- |
| Permissions, saving, deletion, collaboration | `docs/architecture.md`                         | Domain contract derived from UC-01–11 and BR-01–09 | 2026-11-19 |
| Billing and retention                        | `docs/setup.md`                                | Operator setup and provider constraints            | 2026-11-19 |
| Account avatar                               | Current user request, reflected in `DESIGN.md` | Explicit product decision                          | 2026-11-19 |

## Visual contract

`DESIGN.md` mirrors canonical `src/app/globals.css` tokens. Shared UI uses these variables. Light theme only; reduced motion and system forced-colors are supported.

## Canonical UI Map

| Capability     | Canonical owner                        | Source of truth        | Allowed variants                      | Verification             |
| -------------- | -------------------------------------- | ---------------------- | ------------------------------------- | ------------------------ |
| Select/Listbox | `AppSelect` in `src/components/ui.tsx` | DESIGN + this contract | authored Radix                        | browser keyboard + popup |
| Date           | `TripDateInput`                        | this contract          | fixed English date entry and calendar | browser form flow        |
| Form           | `Field`, shared Zod schemas            | domain schemas         | create/edit                           | unit + E2E               |
| Scrollbar      | global CSS                             | DESIGN.md              | global                                | browser computed style   |
| Toast          | `Notifications` provider               | this contract          | success/error/info                    | live region + E2E        |
| CRUD           | API client + planner hook              | architecture contract  | explicit save/confirm                 | E2E                      |

## Component behavior

Semantic buttons and links, visible keyboard focus, hover and pressed feedback, stable busy dimensions. Disabled controls explain the reason when needed. Passwords start masked with an accessible reveal button. Fields have associated labels, text errors, and first-invalid focus. Forms use noValidate. Textareas do not resize manually.

Profile shows the initial avatar, the account email on one line, and the centered username as plain text. The pen button opens inline editing with a check mark to save and a close sign to cancel; Enter and Escape provide the same actions. Change password opens a dialog with current, new, and confirmation fields. Matching new passwords are required before submitting. Cancel discards the dialog values.

## Dataset navigation

Destination autocomplete is owned by `DestinationSearch`: debounce 300ms, require two characters, abort superseded requests, ignore stale completions, support IME composition and keyboard selection, and retain manual city entry if suggestions fail. City queries are transient form state. Budget help opens on hover, keyboard focus, or tap, displays its text on one line, and closes with Escape or leaving the trigger. Whole group and Per person choices sit below the budget input. New planning dates start empty; end selection follows a valid start date and allows at most 14 inclusive days. Each calendar opens as a compact popover anchored to its calendar button, adjusts to the viewport, and closes on selection, Escape, or an outside click. Calendar popovers have no visible heading or close button. The server validates new generation dates against today in the browser's IANA time zone; historical saved trips retain their original dates.

Saved trips are bounded to the latest 100 accessible plans and filtered locally. The query is transient account-specific state and deliberately kept out of URLs. Profile and My trips use normal page scrolling. Each trip is a card that can be reordered with its drag handle or the Move up and Move down actions. The custom order is stored per account in the current browser and shared by both pages. Trips not yet in the custom order appear first, newest updated first. Empty, no-results, loading, and retry states are distinct.

## Flow ledger

| Operation    | Pending                          | Success                        | Failure recovery                          | Source                    |
| ------------ | -------------------------------- | ------------------------------ | ----------------------------------------- | ------------------------- |
| Generate     | disable submit, spinner          | open new draft                 | retain form and readable error            | architecture: planning    |
| Save/edit    | disable duplicate mutation       | retain trip and announce saved | retain local edit, retry same mutation ID | architecture: persistence |
| AI revise    | retain trip, show progress       | preview selected days          | retain original and feedback              | architecture: proposals   |
| Delete       | named confirmation, cancel first | return to saved trips          | keep confirmation and error               | architecture: permissions |
| Share/access | explicit permission choice       | show current access/link       | preserve form; refresh conflicts          | architecture: sharing     |
| Cancel       | no request                       | restore previous view          | n/a                                       | approved plan             |

## Navigation and responsive behavior

Home, saved trips, account, trip, and share pages have descriptive titles. Route errors retain navigation and a return action. Modal dialogs use Radix focus trapping and restoration. Day navigation uses buttons with aria-pressed. Timeline/map stack on narrow screens. Important text wraps rather than disappearing.

## Overlays and feedback

Radix Dialog is the only modal primitive. Delete requires explicit confirmation. Sharing form submission explicitly confirms the selected permission; revocation is labeled with its consequence. Notifications use a shared polite live region; field errors remain inline. Z-index: header 20, select/menu 60, dialog 80, notification 100. Drafts persist in sessionStorage; unsynced saved edits remain available for retry or discard. Real page unload uses beforeunload only when work could be lost.

## Async and resilience

Generation streams actual `finding_places`, `planning_days`, and `checking_plan` events over NDJSON, followed by a validated result or readable error. Completed days may appear as explicitly provisional, source-resolved previews. Only the current batch's previews reset before a repair and are never saved as a usable itinerary. The loading journey is indeterminate, honors reduced motion, and does not invent percentages. Disable repeated submissions and preserve preferences on failure. Stop planning aborts pending work, restores the form, and returns focus to its submit button; late events cannot reopen a preview. Preview lists are bounded and keyboard-scrollable. OpenRouter SSE is decoded separately from the app's NDJSON protocol; keepalives, content deadlines, interrupted frames, and errors inside HTTP 200 responses have explicit handling.

Generation may offer a complete `generationMethod: basic` itinerary when AI planning is unavailable. The shared `ErrorNotice` business variant `basic-plan` is a persistent polite status, with a visible Basic itinerary label and review requirements. It remains visible after saving, reopening and guest sharing. Basic plans use retrieved places, available source prices (otherwise unknown) and no invented descriptions; free-text requests require review. Cancellation never turns into a basic-plan success.

Saved edits are pessimistic with a locally retained draft. Every commit has an idempotency key and expected revision. On conflict, retain local work and offer loading the newest saved version; no silent overwrite. Abort stale map/detail requests. Shared pages poll only while visible; authenticated connected mode uses Firestore listeners. Local edits are never replaced by incoming snapshots while a save or recovery is pending. Authorization failure stops mutation and prompts reauthentication. All requests have bounded timeouts.

Account requests wait for stored authentication to finish restoring. Expired ID tokens refresh once automatically; unusable sessions clear the stale login and allow signing in again while retaining the current draft. Temporary account-service failures retain the login and offer retry instead of reporting session expiry. Sign-in success requires a confirmed Voyager session. If registration creates an identity but profile setup or session confirmation fails, retain the chosen username and resume Finish account. Source: `docs/architecture.md`, connected authentication contract.

Place enrichment distinguishes an unverified Google identity from a service failure. An unmatched place keeps its original source facts and offers Search Google Maps without a red alert or repeated lookup action. Never borrow a nearby venue's ratings to fill the gap. Details errors offer Try again only when retryable; cancelled development-effect replays do not dispatch duplicate lookups. Blank activity descriptions have no filler copy.

## Validation

Zod owns domain validation; React Hook Form adapts fields. Validate on submit, preserve values, focus the first error, and map server errors to fields. Use noValidate and disable duplicate submits. Do not persist passwords, tokens, share capabilities, or raw provider data in browser storage. Firebase SDK owns Firebase auth persistence.

## Permission and clipboard

Viewer routes omit editing controls and show view-only state. Owners alone see sharing/deletion controls. Clipboard copy reports success only after completion, with a selectable link fallback. Public links use fragments so tokens are excluded from server URLs and referrers.

## Verification

Run typecheck, lint, unit/API tests, production build, E2E, and the premium static audit. Compare planner, itinerary, account, and sharing UI at desktop and narrow widths. E2E covers CRUD, review/cancel, permission denial, revocation, and concurrency. Live services stay disconnected during implementation.

## Google-first place data (2026-11-22)

City suggestions identify Google Maps when Google supplied them. The itinerary map and place-details surfaces retain source attribution; activity rows omit the repeated Google Maps text. Geoapify attribution appears only on outage-fallback facts. Manual Find location applies the returned canonical name, address and Place ID together. Draft/recovery persistence stores Google references instead of Google facts; restored drafts show the existing spinner while fetching current details. Failed refreshes retain editable schedules and IDs with an explicit limitation. Collaboration metadata is never rendered as place text; unchanged revisions avoid redundant place requests. Source identity, Google storage constraints and the approved project AI policy are defined in docs/architecture.md and docs/setup.md.

## Activity prices and reordering (2026-11-23)

The shared domain price formatter owns activity prices, group-size multiplication and day/trip ranges. Reported ranges show a group estimate, with the original per-person amount and currency in details. Fixed traveler-entered ticket prices remain fixed. Known free prices display Free; missing monetary prices display Price unavailable, optionally with the reported qualitative price level. Qualitative levels never imply numeric prices. Native-currency prices remain visible but are excluded from totals in a different budget currency. Partially priced totals say Known costs; completely unavailable totals say Not available. Open-ended ranges retain their plus sign. Editing a duration preserves its reported price range; entering a fixed cost replaces that range.

Durations are labeled planned visits and remain editable. Google Places does not expose typical visit duration or general admission fees; these are never presented as Google-verified facts. Reported place prices are estimates, not guaranteed admission prices.

Drag, keyboard drag, and Move up/down use the same reorder function. Valid reorders commit immediately through the existing revision/idempotency and save-recovery flow. Only affected scheduling conflicts open the review dialog: closure, insufficient time before closing, overlap/midnight overflow or travel conflict. Missing prices, locations or opening hours never trigger reorder confirmation. Known hours, durations and route legs are reused locally; missing travel legs use rough coordinate-based gaps. The existing order stays visible until a conflicting reorder is accepted, and cancel leaves it unchanged. No model or place lookup is dispatched for reorder validation. Map routes already displayed in this workspace are reused by ordered stop coordinates and travel mode; genuinely changed routes are debounced and fetched separately.
