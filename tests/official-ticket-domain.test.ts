import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  officialTicketQuoteSchema,
  type OfficialTicketQuote,
} from "@/lib/domain/official-ticket-price";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import {
  activityAlternativeSchema,
  activitySchema,
  itinerarySchema,
  type Plan,
} from "@/lib/domain/schema";
import {
  activityCost,
  activityCostLabel,
  activityCostRange,
  activityPriceBasis,
  activityPriceSource,
  publicItinerary,
  toItinerary,
  totals,
  usableOfficialTicket,
} from "@/lib/domain/itinerary";
import { googleReferences } from "@/lib/domain/place-storage";
import { refreshGooglePlaces } from "@/lib/server/place-refresh";
import { googlePlace } from "@/lib/server/google-places";
import { FileRepository } from "@/lib/server/repository";

vi.mock("@/lib/server/google-places", () => ({ googlePlace: vi.fn() }));
const directories: string[] = [];

function fixture() {
  const trip = makeDemoTrip(defaultTripInput())!;
  trip.input.currency = "USD";
  trip.input.travelers = 2;
  for (const day of trip.days)
    for (const activity of day.activities) {
      activity.cost = 0;
      activity.costStatus = "user";
      activity.costBasis = "group";
    }
  const activity = trip.days[0].activities[0];
  activity.cost = null;
  activity.costStatus = "unknown";
  activity.costBasis = "group";
  activity.costRange = null;
  activity.priceLevel = null;
  const quote: OfficialTicketQuote = {
    amount: 2300,
    currency: "USD",
    evidence: "Adult general admission: USD 23.00. Includes permanent collection.",
    sourceUrl: "https://museum.example/tickets",
    checkedAt: "2026-01-01T12:00:00.000Z",
    visitDate: trip.days[0].date,
  };
  activity.officialTicket = quote;
  activity.priceEstimate = {
    min: 1000,
    max: 1400,
    currency: "USD",
    basis: "group",
    estimatedAt: "2026-12-07T00:00:00Z",
    method: "ai",
    scope: "city-category",
  };
  return { trip, activity, quote, date: trip.days[0].date };
}

afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("stored official adult ticket schema", () => {
  it("keeps legacy trips readable and adds the same bounded quote to main and alternative places", () => {
    const { trip, activity, quote } = fixture();
    expect(activitySchema.parse(activity).officialTicket).toEqual(quote);
    const alternative = { ...activity.alternatives![0], officialTicket: quote };
    expect(activityAlternativeSchema.parse(alternative).officialTicket).toEqual(quote);
    delete activity.officialTicket;
    expect(itinerarySchema.parse(trip).days[0].activities[0].officialTicket).toBeUndefined();
  });

  it.each([
    { amount: -1 },
    { amount: 1.5 },
    { amount: 1000000001 },
    { amount: Infinity },
    { currency: "usd" },
    { evidence: " " },
    { evidence: "x".repeat(1201) },
    { sourceUrl: "http://museum.example/tickets" },
    { sourceUrl: "javascript:alert(1)" },
    { sourceUrl: "not a url" },
    { sourceUrl: "https://user:secret@museum.example/tickets" },
    { checkedAt: "yesterday" },
    { visitDate: "2027-02-30" },
    { basis: "group" },
  ])("rejects malformed or unsafe persisted evidence: %j", (patch) => {
    expect(officialTicketQuoteSchema.safeParse({ ...fixture().quote, ...patch }).success).toBe(
      false,
    );
  });
});

