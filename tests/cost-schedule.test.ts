import { describe, expect, it } from "vitest";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import { activitySchema } from "@/lib/domain/schema";
import {
  activityCostLabel,
  moneyRange,
  reflowDay,
  reorderWarnings,
  totals,
  warnings,
} from "@/lib/domain/itinerary";
import { googlePricing, placePricing } from "@/lib/server/place-pricing";

function fixture() {
  const trip = makeDemoTrip(defaultTripInput())!;
  trip.input.currency = "USD";
  trip.input.travelers = 2;
  trip.days[0].date = "2026-11-23";
  trip.days = [trip.days[0]];
  trip.days[0].activities = trip.days[0].activities.slice(0, 2).map((activity) => ({
    ...activity,
    cost: null,
    costStatus: "unknown",
    hours: null,
  }));
  return trip;
}
describe("reported place prices", () => {
  it("uses the reported money currency and minor units, including fractional units and JPY", () => {
    expect(
      googlePricing({
        priceRange: {
          startPrice: { currencyCode: "USD", units: "20", nanos: 500000000 },
          endPrice: { currencyCode: "USD", units: "30" },
        },
      }).costRange,
    ).toEqual({ min: 2050, max: 3000, currency: "USD" });
    expect(
      googlePricing({ priceRange: { startPrice: { currencyCode: "JPY", units: "1200" } } })
        .costRange,
    ).toEqual({ min: 1200, max: null, currency: "JPY" });
  });
  it("keeps absent, inconsistent and qualitative prices out of numeric estimates", () => {
    expect(googlePricing({}).costRange).toBeNull();
    for (const endPrice of [
      { currencyCode: "EUR", units: "30" },
      { currencyCode: "USD", units: "10" },
    ])
      expect(
        googlePricing({
          priceRange: { startPrice: { currencyCode: "USD", units: "20" }, endPrice },
        }).costRange,
      ).toBeNull();
    expect(
      googlePricing({
        priceRange: { startPrice: { currencyCode: "USD", units: "-1" } },
        priceLevel: "PRICE_LEVEL_MODERATE",
      }),
    ).toEqual({ costRange: null, priceLevel: "PRICE_LEVEL_MODERATE" });
    expect(placePricing({ priceLevel: "PRICE_LEVEL_MODERATE" })).toMatchObject({
      cost: null,
      costStatus: "unknown",
    });
    expect(placePricing({ priceLevel: "PRICE_LEVEL_FREE" })).toMatchObject({
      cost: 0,
      costStatus: "source",
    });
  });
  it("multiplies both ends once, adds fixed fees, and keeps unknown totals incomplete", () => {
    const trip = fixture();
    const [meal, museum] = trip.days[0].activities;
    Object.assign(meal, placePricing({ costRange: { min: 2000, max: 3000, currency: "USD" } }));
    Object.assign(museum, { cost: 2500, costBasis: "person", costStatus: "user" });
    expect(activityCostLabel(meal, 2, "USD")).toBe("$40.00–$60.00 est. · group of 2");
    expect(activityCostLabel(museum, 2, "USD")).toBe("$50.00 · group of 2");
    expect(totals(trip)).toMatchObject({ total: 9000, totalMax: 11000, unknown: 0 });
    museum.costBasis = "group";
    expect(totals(trip)).toMatchObject({ total: 6500, totalMax: 8500 });
    museum.cost = null;
    expect(totals(trip)).toMatchObject({ total: 4000, totalMax: 6000, unknown: 1 });
    expect(warnings(trip).some((issue) => issue.code === "unknown-cost")).toBe(true);
  });
  it("displays native currencies without adding them to a different budget currency", () => {
    const trip = fixture();
    Object.assign(
      trip.days[0].activities[0],
      placePricing({ costRange: { min: 2000, max: 3000, currency: "EUR" } }),
    );
    expect(activityCostLabel(trip.days[0].activities[0], 2, "USD")).toContain("€40.00–€60.00 EUR");
    expect(totals(trip)).toMatchObject({ total: 0, totalMax: 0, unknown: 2, known: 0 });
  });
  it("preserves open-ended ranges, known free amounts and rejects inverted stored ranges", () => {
    const trip = fixture();
    const activity = trip.days[0].activities[0];
    Object.assign(
      activity,
      placePricing({ costRange: { min: 10000, max: null, currency: "USD" } }),
    );
    expect(totals(trip).totalMax).toBeNull();
    expect(activityCostLabel(activity, 2, "USD")).toContain("$200.00+");
    expect(moneyRange(2500, 2500, "USD")).toBe("$25.00");
    expect(
      activitySchema.safeParse({
        ...activity,
        costRange: { min: 3000, max: 2000, currency: "USD" },
      }).success,
    ).toBe(false);
    Object.assign(activity, placePricing({ priceLevel: "PRICE_LEVEL_FREE" }));
    expect(activityCostLabel(activity, 2, "USD")).toBe("Free");
    expect(totals(trip).known).toBe(1);
  });
});
describe("local reorder checks", () => {
  it("does not interrupt a valid reorder for unknown prices, missing hours or locations", () => {
    const current = fixture();
    current.days[0].activities.forEach((activity) => (activity.location = null));
    const proposed = structuredClone(current);
    proposed.days[0].activities = reflowDay([...current.days[0].activities].reverse(), "09:00");
    expect(reorderWarnings(current, proposed, current.days[0].id)).toEqual([]);
  });
  it("warns when the moved stop is closed, and explains insufficient visit time before closing", () => {
    const current = fixture();
    const [first, second] = current.days[0].activities;
    first.startTime = "09:00";
    first.duration = 60;
    second.startTime = "10:20";
    second.duration = 60;
    second.hours = [{ weekday: 1, opens: "10:00", closes: "11:00" }];
    const proposed = structuredClone(current);
    proposed.days[0].activities = reflowDay([second, first], "09:00");
    expect(reorderWarnings(current, proposed, current.days[0].id)).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "closed", activityId: second.id })]),
    );
    proposed.days[0].activities[0].startTime = "10:40";
    expect(reorderWarnings(current, proposed, current.days[0].id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "hours",
          message: expect.stringContaining("leaving 20 min for your 1h visit"),
        }),
      ]),
    );
    proposed.days[0].activities[0].startTime = "10:00";
    expect(
      reorderWarnings(current, proposed, current.days[0].id).some((issue) =>
        ["hours", "closed"].includes(issue.code),
      ),
    ).toBe(false);
  });
  it("checks split opening intervals and full closed days without interpreting missing hours as closed", () => {
    const trip = fixture();
    const activity = trip.days[0].activities[0];
    activity.hours = [
      { weekday: 1, opens: "09:00", closes: "12:00" },
      { weekday: 1, opens: "14:00", closes: "18:00" },
    ];
    activity.startTime = "13:00";
    expect(warnings(trip).some((issue) => issue.code === "closed")).toBe(true);
    activity.hours = [];
    expect(warnings(trip).some((issue) => issue.code === "closed")).toBe(true);
    activity.hours = null;
    expect(warnings(trip).some((issue) => issue.code === "closed")).toBe(false);
  });
  it("reuses a known travel leg and detects overflow past midnight", () => {
    const current = fixture();
    const [first, second] = current.days[0].activities;
    const routes = [{ fromId: second.id, toId: first.id, minutes: 45, meters: 3000 }];
    const moved = reflowDay([{ ...second, duration: 60 }, first], "09:00", routes);
    expect(moved[1].startTime).toBe("10:45");
    const proposed = structuredClone(current);
    proposed.days[0].activities = reflowDay([second, first], "23:00");
    expect(
      reorderWarnings(current, proposed, current.days[0].id).some(
        (issue) => issue.code === "overlap",
      ),
    ).toBe(true);
  });
});
