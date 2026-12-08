import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  activitySchema,
  activityAlternativeSchema,
  priceEstimateSchema,
  type Activity,
  type ActivityAlternative,
  type PlaceCandidate,
  type PriceEstimate,
} from "@/lib/domain/schema";
import {
  activityCost,
  activityCostLabel,
  activityCostRange,
  activityPriceBasis,
  activityPriceSource,
  estimateAmount,
  totals,
} from "@/lib/domain/itinerary";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import { googleReferences, needsPlaceRefresh } from "@/lib/domain/place-storage";
import { refreshGooglePlaces } from "@/lib/server/place-refresh";
import { googlePlace } from "@/lib/server/google-places";
import { FileRepository } from "@/lib/server/repository";

vi.mock("@/lib/server/google-places", () => ({ googlePlace: vi.fn() }));
const directories: string[] = [];
const ai: PriceEstimate = {
  min: 1200,
  max: 2200,
  currency: "USD",
  basis: "person",
  estimatedAt: "2026-12-07T00:00:00.000Z",
  method: "ai",
  scope: "city-category",
};
const menu: PriceEstimate = {
  min: 1800,
  max: 1800,
  currency: "EUR",
  basis: "person",
  estimatedAt: "2026-12-07T00:00:00.000Z",
  method: "ai",
  scope: "official-menu",
  sourceUrl: "https://restaurant.example/menu",
};
const website: PriceEstimate = {
  min: 4200,
  max: 4200,
  currency: "EUR",
  basis: "group",
  estimatedAt: ai.estimatedAt,
  method: "ai",
  scope: "official-website",
  sourceUrl: "https://activity.example/prices",
};
const googleSource = {
  provider: "google" as const,
  id: "primary-google",
  url: "https://maps.google.com/place",
  retrievedAt: "2026-12-07T00:00:00.000Z",
};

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
  return trip;
}
function alternative(activity: Activity, placeId = "alternate-google"): ActivityAlternative {
  return {
    placeId,
    googlePlaceId: placeId,
    name: "Live alternative name",
    description: "Another visit of this category.",
    recommendationReason: "An alternative for this city and activity category.",
    category: activity.category,
    address: "Live alternative address",
    location: { lat: 40, lng: -74 },
    openingHours: "Live alternative opening text",
    hours: [{ weekday: 1, opens: "09:00", closes: "17:00" }],
    sources: [{ ...googleSource, id: placeId }],
    cost: null,
    costRange: { min: 5000, max: 7000, currency: "USD" },
    priceLevel: "PRICE_LEVEL_MODERATE",
    costBasis: "person",
    costStatus: "source",
    priceEstimate: { ...ai },
  };
}
function livePlace(id: string, costRange?: PlaceCandidate["costRange"]): PlaceCandidate {
  return {
    id,
    googlePlaceId: id,
    name: `Refreshed ${id}`,
    category: "other",
    address: `Refreshed address ${id}`,
    location: { lat: 41, lng: -73 },
    openingHours: null,
    hours: null,
    costRange,
    source: { ...googleSource, id },
  };
}

afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("independent AI price estimates and nonrecursive alternatives", () => {
  it("accepts official-menu and website estimates on primary and alternative places while preserving legacy estimates", () => {
    const activity = fixture().days[0].activities[0];
    expect(priceEstimateSchema.parse(ai)).toEqual(ai);
    expect(activitySchema.parse({ ...activity, priceEstimate: menu }).priceEstimate).toEqual(menu);
    expect(
      activityAlternativeSchema.parse({ ...alternative(activity), priceEstimate: menu })
        .priceEstimate,
    ).toEqual(menu);
    for (const basis of ["person", "group"] as const) {
      const estimate = { ...website, basis };
      expect(activitySchema.parse({ ...activity, priceEstimate: estimate }).priceEstimate).toEqual(
        estimate,
      );
      expect(
        activityAlternativeSchema.parse({ ...alternative(activity), priceEstimate: estimate })
          .priceEstimate,
      ).toEqual(estimate);
    }
  });

  it.each([
    { sourceUrl: undefined },
    { sourceUrl: "http://restaurant.example/menu" },
    { sourceUrl: "https://user:password@restaurant.example/menu" },
    { sourceUrl: "javascript:alert(1)" },
    { sourceUrl: "https://restaurant.example/" + "x".repeat(2048) },
    { basis: "group" },
    { max: 2000 },
  ])("rejects incomplete or unsupported menu estimate metadata: %j", (patch) => {
    expect(priceEstimateSchema.safeParse({ ...menu, ...patch }).success).toBe(false);
  });
  it.each([
    { sourceUrl: undefined },
    { sourceUrl: "http://activity.example/prices" },
    { sourceUrl: "https://user:password@activity.example/prices" },
    { basis: "venue" },
    { max: 4300 },
  ])("rejects incomplete or unsupported website estimate metadata: %j", (patch) => {
    expect(priceEstimateSchema.safeParse({ ...website, ...patch }).success).toBe(false);
  });
  it("accepts old activities without recommendations or AI pricing", () => {
    const activity = fixture().days[0].activities[0];
    delete activity.alternatives;
    delete activity.priceEstimate;
    const parsed = activitySchema.parse(activity);
    expect(parsed.alternatives).toBeUndefined();
    expect(parsed.priceEstimate).toBeUndefined();
  });

  it.each([
    { min: -1 },
    { max: 0 },
    { min: 12.5 },
    { max: Infinity },
    { min: NaN },
    { max: null },
    { currency: "usd" },
    { basis: "venue" },
    { method: "google" },
    { scope: "google-place" },
    { estimatedAt: "not-a-date" },
  ])("rejects unsupported or invalid AI metadata: %j", (patch) => {
    expect(priceEstimateSchema.safeParse({ ...ai, ...patch }).success).toBe(false);
  });

  it("requires a known alternative identity and reason and forbids schedules or nested alternatives", () => {
    const place = alternative(fixture().days[0].activities[0]);
    expect(activityAlternativeSchema.parse(place)).toEqual(place);
    for (const patch of [
      { placeId: null },
      { placeId: "" },
      { recommendationReason: "" },
      { id: "extra-activity-id" },
      { startTime: "09:00" },
      { duration: 60 },
      { alternatives: [place] },
    ])
      expect(activityAlternativeSchema.safeParse({ ...place, ...patch }).success).toBe(false);
  });

  it("bounds alternatives to three distinct place identities", () => {
    const activity = fixture().days[0].activities[0];
    expect(
      activitySchema.safeParse({
        ...activity,
        alternatives: [
          alternative(activity, "one"),
          alternative(activity, "two"),
          alternative(activity, "three"),
        ],
      }).success,
    ).toBe(true);
    expect(
      activitySchema.safeParse({
        ...activity,
        alternatives: [alternative(activity, "same"), alternative(activity, "same")],
      }).success,
    ).toBe(false);
    expect(
      activitySchema.safeParse({
        ...activity,
        alternatives: ["one", "two", "three", "four"].map((id) => alternative(activity, id)),
      }).success,
    ).toBe(false);
  });
});