describe("official adult admission price selection", () => {
  it.each([
    { freeVisit: "admission" as const, label: "Free admission" },
    { freeVisit: "public-viewing" as const, label: "Free to view" },
  ])("counts explicit $freeVisit as zero in the trip currency", ({ freeVisit, label }) => {
    const { trip, activity, quote, date } = fixture();
    activity.officialTicket = { ...quote, amount: 0, currency: "EUR", freeVisit };
    expect(activityPriceSource(activity, date)).toBe("official");
    expect(activityCostRange(activity, 3, "USD", date)).toEqual({
      min: 0,
      max: 0,
      currency: "USD",
    });
    expect(activityCostLabel(activity, 3, "USD", date)).toBe(label);
    expect(totals(trip)).toMatchObject({ total: 0, totalMax: 0, unknown: 0 });
    expect(activityCostLabel(activity, 3, "USD", trip.days[1].date)).not.toContain("Free");
    expect(activityCost(activity, 3, trip.days[1].date)).toBe(1200);
  });

  it("keeps a generic older foreign zero quote distinct from explicitly verified free visits", () => {
    const { trip, activity, quote, date } = fixture();
    activity.officialTicket = { ...quote, amount: 0, currency: "EUR" };
    expect(activityCostRange(activity, 3, "USD", date)).toEqual({
      min: 0,
      max: 0,
      currency: "EUR",
    });
    expect(activityCostLabel(activity, 3, "USD", date)).toBe(
      "€0.00 EUR official adult admission · group of 3",
    );
    expect(totals(trip)).toMatchObject({ total: 0, unknown: 1 });
  });

  it.each([
    { cost: 500, costStatus: "user" as const, expected: "user", amount: 500 },
    { cost: 700, costStatus: "source" as const, expected: "source", amount: 700 },
    { costRange: { min: 1000, max: 2000, currency: "USD" }, expected: "source", amount: 1000 },
    { priceLevel: "PRICE_LEVEL_FREE" as const, expected: "source", amount: 0 },
  ])(
    "keeps user and direct provider price priority ahead of explicit free metadata: %j",
    ({ expected, amount, ...patch }) => {
      const { activity, quote, date } = fixture();
      const selected = {
        ...activity,
        officialTicket: {
          ...quote,
          amount: 0,
          currency: "EUR",
          freeVisit: "public-viewing" as const,
        },
        ...patch,
      };
      expect(activityPriceSource(selected, date)).toBe(expected);
      expect(activityCost(selected, 2, date)).toBe(amount);
      expect(activityCostLabel(selected, 2, "USD", date)).not.toBe("Free to view");
    },
  );

  it("uses a fixed per-adult amount before AI and legacy estimates, without multiplying twice", () => {
    const { activity, date } = fixture();
    activity.cost = 800;
    activity.costStatus = "estimated";
    expect(activityPriceSource(activity, date)).toBe("official");
    expect(activityPriceBasis(activity, date)).toBe("person");
    expect(activityCost(activity, 2, date)).toBe(4600);
    expect(activityCostRange(activity, 2, "USD", date)).toEqual({
      min: 4600,
      max: 4600,
      currency: "USD",
    });
    expect(activityCostLabel(activity, 2, "USD", date)).toBe(
      "$46.00 official adult admission · group of 2",
    );
  });

  it("preserves user prices and usable source ranges, fixed prices and free prices as higher priority", () => {
    const { activity, date } = fixture();
    expect(activityPriceSource({ ...activity, cost: 500, costStatus: "user" }, date)).toBe("user");
    expect(
      activityPriceSource(
        { ...activity, costRange: { min: 100, max: 200, currency: "USD" } },
        date,
      ),
    ).toBe("source");
    expect(activityPriceSource({ ...activity, cost: 500, costStatus: "source" }, date)).toBe(
      "source",
    );
    expect(activityPriceSource({ ...activity, priceLevel: "PRICE_LEVEL_FREE" }, date)).toBe(
      "source",
    );
  });

  it("requires the actual visit date when supplied, never expires checkedAt, and keeps old calls compatible", () => {
    const { activity, quote, date, trip } = fixture();
    expect(usableOfficialTicket(activity, date)).toEqual(quote);
    expect(usableOfficialTicket(activity)).toEqual(quote);
    expect(usableOfficialTicket(activity, trip.days[1].date)).toBeNull();
    expect(activityPriceSource(activity, trip.days[1].date)).toBe("ai");
    expect(activityPriceBasis(activity, trip.days[1].date)).toBe("group");
    expect(activityCost(activity, 2, trip.days[1].date)).toBe(1200);
    expect(activityCostLabel(activity, 2, "USD", trip.days[1].date)).not.toContain("official");
    delete activity.priceEstimate;
    expect(activityPriceSource(activity, trip.days[1].date)).toBe("unknown");
  });

  it("retains official provenance for zero admission instead of treating zero as missing", () => {
    const { activity, quote, date } = fixture();
    activity.officialTicket = { ...quote, amount: 0 };
    expect(activityCost(activity, 3, date)).toBe(0);
    expect(activityCostLabel(activity, 3, "USD", date)).toBe(
      "$0.00 official adult admission · group of 3",
    );
  });

  it("counts only selected date-matching tickets and excludes foreign-currency evidence from budgets", () => {
    const { trip, activity, quote } = fixture();
    activity.alternatives![0].officialTicket = { ...quote, amount: 9000 };
    expect(totals(trip)).toMatchObject({ total: 4600, totalMax: 4600, unknown: 0 });
    activity.officialTicket = { ...quote, visitDate: trip.days[1].date };
    expect(totals(trip)).toMatchObject({ total: 1200, totalMax: 1200, unknown: 0 });
    activity.officialTicket = { ...quote, currency: "EUR" };
    expect(activityCostLabel(activity, 2, "USD", quote.visitDate)).toContain(
      "EUR official adult admission",
    );
    expect(totals(trip)).toMatchObject({ total: 0, totalMax: 0, unknown: 1 });
  });
});

