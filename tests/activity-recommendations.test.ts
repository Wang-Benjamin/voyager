import { describe, expect, it } from "vitest";
import {
  activityRecommendations,
  generatedPriceEstimate,
} from "@/lib/server/activity-recommendations";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import type { PlaceCandidate } from "@/lib/domain/schema";

const input = { ...defaultTripInput(), endDate: defaultTripInput().startDate };
const activity = {
  ...makeDemoTrip(input)!.days[0].activities[0],
  category: "culture" as const,
  hours: null,
};
const at = "2026-12-07T12:00:00.000Z";
function candidate(id: string, overrides: Partial<PlaceCandidate> = {}): PlaceCandidate {
  return {
    id,
    googlePlaceId: id,
    name: `Place ${id}`,
    category: activity.category,
    address: "Address",
    location: activity.location,
    hours: null,
    openingHours: null,
    source: { provider: "google", id, url: null, retrievedAt: at },
    ...overrides,
  };
}

describe("generated alternatives and fallback prices", () => {
  it("keeps AI allowances independent and never substitutes them for a known source price", () => {
    const guess = { min: 1200, max: 2400, basis: "person" as const };
    expect(generatedPriceEstimate(candidate("a"), guess, input, at)).toEqual({
      ...guess,
      currency: input.currency,
      estimatedAt: at,
      method: "ai",
      scope: "city-category",
    });
    for (const known of [
      { priceLevel: "PRICE_LEVEL_FREE" as const },
      { costRange: { min: 2000, max: 3000, currency: "JPY" } },
    ])
      expect(generatedPriceEstimate(candidate("a", known), guess, input, at)).toBeUndefined();
    expect(generatedPriceEstimate(candidate("a"), null, input, at)).toBeUndefined();
    expect(
      generatedPriceEstimate(candidate("a"), { ...guess, min: 5000 }, input, at),
    ).toBeUndefined();
  });

  it("retains model-ranked options with their own prices and fills only from genuine eligible candidates", () => {
    const main = { ...activity, placeId: "main", googlePlaceId: "main" };
    const candidates = [
      candidate("main"),
      candidate("scheduled"),
      candidate("closed", { hours: [] }),
      candidate("meal", { category: "food" }),
      candidate("a"),
      candidate("b"),
      candidate("b-alias", { googlePlaceId: "b" }),
      candidate("c"),
    ];
    const before = structuredClone(candidates);
    const result = activityRecommendations(
      main,
      [
        { candidateId: "scheduled", reason: "Already planned" },
        { candidateId: "missing", reason: "Unverified place" },
        {
          candidateId: "b",
          reason: "A quieter option",
          estimate: { min: 500, max: 900, basis: "group" },
        },
        { candidateId: "b-alias", reason: "Duplicate place" },
      ],
      candidates,
      new Set(["main", "scheduled"]),
      input.startDate,
      input,
      at,
    );
    expect(result.map((place) => place.placeId)).toEqual(["b", "a", "c"]);
    expect(result[0]).toMatchObject({
      recommendationReason: "A quieter option",
      priceEstimate: { min: 500, max: 900, basis: "group", currency: input.currency },
    });
    expect(result[1].priceEstimate).toBeUndefined();
    expect(candidates).toEqual(before);
  });

  it("returns fewer options when enough independent compatible places do not exist", () => {
    const main = { ...activity, placeId: "only", googlePlaceId: "only" };
    expect(
      activityRecommendations(
        main,
        [],
        [candidate("only")],
        new Set(["only"]),
        input.startDate,
        input,
        at,
      ),
    ).toEqual([]);
  });
});