describe("price choice and budget totals", () => {
  it.each(["person", "group"] as const)(
    "labels a website %s estimate distinctly without multiplying twice or mixing currencies",
    (basis) => {
      const trip = fixture();
      const activity = trip.days[0].activities[0];
      Object.assign(activity, {
        cost: null,
        costStatus: "unknown",
        priceEstimate: { ...website, basis },
      });
      const amount = basis === "person" ? 8400 : 4200;
      expect(activityCostRange(activity, 2, "USD")).toEqual({
        min: amount,
        max: amount,
        currency: "EUR",
      });
      expect(activityCostLabel(activity, 2, "USD")).toBe(
        `${basis === "person" ? "€84.00" : "€42.00"} EUR website estimate · group of 2`,
      );
      expect(totals(trip)).toMatchObject({ total: 0, unknown: 1 });
      trip.input.currency = "EUR";
      expect(totals(trip)).toMatchObject({ total: amount, totalMax: amount, unknown: 0 });
    },
  );
  it.each([
    { cost: 1000, costStatus: "user" as const, expected: "user" },
    { cost: 1000, costStatus: "source" as const, expected: "source" },
    { costRange: { min: 1000, max: 2000, currency: "USD" }, expected: "source" },
    { priceLevel: "PRICE_LEVEL_FREE" as const, expected: "source" },
  ])("keeps existing usable prices ahead of a website estimate: %j", ({ expected, ...patch }) => {
    const activity = {
      ...fixture().days[0].activities[0],
      cost: null,
      costStatus: "unknown" as const,
      priceEstimate: website,
      ...patch,
    };
    expect(activityPriceSource(activity)).toBe(expected);
    expect(activityCostLabel(activity, 2, "USD")).not.toContain("website estimate");
  });
  it("labels menu estimates distinctly, multiplies per-person amounts once and preserves native currency", () => {
    const trip = fixture();
    const activity = trip.days[0].activities[0];
    Object.assign(activity, { cost: null, costStatus: "unknown", priceEstimate: menu });
    expect(activityCostRange(activity, 2, "USD")).toEqual({
      min: 3600,
      max: 3600,
      currency: "EUR",
    });
    expect(activityCostLabel(activity, 2, "USD")).toBe("€36.00 EUR menu estimate · group of 2");
    expect(totals(trip)).toMatchObject({ total: 0, unknown: 1 });
    trip.input.currency = "EUR";
    expect(totals(trip)).toMatchObject({ total: 3600, totalMax: 3600, unknown: 0 });
  });
  it("converts legacy estimate ranges to one representative amount in minor units", () => {
    expect(estimateAmount({ min: 1200, max: 2200 })).toBe(1700);
    expect(estimateAmount({ min: 1000, max: 1001 })).toBe(1001);
    expect(estimateAmount({ min: 500, max: 500 })).toBe(500);
    expect(estimateAmount({ min: 0, max: 0 })).toBe(0);
  });

  it("prefers user-entered fixed cost to a source range and AI range", () => {
    const activity = {
      ...fixture().days[0].activities[0],
      cost: 3000,
      costBasis: "person" as const,
      priceEstimate: ai,
      costRange: { min: 5000, max: 7000, currency: "USD" },
    };
    expect(activityPriceSource(activity)).toBe("user");
    expect(activityCostRange(activity, 2, "USD")).toEqual({
      min: 6000,
      max: 6000,
      currency: "USD",
    });
    expect(activityCostLabel(activity, 2, "USD")).toBe("$60.00 · group of 2");
  });

  it("prefers reported ranges and known-free places to an independent AI estimate", () => {
    const place = alternative(fixture().days[0].activities[0]);
    expect(activityPriceSource(place)).toBe("source");
    expect(activityCostRange(place, 2, "USD")).toEqual({ min: 10000, max: 14000, currency: "USD" });
    const free = { ...place, cost: 0, costRange: null, priceLevel: "PRICE_LEVEL_FREE" as const };
    expect(activityPriceSource(free)).toBe("source");
    expect(activityCostLabel(free, 2, "USD")).toBe("Free");
  });

  it("uses one estimate amount and its own basis when no numeric source price exists", () => {
    const activity = {
      ...fixture().days[0].activities[0],
      cost: null,
      costStatus: "unknown" as const,
      costBasis: "person" as const,
      priceLevel: "PRICE_LEVEL_MODERATE" as const,
      priceEstimate: { ...ai, basis: "group" as const },
    };
    expect(activityPriceSource(activity)).toBe("ai");
    expect(activityPriceBasis(activity)).toBe("group");
    expect(activityCost(activity, 4)).toBe(1700);
    expect(activityCostRange(activity, 4, "USD")).toEqual({
      min: 1700,
      max: 1700,
      currency: "USD",
    });
    expect(activityCostLabel(activity, 4, "USD")).toBe("$17.00 estimate · group of 4");
    expect(
      activityCostLabel({ ...activity, priceEstimate: { ...ai, min: 0, max: 0 } }, 4, "USD"),
    ).toContain("$0.00 estimate");
    expect(activityCostLabel(activity, 4, "USD")).not.toMatch(/AI|–/);
  });

  it("counts only the chosen activity and multiplies AI per-person prices once", () => {
    const trip = fixture();
    const chosen = trip.days[0].activities[0];
    Object.assign(chosen, {
      cost: null,
      costStatus: "unknown",
      priceEstimate: ai,
      alternatives: [alternative(chosen)],
    });
    expect(totals(trip)).toMatchObject({ total: 3400, totalMax: 3400, unknown: 0 });
  });

  it("keeps foreign source and AI currencies outside a different trip budget", () => {
    const trip = fixture();
    const chosen = trip.days[0].activities[0];
    Object.assign(chosen, {
      cost: null,
      costStatus: "unknown",
      priceEstimate: { ...ai, currency: "JPY" },
    });
    expect(totals(trip)).toMatchObject({ total: 0, totalMax: 0, unknown: 1 });
    expect(activityCostLabel(chosen, 2, "USD")).toContain("JPY estimate");
    Object.assign(chosen, {
      priceEstimate: ai,
      costRange: { min: 2000, max: 3000, currency: "EUR" },
    });
    expect(activityPriceSource(chosen)).toBe("source");
    expect(totals(trip)).toMatchObject({ total: 0, unknown: 1 });
  });
});