describe("independent official evidence persistence", () => {
  it("retains the quote on main and alternative places through public extraction, storage and Google refresh", async () => {
    const { trip, activity, quote, date } = fixture();
    const source = {
      provider: "google" as const,
      id: "main-google",
      url: "https://maps.google.com/place",
      retrievedAt: "2026-12-07T00:00:00Z",
    };
    activity.googlePlaceId = source.id;
    activity.sources = [source];
    const alternative = activity.alternatives![0];
    alternative.googlePlaceId = "alternative-google";
    alternative.sources = [{ ...source, id: alternative.googlePlaceId }];
    alternative.officialTicket = { ...quote, amount: 1800 };
    const extracted = toItinerary(trip);
    const publicTrip = publicItinerary({ ...trip, ownerId: "private" } as Plan);
    expect(extracted.days[0].activities[0].officialTicket).toEqual(quote);
    expect(publicTrip.days[0].activities[0].alternatives![0].officialTicket).toEqual(
      alternative.officialTicket,
    );
    const directory = await mkdtemp(join(tmpdir(), "voyager-official-tickets-"));
    directories.push(directory);
    const repository = new FileRepository(directory);
    await repository.transaction(async (transaction) => transaction.set("plans", trip.id, trip));
    const stored = await repository.get<typeof trip>("plans", trip.id);
    expect(stored).toEqual(googleReferences(trip));
    expect(stored!.days[0].activities[0].officialTicket).toEqual(quote);
    expect(stored!.days[0].activities[0].alternatives![0].officialTicket).toEqual(
      alternative.officialTicket,
    );
    vi.mocked(googlePlace).mockImplementation(async (id) => ({
      id,
      googlePlaceId: id,
      name: "Refreshed venue",
      address: "Refreshed address",
      category: "museum",
      location: null,
      hours: null,
      openingHours: null,
      source: { ...source, id },
    }));
    const refreshed = await refreshGooglePlaces(stored!);
    expect(refreshed.days[0].activities[0].officialTicket).toEqual(quote);
    expect(refreshed.days[0].activities[0].alternatives![0].officialTicket).toEqual(
      alternative.officialTicket,
    );
    expect(activityPriceSource(refreshed.days[0].activities[0], date)).toBe("official");
    expect(itinerarySchema.parse(refreshed).days[0].activities[0].officialTicket).toEqual(quote);
  });
});
