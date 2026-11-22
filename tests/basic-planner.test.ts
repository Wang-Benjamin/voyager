import { describe, expect, it } from "vitest";
import { basicPlan } from "@/lib/server/basic-planner";
import { defaultTripInput, demoCandidates, makeDemoTrip } from "@/lib/domain/demo";
import { dateAfter } from "@/lib/domain/planning";
import { publicItinerary, toItinerary } from "@/lib/domain/itinerary";
import type { Plan } from "@/lib/domain/schema";

describe("source-based basic itineraries", () => {
  it.each(["relaxed", "moderate", "intensive"] as const)(
    "fills all fourteen %s days without fabricated costs or places",
    (pace) => {
      const input = {
        ...defaultTripInput(),
        pace,
        endDate: dateAfter(defaultTripInput().startDate, 13),
        dietary: "Vegetarian",
        accessibility: "Avoid stairs",
      };
      const places = demoCandidates("Lisbon")!.candidates;
      const before = structuredClone(places);
      const output = basicPlan(input, places);
      expect(output.days).toHaveLength(14);
      for (const day of output.days) {
        expect(day.activities.length).toBeGreaterThan(0);
        expect(day.activities.length).toBeLessThanOrEqual(
          { relaxed: 4, moderate: 6, intensive: 8 }[pace],
        );
        expect(new Set(day.activities.map((activity) => activity.candidateId)).size).toBe(
          day.activities.length,
        );
        expect(
          day.activities.every(
            (activity) =>
              places.some((place) => place.id === activity.candidateId) &&
              activity.cost === null &&
              activity.description === "",
          ),
        ).toBe(true);
      }
      expect(output.limitations.join(" ")).toMatch(/dietary, accessibility/);
      expect(output.limitations.join(" ")).toMatch(/budget has not been verified/);
      expect(places).toEqual(before);
    },
  );
  it("never fills empty or fully closed days with invented places", () => {
    const input = { ...defaultTripInput(), endDate: defaultTripInput().startDate };
    expect(() => basicPlan(input, [])).toThrow();
    const places = demoCandidates("Lisbon")!.candidates.map((place) => ({ ...place, hours: [] }));
    expect(() => basicPlan(input, places)).toThrow();
  });
  it("preserves the basic-plan label through saved and public itinerary projections", () => {
    const trip = { ...makeDemoTrip(defaultTripInput())!, generationMethod: "basic" as const };
    expect(toItinerary(trip).generationMethod).toBe("basic");
    expect(publicItinerary(trip as Plan).generationMethod).toBe("basic");
    expect(publicItinerary(trip as Plan).input.notes).toBe("");
  });
});