describe("recommended-place privacy and refresh", () => {
  it("strips Google facts from alternatives under a non-Google selected activity and retains independent estimates", async () => {
    const trip = fixture();
    const selected = trip.days[0].activities[0];
    selected.alternatives = [alternative(selected)];
    const stored = googleReferences(trip);
    expect(stored.days[0].activities[0].name).toBe(selected.name);
    const saved = stored.days[0].activities[0].alternatives![0];
    expect(saved).toMatchObject({
      name: "Saved Google place",
      address: "",
      location: null,
      hours: null,
      openingHours: null,
      cost: null,
      costRange: null,
      priceLevel: null,
      priceEstimate: ai,
    });
    expect(saved.sources[0].url).toBeNull();
    expect(needsPlaceRefresh(stored)).toBe(true);
    expect(JSON.stringify(stored)).not.toContain("Live alternative");
    expect(selected.alternatives[0].name).toBe("Live alternative name");
    const directory = await mkdtemp(join(tmpdir(), "voyager-alternative-prices-"));
    directories.push(directory);
    const repository = new FileRepository(directory);
    await repository.transaction(async (transaction) => transaction.set("plans", trip.id, trip));
    const roundTrip = await repository.get<typeof trip>("plans", trip.id);
    expect(roundTrip).toEqual(stored);
    expect(roundTrip!.days[0].activities[0].alternatives![0].priceEstimate).toEqual(ai);
  });

  it("refreshes unique main and alternative IDs once and preserves AI fallback and user price", async () => {
    const trip = fixture();
    const selected = trip.days[0].activities[0];
    Object.assign(selected, {
      name: "Live primary name",
      googlePlaceId: "primary-google",
      sources: [googleSource],
      cost: null,
      costStatus: "unknown",
      priceEstimate: ai,
    });
    selected.alternatives = [
      alternative(selected, "primary-google"),
      { ...alternative(selected), cost: 4500, costBasis: "group", costStatus: "user" },
    ];
    vi.mocked(googlePlace).mockImplementation(async (id) => livePlace(id));
    const refreshed = await refreshGooglePlaces(googleReferences(trip));
    expect(googlePlace).toHaveBeenCalledTimes(2);
    const main = refreshed.days[0].activities[0];
    expect(main.name).toBe("Refreshed primary-google");
    expect(main.priceEstimate).toEqual(ai);
    expect(activityPriceSource(main)).toBe("ai");
    expect(main.alternatives![0].name).toBe("Refreshed primary-google");
    expect(main.alternatives![1]).toMatchObject({
      name: "Refreshed alternate-google",
      cost: 4500,
      costBasis: "group",
      costStatus: "user",
      priceEstimate: ai,
    });
    await refreshGooglePlaces(refreshed);
    expect(googlePlace).toHaveBeenCalledTimes(2);
  });

  it("overlays newly available source prices without deleting the independent fallback", async () => {
    const trip = fixture();
    const selected = trip.days[0].activities[0];
    selected.alternatives = [alternative(selected)];
    vi.mocked(googlePlace).mockResolvedValue(
      livePlace("alternate-google", { min: 900, max: 1800, currency: "USD" }),
    );
    const refreshed = await refreshGooglePlaces(googleReferences(trip));
    const place = refreshed.days[0].activities[0].alternatives![0];
    expect(activityPriceSource(place)).toBe("source");
    expect(place.priceEstimate).toEqual(ai);
    expect(activityCostRange(place, 2, "USD")).toEqual({ min: 1800, max: 3600, currency: "USD" });
  });

  it("keeps unavailable alternative references and AI price usable when refresh fails", async () => {
    const trip = fixture();
    const selected = trip.days[0].activities[0];
    selected.alternatives = [alternative(selected)];
    vi.mocked(googlePlace).mockRejectedValue(new Error("Temporary outage"));
    const stored = googleReferences(trip);
    const refreshed = await refreshGooglePlaces(stored);
    expect(refreshed.days).toEqual(stored.days);
    expect(activityPriceSource(refreshed.days[0].activities[0].alternatives![0])).toBe("ai");
    expect(refreshed.limitations.some((line) => line.includes("could not be refreshed"))).toBe(
      true,
    );
  });
});
