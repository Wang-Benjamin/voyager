import { describe, expect, it } from "vitest";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import {
  dateSchema,
  initial,
  itinerarySchema,
  tripInputSchema,
  tripDates,
} from "@/lib/domain/schema";
import {
  totals,
  warnings,
  mergeProposal,
  parseWeeklyHours,
  toItinerary,
} from "@/lib/domain/itinerary";
import { decodePolyline } from "@/lib/server/google";

describe("trip inputs", () => {
  it("rejects impossible calendar dates and reversed or excessive ranges", () => {
    expect(dateSchema.safeParse("2027-02-30").success).toBe(false);
    expect(
      tripInputSchema.safeParse({ ...defaultTripInput(), endDate: "2027-06-11" }).success,
    ).toBe(false);
    expect(
      tripInputSchema.safeParse({ ...defaultTripInput(), endDate: "2027-07-14" }).success,
    ).toBe(false);
    expect(tripDates("2028-02-28", "2028-03-01")).toEqual([
      "2028-02-28",
      "2028-02-29",
      "2028-03-01",
    ]);
  });
  it("requires the documented fields and rejects extra input", () => {
    expect(tripInputSchema.safeParse({ ...defaultTripInput(), travelers: 0 }).success).toBe(false);
    expect(tripInputSchema.safeParse({ ...defaultTripInput(), budget: Number.NaN }).success).toBe(
      false,
    );
    expect(tripInputSchema.safeParse({ ...defaultTripInput(), ownerId: "attacker" }).success).toBe(
      false,
    );
  });
  it("uses the uppercase first character for account avatars", () => {
    expect(initial("benjamin")).toBe("B");
    expect(initial(" alice ")).toBe("A");
    expect(initial("")).toBe("?");
  });
});
describe("costs and schedules", () => {
  it("normalizes group and per-person amounts once, using currency minor units", () => {
    const trip = makeDemoTrip(defaultTripInput())!;
    expect(totals(trip).total).toBe(24000);
    expect(totals(trip).budget).toBe(45000);
    trip.input.budgetBasis = "person";
    expect(totals(trip).budget).toBe(90000);
    trip.days[0].activities[0].costBasis = "group";
    expect(totals(trip).total).toBe(23200);
    const japanese = makeDemoTrip({
      ...defaultTripInput(),
      destination: "Tokyo, Japan",
      currency: "JPY",
    })!;
    expect(japanese.days[0].activities[1].cost).toBe(1200);
  });
  it("keeps unknown costs distinct from known zeroes and flags incomplete totals", () => {
    const trip = makeDemoTrip(defaultTripInput())!;
    trip.days[0].activities[0].cost = null;
    expect(totals(trip).unknown).toBe(1);
    expect(warnings(trip).some((item) => item.code === "unknown-cost")).toBe(true);
    trip.input.budget = 1;
    expect(warnings(trip).some((item) => item.code === "budget")).toBe(true);
  });
  it("checks overlaps, travel gaps, and available opening intervals", () => {
    const trip = makeDemoTrip(defaultTripInput())!;
    const [first, second] = trip.days[0].activities;
    second.startTime = "09:10";
    first.hours = [{ weekday: 6, opens: "12:00", closes: "18:00" }];
    expect(warnings(trip).map((item) => item.code)).toEqual(
      expect.arrayContaining(["overlap", "closed"]),
    );
    second.startTime = "09:50";
    expect(
      warnings(trip, [{ fromId: first.id, toId: second.id, minutes: 30, meters: 2000 }]).some(
        (item) => item.code === "travel",
      ),
    ).toBe(true);
  });
  it("does not misinterpret complex or overnight opening hours", () => {
    expect(parseWeeklyHours("Mo-Fr 09:00-17:00")).toHaveLength(5);
    expect(parseWeeklyHours("24/7")).toHaveLength(7);
    expect(parseWeeklyHours("Mo-Fr 22:00-03:00")).toBeNull();
    expect(parseWeeklyHours("PH off; sunrise-sunset")).toBeNull();
  });
});
describe("revision integrity", () => {
  it("cannot alter days outside the selected scope", () => {
    const trip = makeDemoTrip(defaultTripInput())!;
    const proposal = structuredClone(trip);
    proposal.days.forEach((day) => {
      day.title = "Changed";
    });
    const merged = mergeProposal(trip, proposal, [trip.days[0].id], 0);
    expect(merged.days[0].title).toBe("Changed");
    expect(merged.days.slice(1)).toEqual(trip.days.slice(1));
    expect(merged.input).toEqual(trip.input);
    expect(() => mergeProposal({ ...trip, revision: 2 }, proposal, [trip.days[0].id], 0)).toThrow(
      /changed/,
    );
  });
  it("rejects duplicate activity IDs, missing days, and malformed responses", () => {
    const trip = makeDemoTrip(defaultTripInput())!;
    trip.days[0].activities[1].id = trip.days[0].activities[0].id;
    expect(itinerarySchema.safeParse(trip).success).toBe(false);
    expect(itinerarySchema.safeParse({ ...trip, days: [] }).success).toBe(false);
  });
  it("extracts an itinerary without carrying security metadata into mutation input", () => {
    const trip = makeDemoTrip(defaultTripInput())!;
    const result = toItinerary({ ...trip, ownerId: "private", members: {} } as typeof trip);
    expect(result).not.toHaveProperty("ownerId");
  });
});
describe("route decoding", () => {
  it("decodes canonical Google polylines and rejects truncated paths", () => {
    expect(decodePolyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@")).toEqual([
      { lat: 38.5, lng: -120.2 },
      { lat: 40.7, lng: -120.95 },
      { lat: 43.252, lng: -126.453 },
    ]);
    expect(() => decodePolyline("_")).toThrow();
  });
});
