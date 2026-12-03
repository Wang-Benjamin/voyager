import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultTripInput, makeDemoTrip, demoCandidates } from "@/lib/domain/demo";
import { checkAppointments, mergeProposal } from "@/lib/domain/itinerary";
import * as google from "@/lib/server/google";
import * as places from "@/lib/server/places";
import { reviseTrip } from "@/lib/server/planner";
import { refinementContext } from "@/lib/domain/schema";
import { undoRevision } from "@/lib/domain/undo-revision";

vi.mock("@/lib/server/quotas", () => ({ consumeQuota: vi.fn(), consumePlanningQuota: vi.fn() }));

function fixture() {
  const trip = makeDemoTrip(defaultTripInput())!;
  trip.input.destination = "Chicago";
  trip.input.currency = "USD";
  const day = trip.days[0];
  day.activities = day.activities.map((a, i) => ({
    ...a,
    name: ["Gallery", "The Dearborn", "Park", "Museum"][i],
    startTime: ["09:00", "12:30", "15:00", "17:00"][i],
    category: i === 1 ? "food" : "sightseeing",
    duration: 45,
    description: "Private custom note " + i,
    location: { lat: 41.88, lng: -87.63 + [0.03, 0.01, 0.02, 0.04][i] },
  }));
  return trip;
}
const walking = "Less walking on Day 1, but keep lunch at The Dearborn at 12:30";
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
describe("review and apply scoped changes", () => {
  it("refines a Chicago replacement twice and reverses the complete applied round", async () => {
    const trip = fixture(),
      day = trip.days[0];
    const [gallery, lunch, park, museum] = day.activities;
    park.name = "Maggie Daley Park";
    park.category = "nature";
    lunch.keepPlaceAndTime = true;
    const original = structuredClone(trip);
    const place = {
      ...demoCandidates("Lisbon")!.candidates[0],
      id: "alternate-park",
      category: "nature" as const,
      name: "Alternative park",
    };
    vi.spyOn(places, "retrievePlaces").mockResolvedValue({
      candidates: [place],
      timezone: "America/Chicago",
      center: lunch.location!,
    });
    // Single swaps do not improve this fixture. Moving the last visit to the first movable slot does.
    vi.spyOn(google, "googleRoute").mockImplementation(async (stops) => {
      const replaced = !stops.some((a) => a.id === park.id);
      const rotated =
        stops[0].id === museum.id && stops[2].id === gallery.id && stops[3].id === park.id;
      return {
        status: "live",
        path: [],
        legs: stops.slice(1).map((s, i) => ({
          fromId: stops[i].id,
          toId: s.id,
          meters: replaced ? 700 : rotated ? 800 : 1000,
          minutes: 2,
        })),
      };
    });
    const history = ["Less walking on Day 1"];
    const first = await reviseTrip(trip, [day.id], history[0]);
    if (first.kind !== "proposal") throw Error(first.message);
    expect(first.proposal.days[0].activities.some((a) => a.id === park.id)).toBe(false);
    const keep = "Keep Maggie Daley Park";
    const second = await reviseTrip(trip, first.dayIds, keep, {
      refinement: refinementContext(first, history),
    });
    if (second.kind !== "proposal") throw Error(second.message);
    expect(second.review?.[day.id].keptPlaces).toContain(park.id);
    const third = await reviseTrip(trip, first.dayIds, "Delay the first stop by 5 minutes", {
      refinement: refinementContext(second, [...history, keep]),
    });
    if (third.kind !== "proposal") throw Error(third.message);
    expect(trip).toEqual(original);
    expect(third.review?.[day.id].walking).toMatchObject({ beforeMeters: 3000, afterMeters: 2400 });
    const finalDay = third.proposal.days[0];
    expect(finalDay.activities[0].startTime).toBe("09:05");
    expect(finalDay.activities.map((a) => a.id)).toEqual([
      museum.id,
      lunch.id,
      gallery.id,
      park.id,
    ]);
    expect(finalDay.activities[1]).toEqual(lunch);
    const applied = mergeProposal(trip, third.proposal, third.dayIds, third.baseRevision);
    expect(
      undoRevision(applied, {
        tripId: trip.id,
        days: [{ before: day, applied: finalDay, confirmed: finalDay }],
      }),
    ).toEqual({ trip: original, conflicts: [] });
  });
  it("protects a booked lunch by ID, explains conflicts, and schedules after unlocking", async () => {
    const trip = fixture(),
      [day] = trip.days,
      lunch = day.activities[1];
    lunch.keepPlaceAndTime = true;
    const ids = [day.id];
    const result = await reviseTrip(trip, ids, "Delay the first stop by 15 minutes");
    if (result.kind !== "proposal") throw Error(result.message);
    expect(result.proposal.days[0].activities.find((a) => a.id === lunch.id)).toEqual(lunch);
    expect(result.review?.[day.id].fixed).toContain(lunch.id);
    for (const feedback of ["Move all activities to after 2 PM", "把所有活动移到下午2点以后"]) {
      expect(await reviseTrip(trip, ids, feedback)).toMatchObject({
        kind: "clarification",
        message: expect.stringContaining("The Dearborn is locked at 12:30. Unlock"),
      });
    }
    for (const edit of ["delete", "replace", "move", "time", "place"]) {
      const next = structuredClone(trip),
        target = next.days[0].activities[1];
      if (edit === "delete") next.days[0].activities.splice(1, 1);
      if (edit === "replace") target.id = "same-name-different-id";
      if (edit === "move") next.days[1].activities.push(...next.days[0].activities.splice(1, 1));
      if (edit === "time") target.startTime = "14:01";
      if (edit === "place") target.placeId = "different-place";
      expect(checkAppointments(trip, next)).toContain("The Dearborn");
    }
    lunch.keepPlaceAndTime = false;
    const later = await reviseTrip(trip, ids, "Move all activities to after 2 PM");
    if (later.kind !== "proposal") throw Error(later.message);
    expect(later.proposal.days[0].activities.every((a) => a.startTime > "14:00")).toBe(true);
  });
  it.each([true, false])(
    "checks actual replacement prices when other stops have missing estimates (priced alternative %s)",
    async (priced) => {
      vi.stubEnv("APP_MODE", "connected");
      const trip = fixture(),
        day = trip.days[0],
        old = day.activities[0];
      for (const activity of day.activities) activity.cost = null;
      old.cost = 1200;
      const alternative = {
        ...demoCandidates("Lisbon")!.candidates[0],
        id: "alternative",
        name: "Community Gallery",
        category: old.category,
        priceLevel: priced ? ("PRICE_LEVEL_FREE" as const) : null,
      };
      vi.spyOn(places, "retrievePlaces").mockResolvedValue({
        candidates: [alternative],
        timezone: "UTC",
        center: { lat: 0, lng: 0 },
      });
      const result = await reviseTrip(trip, [day.id], "reduce cost");
      if (!priced) {
        expect(result).toMatchObject({
          kind: "clarification",
          message: expect.stringContaining("confirmed price"),
        });
        return;
      }
      if (result.kind !== "proposal") throw Error(result.message);
      expect(result.review?.[day.id].verifiedGoals).toContain(
        "Community Gallery has a lower estimated price than Gallery.",
      );
      expect(result.review?.[day.id].budget?.after.unknown).toBe(3);
      expect(result.proposal.days[0].activities[0]).toMatchObject({
        name: alternative.name,
        startTime: old.startTime,
        duration: old.duration,
        cost: 0,
      });
      expect(result.proposal.days[0].activities.slice(1)).toEqual(day.activities.slice(1));
      expect(result.proposal.days.slice(1)).toEqual(trip.days.slice(1));
    },
  );
  it("keeps an unpriced selected date intact when another day has a cheaper alternative", async () => {
    vi.stubEnv("APP_MODE", "demo");
    const trip = makeDemoTrip(defaultTripInput())!;
    const [day, unpriced] = trip.days;
    for (const activity of unpriced.activities) activity.cost = null;
    const result = await reviseTrip(trip, [day.id, unpriced.id], "Find cheaper options");
    if (result.kind !== "proposal") throw Error(result.message);
    expect(result.proposal.days[0]).not.toEqual(day);
    expect(result.proposal.days[1]).toEqual(unpriced);
    expect(result.summary).toContain(unpriced.date);
  });
  it("schedules a coffee break without moving existing stops or guessing a price", async () => {
    const trip = fixture(),
      day = trip.days[0];
    const result = await reviseTrip(trip, [day.id], "add a coffee break");
    if (result.kind !== "proposal") throw Error(result.message);
    expect(result.proposal.days[0].activities.filter((a) => a.name !== "Coffee break")).toEqual(
      day.activities,
    );
    expect(result.proposal.days[0].activities[1]).toMatchObject({
      name: "Coffee break",
      cost: null,
      startTime: "09:45",
    });
  });
  it("marks missing day prices in the budget preview", async () => {
    vi.stubEnv("APP_MODE", "demo");
    const trip = makeDemoTrip(defaultTripInput())!;
    const day = trip.days[0];
    day.activities[0].cost = null;
    const result = await reviseTrip(trip, [day.id], "cheap");
    if (result.kind !== "proposal") throw Error(result.message);
    expect(result.review?.[day.id].budget?.before.unknown).toBeGreaterThan(0);
  });
  it("verifies the same walking metric, tries reordering first and keeps lunch and other days intact", async () => {
    vi.stubEnv("APP_MODE", "connected");
    const trip = fixture(),
      before = structuredClone(trip);
    const lookup = vi.spyOn(places, "retrievePlaces");
    vi.stubEnv("GOOGLE_MAPS_SERVER_API_KEY", "mock-routes-key");
    const route = vi.fn(async (url: string, options: RequestInit) => {
      expect(url).toContain("directions/v2:computeRoutes");
      const payload = JSON.parse(String(options.body));
      expect(payload.travelMode).toBe("WALK");
      const stops = [payload.origin, ...payload.intermediates, payload.destination].map((stop) =>
        Number(stop.location.latLng.longitude),
      );
      return Response.json({
        routes: [
          {
            polyline: { encodedPolyline: "??" },
            legs: stops.slice(1).map((lng, i) => ({
              duration: "120s",
              distanceMeters: Math.round(Math.abs(lng - stops[i]) * 100000),
            })),
          },
        ],
      });
    });
    vi.stubGlobal("fetch", route);
    const result = await reviseTrip(
      trip,
      trip.days.map((d) => d.id),
      walking,
    );
    expect(trip).toEqual(before);
    if (result.kind !== "proposal") throw Error(result.message);
    expect(result.dayIds).toEqual([trip.days[0].id]);
    expect(result.review?.[trip.days[0].id]).toMatchObject({
      walking: { beforeMeters: 5000, afterMeters: 4000, beforeMinutes: 6, afterMinutes: 6 },
      fixed: [trip.days[0].activities[1].id],
    });
    expect(result.summary).toContain("5000 m → 4000 m");
    expect(route.mock.calls.length).toBeGreaterThan(1);
    expect(lookup).not.toHaveBeenCalled();
    const applied = mergeProposal(trip, result.proposal, result.dayIds, result.baseRevision);
    expect(applied.days.slice(1)).toEqual(before.days.slice(1));
    expect(applied.days[0].activities[1]).toEqual(before.days[0].activities[1]);
    for (const a of applied.days[0].activities)
      expect({ ...a, startTime: "" }).toEqual({
        ...before.days[0].activities.find((old) => old.id === a.id),
        startTime: "",
      });
  });
  it.each([
    ["Start after 11 AM", "11:01"],
    ["Delay the first stop by 30 minutes", "09:30"],
  ])(
    "checks actual first-stop time and preserves every other feasible field: %s",
    async (feedback, time) => {
      const trip = fixture(),
        before = structuredClone(trip);
      const result = await reviseTrip(trip, [trip.days[0].id], feedback);
      if (result.kind !== "proposal") throw Error(result.message);
      const expected = structuredClone(before);
      expected.days[0].activities[0].startTime = time;
      expect(mergeProposal(trip, result.proposal, result.dayIds, result.baseRevision)).toEqual(
        expected,
      );
      expect(trip).toEqual(before);
    },
  );
  it("applies separate time constraints to the corresponding selected days", async () => {
    const trip = fixture();
    const result = await reviseTrip(
      trip,
      trip.days.map((d) => d.id),
      "Day 1: start at 09:15; Day 2: delay the first stop by 5 minutes, but leave Day 3 unchanged",
    );
    if (result.kind !== "proposal") throw Error(result.message);
    expect(result.dayIds).toEqual(trip.days.slice(0, 2).map((d) => d.id));
    expect(result.proposal.days.map((d) => d.activities[0].startTime)).toEqual([
      "09:15",
      "09:05",
      "09:00",
    ]);
  });
  it("tries one same-category replacement after reorders fail the route check", async () => {
    const trip = fixture(),
      day = trip.days[0];
    const place = {
      ...demoCandidates("Lisbon")!.candidates[0],
      id: "nearby",
      category: "sightseeing" as const,
      location: { lat: 41.88, lng: -87.62 },
    };
    const lookup = vi
      .spyOn(places, "retrievePlaces")
      .mockResolvedValue({ candidates: [place], timezone: "UTC", center: place.location });
    const originalIds = new Set(day.activities.map((a) => a.id));
    let originalOrders = 0;
    vi.spyOn(google, "googleRoute").mockImplementation(async (stops) => {
      const replacement = stops.some((s) => !originalIds.has(s.id));
      if (!replacement) {
        originalOrders++;
        expect(lookup).not.toHaveBeenCalled();
      }
      return {
        status: "live",
        path: [],
        legs: stops.slice(1).map((s, i) => ({
          fromId: stops[i].id,
          toId: s.id,
          meters: replacement ? 50 : 100,
          minutes: 1,
        })),
      };
    });
    const result = await reviseTrip(trip, [day.id], walking);
    if (result.kind !== "proposal") throw Error(result.message);
    expect(originalOrders).toBeGreaterThan(1);
    expect(result.proposal.days[0].activities.filter((a) => !originalIds.has(a.id))).toHaveLength(
      1,
    );
    expect(result.proposal.days[0].activities[1]).toEqual(day.activities[1]);
  });
  it("treats a Google route with a missing leg distance as unverifiable", async () => {
    vi.stubEnv("APP_MODE", "connected");
    vi.stubEnv("GOOGLE_MAPS_SERVER_API_KEY", "mock-routes-key");
    const trip = fixture();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          routes: [
            {
              polyline: { encodedPolyline: "??" },
              legs: [
                { duration: "60s", distanceMeters: 100 },
                { duration: "60s" },
                { duration: "60s", distanceMeters: 200 },
              ],
            },
          ],
        }),
      ),
    );
    expect(await reviseTrip(trip, [trip.days[0].id], walking)).toMatchObject({
      kind: "clarification",
      message: expect.stringContaining("could not be verified"),
    });
  });
  it("explains conflicting times and mismatched scope", async () => {
    const trip = fixture(),
      ids = [trip.days[0].id];
    for (const [feedback, reason] of [
      ["Start after 12 PM, but keep lunch at The Dearborn at 12:30", "fixed time"],
      ["Start after 11 AM on Day 2", "outside"],
      ["Keep lunch at The Dearborn at 13:00", "matching"],
    ]) {
      expect(await reviseTrip(trip, ids, feedback)).toMatchObject({
        kind: "clarification",
        message: expect.stringContaining(reason),
      });
    }
  });
  it("never claims a reduction for an illustrative, missing or equal route", async () => {
    const trip = fixture(),
      ids = [trip.days[0].id];
    vi.spyOn(places, "retrievePlaces").mockResolvedValue({
      candidates: [],
      timezone: "UTC",
      center: { lat: 0, lng: 0 },
    });
    const route = vi.spyOn(google, "googleRoute");
    for (const status of ["unavailable", "illustrative", "live"] as const) {
      route.mockImplementation(async (stops) => ({
        status,
        path: [],
        legs: stops
          .slice(1)
          .map((s, i) => ({ fromId: stops[i].id, toId: s.id, meters: 100, minutes: 1 })),
      }));
      expect(await reviseTrip(trip, ids, walking)).toMatchObject({
        kind: "clarification",
        message: expect.stringContaining(
          status === "live" ? "No feasible shorter" : "could not be verified",
        ),
      });
    }
  });
});
