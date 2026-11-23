# Voyager

A personal itinerary planner with daily schedules, maps, manual editing, AI revision previews, saved trips, and role-based collaboration. Avatars use the uppercase first letter of the username.

## Run locally

Requires Node.js 22+ and npm.

```sh
npm ci
cp .env.example .env.local
npm run dev
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000).

The provided `.env.local` already contains placeholders and selects **local demo mode**. Demo mode makes no requests to Firebase, OpenRouter, Google Maps, or Geoapify. It supports Lisbon, Paris, and Tokyo with a fixed place collection and rule-based sample revisions. It does not perform real LLM inference, provide live ratings, or calculate real directions.

You can create local demo accounts, save trips, and test sharing/collaboration between separate browser sessions. Local account passwords are scrypt-hashed; demo data is stored in ignored `.data/`. Guest drafts are scoped to a browser tab. Never use real passwords or sensitive travel information in the demo. Restarting the server may sign demo accounts out; they can sign in again.

## Connect services later

Follow [service setup](docs/setup.md), replace the placeholders, then set **both** `APP_MODE` and `NEXT_PUBLIC_APP_MODE` to `connected`. Restart the development server; rebuild for deployment after changing any `NEXT_PUBLIC_*` value.

`.env.local`, service account files, private keys, local data, and build/test artifacts are ignored by Git. `.env.example` is a safe, tracked template. No credentials are included in the source.

## Checks

```sh
npm run typecheck
npm run lint
npm test
npm run build
npm run test:e2e
npm run format:check
```

The E2E suite starts an isolated demo server on port 3100 and uses disposable data under `test-results/`. Install its browser once with `npx playwright install chromium`. All automated tests use local or mocked services, so they do not consume external quotas. Do not point this test suite at a live deployment.

For a local production-mode demo preview only:

```sh
npm run build
ALLOW_DEMO_DEPLOYMENT=true npm start
```

Demo mode is blocked in production by default. Deploy connected mode for real users.

## Implementation

- Next.js App Router and strict TypeScript.
- React Hook Form + Zod for shared validation; Radix primitives for accessible overlays/selects; dnd-kit with keyboard and menu alternatives.
- Locally bundled fonts; lazy-loaded Firebase and Google Maps integrations.
- Firebase email/password auth, server-verified identity, Firestore live listeners, and transactional optimistic concurrency.
- OpenRouter free-only structured output with compact prompts, progressive day previews, content-aware timeouts, bounded repair, no-training/no-retention routing, application quotas, and safe latency metrics. See [inference configuration](docs/setup.md#2-openrouter-free-only-inference).
- Google Maps for city suggestions, canonical places, current details, time zones, maps and routes; Geoapify only for temporary Google outages.

See [architecture and API contracts](docs/architecture.md), [DESIGN.md](DESIGN.md), and [UX-CONTRACT.md](UX-CONTRACT.md).

Core UC-01–11 and guest-to-account saving are implemented. PDF export and historical-version restore are intentionally deferred. Connected-service behavior must be smoke-tested after credentials and provider settings are supplied.
