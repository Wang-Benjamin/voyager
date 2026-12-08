import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import type { Activity, ActivityAlternative, Itinerary } from "@/lib/domain/schema";
import type {
  OfficialMenuEvidence,
  OfficialTicketPriceResult,
  OfficialTicketQuote,
  OfficialWebsiteEvidence,
} from "@/lib/domain/official-ticket-price";
import { officialTicketPrice } from "@/lib/server/official-ticket-price";
import { enrichOfficialTicketPrices } from "@/lib/server/official-ticket-enrichment";
import { activityPriceSource } from "@/lib/domain/itinerary";

vi.mock("@/lib/server/official-ticket-price", () => ({ officialTicketPrice: vi.fn() }));
const checkedAt = "2026-12-07T00:00:00.000Z";
function fields(id: string) {
  return {
    name: `Venue ${id}`,
    description: "A visit.",
    category: "museum" as const,
    cost: null,
    costBasis: "person" as const,
    costStatus: "unknown" as const,
    address: "Address",
    location: null,
    placeId: `candidate-${id}`,
    googlePlaceId: `google-${id}`,
    hours: null,
    openingHours: null,
    sources: [{ provider: "google" as const, id, url: null, retrievedAt: checkedAt }],
  };
}
function stop(id: string, patch: Partial<Activity> = {}): Activity {
  return { ...fields(id), id: `activity-${id}`, startTime: "09:00", duration: 60, ...patch };
}
function alternative(id: string, patch: Partial<ActivityAlternative> = {}): ActivityAlternative {
  return { ...fields(id), recommendationReason: "Another museum option.", ...patch };
}
function fixture(activities = [stop("main")]): Itinerary {
  const sample = makeDemoTrip(defaultTripInput())!;
  return {
    ...sample,
    input: { ...sample.input, endDate: sample.days[0].date },
    days: [{ ...sample.days[0], activities }],
  };
}
function found(amount = 2500, kind?: "set-meal" | "standard-activity"): OfficialTicketPriceResult {
  return {
    status: "found",
    price: {
      amount,
      currency: "USD",
      evidence: `Adult admission USD ${amount / 100}`,
      sourceUrl: "https://official.example/tickets",
      checkedAt,
      ...(kind && { kind }),
    },
  };
}
function existing(date: string): OfficialTicketQuote {
  const result = found();
  if (result.status !== "found") throw new Error("fixture");
  return { ...result.price, visitDate: date };
}
async function tick() {
  for (let index = 0; index < 8; index++) await Promise.resolve();
}
beforeEach(() => {
  vi.stubEnv("APP_MODE", "connected");
  vi.mocked(officialTicketPrice)
    .mockReset()
    .mockImplementation(async (_id, _date, options) => found(2500, options.kind));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("automatic official admission price enrichment", () => {
  it("enriches final main stops and saved alternatives without replacing independent AI metadata or sources", async () => {
    const estimate = {
      min: 1800,
      max: 1800,
      currency: "USD",
      basis: "person" as const,
      method: "ai" as const,
      scope: "city-category" as const,
      estimatedAt: checkedAt,
    };
    const trip = fixture([
      stop("main", { priceEstimate: estimate, alternatives: [alternative("other")] }),
    ]);
    const snapshot = structuredClone(trip);
    const result = await enrichOfficialTicketPrices(trip, { requestId: "generation" });
    expect(officialTicketPrice).toHaveBeenCalledTimes(2);
    expect(result.days[0].activities[0]).toMatchObject({
      cost: null,
      costStatus: "unknown",
      priceEstimate: estimate,
      officialTicket: { amount: 2500, visitDate: trip.days[0].date },
    });
    expect(result.days[0].activities[0].alternatives![0].officialTicket).toMatchObject({
      amount: 2500,
      visitDate: trip.days[0].date,
    });
    expect(result.days[0].activities[0].sources).toBe(trip.days[0].activities[0].sources);
    expect(vi.mocked(officialTicketPrice).mock.calls[0][2].requestId).toBe("generation");
    expect(trip).toEqual(snapshot);
  });
  it("collects every category and already-priced venues while preserving source and user price priority", async () => {
    const trip = fixture([
      stop("food", { category: "food" }),
      stop("shopping", { category: "shopping" }),
      stop("other", { category: "other" }),
      stop("manual", { cost: 0, costStatus: "user" }),
      stop("source", { cost: 1500, costStatus: "source" }),
      stop("range", { costRange: { min: 1000, max: 2000, currency: "EUR" } }),
      stop("free", { priceLevel: "PRICE_LEVEL_FREE" }),
    ]);
    const result = await enrichOfficialTicketPrices(trip, {});
    expect(officialTicketPrice).toHaveBeenCalledTimes(7);
    expect(result.days[0].activities.map((place) => place.officialTicket?.kind)).toEqual([
      "set-meal",
      "standard-activity",
      "standard-activity",
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(result.days[0].activities.every((place) => place.officialTicket)).toBe(true);
    expect(
      result.days[0].activities
        .slice(3)
        .map((place) => activityPriceSource(place, trip.days[0].date)),
    ).toEqual(["user", "source", "source", "source"]);
    result.days[0].activities.forEach((place, index) => {
      const original = trip.days[0].activities[index];
      expect(place.cost).toBe(original.cost);
      expect(place.costRange).toBe(original.costRange);
      expect(place.costStatus).toBe(original.costStatus);
    });
  });
  it("deduplicates a canonical place and date across main stops and alternatives", async () => {
    const trip = fixture([
      stop("main", { alternatives: [alternative("alias", { googlePlaceId: "google-shared" })] }),
      stop("shared", {
        alternatives: [alternative("alias-two", { googlePlaceId: "google-shared" })],
      }),
    ]);
    const result = await enrichOfficialTicketPrices(trip, {});
    expect(officialTicketPrice).toHaveBeenCalledTimes(2);
    const quote = result.days[0].activities[1].officialTicket;
    expect(result.days[0].activities[0].alternatives![0].officialTicket).toBe(quote);
    expect(result.days[0].activities[1].alternatives![0].officialTicket).toBe(quote);
  });

  it("keeps lunch-only menu evidence for midday visits and collects no menu estimate for a source-priced stop", async () => {
    const evidence: OfficialMenuEvidence = {
      sourceUrl: "https://official.example/menu",
      currency: "CAD",
      items: [
        { label: "Lunch Prix Fixe", amount: 4800, lunchOnly: true },
        { label: "Grilled salmon", amount: 3600 },
      ],
    };
    vi.mocked(officialTicketPrice).mockImplementation(async (_id, _date, options) => {
      options.onMenuEvidence?.(evidence);
      return { status: "unavailable", website: "https://official.example/" };
    });
    const trip = fixture([
      stop("midday", { category: "food", startTime: "12:00" }),
      stop("evening", { category: "food", startTime: "18:00" }),
      stop("source", {
        category: "food",
        startTime: "20:00",
        costRange: { min: 3000, max: 4900, currency: "CAD" },
      }),
    ]);
    const menuEvidence = new Map<string, OfficialMenuEvidence>();
    expect(await enrichOfficialTicketPrices(trip, { menuEvidence })).toBe(trip);
    expect(officialTicketPrice).toHaveBeenCalledTimes(3);
    expect(menuEvidence).toEqual(
      new Map([
        ["google-midday", evidence],
        ["google-evening", { ...evidence, items: [evidence.items[1]] }],
      ]),
    );
  });

  it("collects each missing-price place's website text on the same lookup across categories", async () => {
    vi.mocked(officialTicketPrice).mockImplementation(async (id, _date, options) => {
      const sourceUrl = `https://${id}.example/visit`;
      options.onWebsiteEvidence?.({ sourceUrl, lines: [`Public visit information for ${id}.`] });
      return { status: "unavailable", website: sourceUrl };
    });
    const trip = fixture([
      stop("museum", { alternatives: [alternative("museum-alternative")] }),
      stop("tour", { category: "other" }),
      stop("meal", { category: "food" }),
      stop("known", { category: "nature", priceLevel: "PRICE_LEVEL_FREE" }),
    ]);
    const websiteEvidence = new Map<string, OfficialWebsiteEvidence>();
    expect(await enrichOfficialTicketPrices(trip, { websiteEvidence })).toBe(trip);
    expect(officialTicketPrice).toHaveBeenCalledTimes(5);
    expect([...websiteEvidence.keys()]).toEqual([
      "google-museum",
      "google-museum-alternative",
      "google-tour",
      "google-meal",
    ]);
    expect(websiteEvidence.get("google-museum-alternative")).toEqual({
      sourceUrl: "https://google-museum-alternative.example/visit",
      lines: ["Public visit information for google-museum-alternative."],
    });
  });

  it("keeps public viewing and a guided visit to the same venue independently priced", async () => {
    vi.mocked(officialTicketPrice).mockImplementation(async (_id, _date, options) => {
      if (!options.freeVisitContext?.exteriorVisit) return found(2500);
      return {
        status: "found",
        price: {
          amount: 0,
          freeVisit: "public-viewing",
          currency: options.freeVisitContext.currency,
          evidence: "A pedestrian public plaza provides views of the exterior.",
          sourceUrl: "https://official.example/visit",
          checkedAt,
        },
      };
    });
    const trip = fixture([
      stop("viewing", {
        googlePlaceId: "google-shared",
        category: "sightseeing",
        description: "See the building exterior from the public plaza.",
      }),
      stop("tour", {
        googlePlaceId: "google-shared",
        category: "sightseeing",
        description: "Take a guided tour of the building.",
      }),
    ]);
    const result = await enrichOfficialTicketPrices(trip, {});
    const [viewing, tour] = result.days[0].activities;
    expect(viewing.officialTicket).toMatchObject({ amount: 0, freeVisit: "public-viewing" });
    expect(tour.officialTicket).toMatchObject({ amount: 2500 });
    expect(tour.officialTicket).not.toHaveProperty("freeVisit");
    expect(vi.mocked(officialTicketPrice).mock.calls[0][2].pageCache).toBe(
      vi.mocked(officialTicketPrice).mock.calls[1][2].pageCache,
    );
    expect(vi.mocked(officialTicketPrice).mock.calls[1][2]).not.toHaveProperty("freeVisitContext");
  });

  it("uses park access evidence for the grounds and keeps booked attractions in a separate lookup", async () => {
    vi.mocked(officialTicketPrice).mockImplementation(async (_id, _date, options) => {
      if (!options.freeVisitContext?.parkVisit) return found(2400);
      return {
        status: "found",
        price: {
          amount: 0,
          freeVisit: "admission",
          currency: options.freeVisitContext.currency,
          evidence: "There is no admission fee for the park.",
          sourceUrl: "https://official.example/faq",
          checkedAt,
        },
      };
    });
    const trip = fixture([
      stop("grounds", {
        googlePlaceId: "google-park",
        name: "Riverside Park",
        description: "Walk the public paths.",
        category: "nature",
        alternatives: [
          alternative("another-park", {
            name: "Heritage Park",
            category: "nature",
            recommendationReason: "Another outdoor park option.",
          }),
          alternative("rink", { name: "Riverside Park Skating Ribbon", category: "nature" }),
        ],
      }),
      stop("facility", {
        googlePlaceId: "google-park",
        name: "Riverside Park",
        description: "Go ice skating.",
        category: "nature",
      }),
    ]);
    const priced = await enrichOfficialTicketPrices(trip);
    const [grounds, facility] = priced.days[0].activities;
    expect(grounds.officialTicket).toMatchObject({ amount: 0, freeVisit: "admission" });
    expect(grounds.alternatives![0].officialTicket).toMatchObject({
      amount: 0,
      freeVisit: "admission",
    });
    expect(grounds.alternatives![1].officialTicket).toMatchObject({ amount: 2400 });
    expect(facility.officialTicket).toMatchObject({ amount: 2400 });
    expect(facility.officialTicket).not.toHaveProperty("freeVisit");
  });
  it("verifies each visit date but passes one request-owned page cache across dates", async () => {
    const trip = fixture();
    const nextDay = makeDemoTrip(defaultTripInput())!.days[1];
    trip.input.endDate = nextDay.date;
    trip.days.push({
      ...nextDay,
      activities: [stop("second-date", { googlePlaceId: "google-main" })],
    });
    const result = await enrichOfficialTicketPrices(trip, {});
    expect(vi.mocked(officialTicketPrice).mock.calls.map((call) => call[1])).toEqual(
      trip.days.map((day) => day.date),
    );
    const caches = vi.mocked(officialTicketPrice).mock.calls.map((call) => call[2].pageCache);
    expect(caches[0]).toBeInstanceOf(Map);
    expect(caches[1]).toBe(caches[0]);
    expect(result.days[1].activities[0].officialTicket!.visitDate).toBe(nextDay.date);
  });
  it("forwards prechecked websites and skips explicit missing or blank entries without service requests", async () => {
    const trip = fixture([stop("known"), stop("missing"), stop("blank"), stop("unresolved")]);
    await enrichOfficialTicketPrices(trip, {
      officialWebsites: new Map([
        ["google-known", "https://known.example/"],
        ["google-missing", null],
        ["google-blank", "  \t"],
      ]),
    });
    const options = vi.mocked(officialTicketPrice).mock.calls.map((call) => call[2]);
    expect(options[0].website).toBe("https://known.example/");
    expect(options[1]).not.toHaveProperty("website");
    expect(vi.mocked(officialTicketPrice).mock.calls.map((call) => call[0])).toEqual([
      "google-known",
      "google-unresolved",
    ]);
  });
  it("uses independent canonical IDs only with a server-known URL and shares their quotes across primary and alternative", async () => {
    const trip = fixture([
      stop("independent", {
        googlePlaceId: null,
        placeId: "geoapify:42",
        category: "food",
        alternatives: [
          alternative("independent-alias", {
            googlePlaceId: null,
            placeId: "geoapify:42",
            category: "food",
          }),
        ],
      }),
      stop("invalid-google", {
        googlePlaceId: "bad/id",
        placeId: "geoapify:43",
        category: "other",
      }),
      stop("missing-id", { googlePlaceId: null }),
      stop("empty-url", { googlePlaceId: null }),
    ]);
    const result = await enrichOfficialTicketPrices(trip, {
      officialWebsites: new Map([
        ["geoapify:42", "https://restaurant.example/menu"],
        ["geoapify:43", "https://workshop.example/prices"],
        ["candidate-empty-url", " "],
      ]),
    });
    const calls = vi.mocked(officialTicketPrice).mock.calls;
    expect(calls.map((call) => call[0])).toEqual(["geoapify:42", "geoapify:43"]);
    expect(calls[0][2]).toMatchObject({
      website: "https://restaurant.example/menu",
      kind: "set-meal",
    });
    expect(calls[1][2]).toMatchObject({
      website: "https://workshop.example/prices",
      kind: "standard-activity",
    });
    expect(result.days[0].activities[0].alternatives![0].officialTicket).toBe(
      result.days[0].activities[0].officialTicket,
    );
    expect(result.days[0].activities[2]).toBe(trip.days[0].activities[2]);
    expect(result.days[0].activities[3]).toBe(trip.days[0].activities[3]);
  });
  it("deduplicates each place/date/kind independently and does not reuse admission as a meal quote", async () => {
    const trip = fixture([
      stop("main", {
        alternatives: [
          alternative("meal", { googlePlaceId: "google-main", category: "food" }),
          alternative("meal-alias", { googlePlaceId: "google-main", category: "food" }),
          alternative("activity", { googlePlaceId: "google-main", category: "shopping" }),
        ],
      }),
    ]);
    trip.days[0].activities[0].officialTicket = existing(trip.days[0].date);
    const result = await enrichOfficialTicketPrices(trip, {});
    expect(officialTicketPrice).toHaveBeenCalledTimes(2);
    expect(vi.mocked(officialTicketPrice).mock.calls.map((call) => call[2].kind)).toEqual([
      "set-meal",
      "standard-activity",
    ]);
    const alternatives = result.days[0].activities[0].alternatives!;
    expect(alternatives[0].officialTicket?.kind).toBe("set-meal");
    expect(alternatives[1].officialTicket).toBe(alternatives[0].officialTicket);
    expect(alternatives[2].officialTicket?.kind).toBe("standard-activity");
    expect(result.days[0].activities[0].officialTicket).toBe(
      trip.days[0].activities[0].officialTicket,
    );
  });
  it("does not apply an admission quote returned for a meal or standard-activity job", async () => {
    const trip = fixture([
      stop("meal", { category: "food" }),
      stop("service", { category: "other" }),
    ]);
    vi.mocked(officialTicketPrice).mockResolvedValue(found());
    expect(await enrichOfficialTicketPrices(trip)).toBe(trip);
  });
  it("reuses a saved same-date quote across aliases without expiring its checkedAt", async () => {
    const trip = fixture([
      stop("main", { alternatives: [alternative("alias", { googlePlaceId: "google-main" })] }),
    ]);
    trip.days[0].activities[0].officialTicket = {
      ...existing(trip.days[0].date),
      checkedAt: "2020-01-01T00:00:00.000Z",
    };
    const result = await enrichOfficialTicketPrices(trip, {});
    expect(officialTicketPrice).not.toHaveBeenCalled();
    expect(result.days[0].activities[0].officialTicket).toBe(
      trip.days[0].activities[0].officialTicket,
    );
    expect(result.days[0].activities[0].alternatives![0].officialTicket).toBe(
      trip.days[0].activities[0].officialTicket,
    );
  });
  it("refreshes a date mismatch when possible and preserves the old data on independent failure", async () => {
    const trip = fixture();
    const old = existing("2026-01-01");
    trip.days[0].activities[0].officialTicket = old;
    const result = await enrichOfficialTicketPrices(trip, {});
    expect(result.days[0].activities[0].officialTicket!.visitDate).toBe(trip.days[0].date);
    expect(trip.days[0].activities[0].officialTicket).toBe(old);
    vi.mocked(officialTicketPrice).mockRejectedValue(new Error("website unavailable"));
    expect(await enrichOfficialTicketPrices(trip, {})).toBe(trip);
  });
  it("continues other places after a website failure or unavailable quote", async () => {
    const trip = fixture([stop("failed"), stop("unavailable"), stop("good")]);
    vi.mocked(officialTicketPrice)
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce({ status: "unavailable", website: null })
      .mockResolvedValueOnce(found());
    const result = await enrichOfficialTicketPrices(trip, {});
    expect(result.days[0].activities[0]).toBe(trip.days[0].activities[0]);
    expect(result.days[0].activities[1]).toBe(trip.days[0].activities[1]);
    expect(result.days[0].activities[2].officialTicket).toBeTruthy();
  });
  it("prioritizes missing-price jobs with at most four lookups running and eventually collects already-priced venues", async () => {
    const trip = fixture(
      Array.from({ length: 7 }, (_, index) =>
        stop(String(index), index < 4 ? { cost: 1200, costStatus: "user" } : {}),
      ),
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let active = 0;
    let maximum = 0;
    vi.mocked(officialTicketPrice).mockImplementation(async () => {
      active++;
      maximum = Math.max(maximum, active);
      await gate;
      active--;
      return found();
    });
    const task = enrichOfficialTicketPrices(trip, {});
    await tick();
    expect(officialTicketPrice).toHaveBeenCalledTimes(4);
    expect(vi.mocked(officialTicketPrice).mock.calls.map((call) => call[0])).toEqual([
      "google-4",
      "google-5",
      "google-6",
      "google-0",
    ]);
    release();
    const result = await task;
    expect(maximum).toBe(4);
    expect(officialTicketPrice).toHaveBeenCalledTimes(7);
    expect(result.days[0].activities.every((place) => place.officialTicket)).toBe(true);
  });
  it("stops queued work at its shared budget and safely ignores late completions", async () => {
    vi.useFakeTimers();
    const trip = fixture(Array.from({ length: 7 }, (_, index) => stop(String(index))));
    let release!: (value: OfficialTicketPriceResult) => void;
    vi.mocked(officialTicketPrice).mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const task = enrichOfficialTicketPrices(trip, { timeBudgetMs: 10 });
    await tick();
    await vi.advanceTimersByTimeAsync(10);
    expect(await task).toBe(trip);
    expect(officialTicketPrice).toHaveBeenCalledTimes(4);
    expect(vi.mocked(officialTicketPrice).mock.calls.every((call) => call[2].signal.aborted)).toBe(
      true,
    );
    release(found());
    await tick();
    expect(trip.days[0].activities.every((place) => !place.officialTicket)).toBe(true);
  });
  it("throws on caller cancellation without returning or mutating a partially enriched trip", async () => {
    const trip = fixture([stop("completed"), stop("pending")]);
    const snapshot = structuredClone(trip);
    vi.mocked(officialTicketPrice)
      .mockResolvedValueOnce(found())
      .mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const task = enrichOfficialTicketPrices(trip, { signal: controller.signal });
    await tick();
    controller.abort(new DOMException("Cancelled", "AbortError"));
    await expect(task).rejects.toMatchObject({ name: "AbortError" });
    expect(trip).toEqual(snapshot);
  });
  it.each([
    { amount: -1 },
    { currency: "usd" },
    { sourceUrl: "javascript:alert(1)" },
    { evidence: "" },
  ])("ignores malformed found quotes %j", async (patch) => {
    const result = found();
    if (result.status !== "found") throw new Error("fixture");
    vi.mocked(officialTicketPrice).mockResolvedValue({
      ...result,
      price: { ...result.price, ...patch },
    });
    const trip = fixture();
    expect(await enrichOfficialTicketPrices(trip, {})).toBe(trip);
  });
  it("skips website work in Demo or with no remaining caller budget", async () => {
    const trip = fixture();
    expect(await enrichOfficialTicketPrices(trip, { timeBudgetMs: 0 })).toBe(trip);
    vi.stubEnv("APP_MODE", "demo");
    expect(await enrichOfficialTicketPrices(trip, {})).toBe(trip);
    expect(officialTicketPrice).not.toHaveBeenCalled();
  });
});
