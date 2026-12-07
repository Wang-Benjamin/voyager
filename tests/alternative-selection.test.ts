import { afterEach, describe, expect, it, vi } from "vitest";
import { alternativeKey, previewAlternative } from "@/lib/domain/alternative-selection";
import { defaultTripInput } from "@/lib/domain/demo";
import { activityCostLabel, checkAppointments, totals } from "@/lib/domain/itinerary";
import * as commute from "@/lib/domain/commute";
import {
  itinerarySchema,
  type Activity,
  type ActivityAlternative,
  type Itinerary,
} from "@/lib/domain/schema";

const at = "2026-12-07T12:00:00.000Z";

function stop(id: string, name: string, startTime: string, longitude: number): Activity {
  return {
    id,
    name,
    startTime,
    duration: 30,
    description: `Description of ${name}`,
    category: "nature",
    cost: 2500,
    costBasis: "group",
    costStatus: "user",
    address: `Address of ${name}`,
    location: { lat: 0, lng: longitude },
    placeId: `place-${id}`,
    googlePlaceId: null,
    openingHours: null,
    hours: null,
    sources: [{ provider: "demo", id: `source-${id}`, url: null, retrievedAt: at }],
  };
}

function option(id = "replacement", longitude = 0.03): ActivityAlternative {
  return {
    placeId: id,
    googlePlaceId: `google-${id}`,
    name: "New park",
    description: "A different outdoor visit.",
    category: "nature",
    cost: null,
    costBasis: "group",
    costStatus: "unknown",
    priceEstimate: {
      min: 1000,
      max: 1500,
      currency: "USD",
      basis: "person",
      estimatedAt: at,
      method: "ai",
      scope: "city-category",
    },
    address: "New address",
    location: { lat: 0, lng: longitude },
    openingHours: "New opening hours",
    hours: null,
    sources: [{ provider: "google", id, url: null, retrievedAt: at }],
    recommendationReason: "Another outdoor option.",
  };
}

function fixture(): Itinerary {
  const activities = [
    stop("first", "Park", "09:00", 0),
    stop("target", "Park", "10:00", 0.01),
    stop("third", "Later visit", "10:45", 0.02),
    stop("fourth", "Dinner", "14:00", 0.03),
  ];
  activities[1].alternatives = [option(), option("second-option", 0.02)];
  return itinerarySchema.parse({
    id: "trip",
    title: "An alternatives test",
    input: {
      ...defaultTripInput(),
      startDate: "2026-12-12",
      endDate: "2026-12-13",
      currency: "USD",
      travelers: 2,
      transport: "walk",
    },
    timezone: "UTC",
    days: [
      { id: "day", date: "2026-12-12", title: "First day", activities },
      {
        id: "other-day",
        date: "2026-12-13",
        title: "Other day",
        activities: [stop("other", "Other day visit", "11:00", 0)],
      },
    ],
    limitations: [],
    schemaVersion: 1,
    revision: 2,
    createdAt: at,
    updatedAt: at,
  });
}

function preview(
  trip: Itinerary,
  key = alternativeKey(
    trip.days[0].activities.find((activity) => activity.id === "target")!.alternatives![0],
  ),
) {
  return previewAlternative(trip, "day", "target", key);
}

afterEach(() => vi.restoreAllMocks());

describe("previewing a retrieved alternative", () => {
  it("keys canonical Google places independently of their aliases and names", () => {
    expect(alternativeKey(option())).toBe(alternativeKey({ ...option(), placeId: "alias" }));
    expect(alternativeKey({ placeId: "replacement", googlePlaceId: null })).toBe(
      "place:replacement",
    );
    expect(alternativeKey(option())).not.toBe(
      alternativeKey({ placeId: "replacement", googlePlaceId: null }),
    );
  });

  it("replaces just the targeted ID when two stops have the same name and preserves every activity ID", () => {
    const trip = fixture();
    const snapshot = structuredClone(trip);
    const result = preview(trip);
    const before = trip.days[0].activities;
    const after = result.days[0].activities;
    expect(after.map((activity) => activity.name)).toEqual([
      "Park",
      "New park",
      "Later visit",
      "Dinner",
    ]);
    expect(result.days.flatMap((day) => day.activities.map((activity) => activity.id))).toEqual(
      trip.days.flatMap((day) => day.activities.map((activity) => activity.id)),
    );
    expect(after[0]).toBe(before[0]);
    expect(after[3]).toBe(before[3]);
    expect(result.days[1]).toBe(trip.days[1]);
    expect(result.input).toBe(trip.input);
    expect(after[1]).toMatchObject({ id: "target", duration: 30, startTime: "10:33" });
    expect(after[1]).not.toHaveProperty("recommendationReason");
    expect(itinerarySchema.safeParse(result).success).toBe(true);
    expect(trip).toEqual(snapshot);
  });

  it("copies only the selected place's facts and prices rather than retaining the old venue or user cost", () => {
    const trip = fixture();
    Object.assign(trip.days[0].activities[1], {
      costRange: { min: 9000, max: 10000, currency: "USD" },
      priceLevel: "PRICE_LEVEL_EXPENSIVE",
    });
    const chosen = trip.days[0].activities[1].alternatives![0];
    const result = preview(trip);
    const activity = result.days[0].activities[1];
    expect(activity).toMatchObject({
      name: chosen.name,
      description: chosen.description,
      address: chosen.address,
      location: chosen.location,
      sources: chosen.sources,
      cost: null,
      costBasis: "group",
      costStatus: "unknown",
      priceEstimate: chosen.priceEstimate,
    });
    expect(activity.costRange).toBeUndefined();
    expect(activity.priceLevel).toBeUndefined();
    expect(activityCostLabel(activity, 2, "USD")).toBe("$20.00–$30.00 AI estimate · group of 2");
    expect(totals(result).total).toBe(2500 * 4 + 2000);
    expect(totals(result).totalMax).toBe(2500 * 4 + 3000);
  });

  it("delays inbound and downstream visits using new local distances without bringing existing gaps forward", () => {
    const result = preview(fixture());
    expect(result.days[0].activities.map((activity) => activity.startTime)).toEqual([
      "09:00",
      "10:33",
      "11:28",
      "14:00",
    ]);
  });

  it("uses and preserves each adjacent transport preference and the day's default mode", () => {
    const trip = fixture();
    trip.days[0].transport = "bicycle";
    trip.days[0].transferModes = [
      { fromId: "first", toId: "target", mode: "walk" },
      { fromId: "target", toId: "third", mode: "drive" },
    ];
    const result = preview(trip);
    expect(result.days[0].transport).toBe("bicycle");
    expect(result.days[0].transferModes).toBe(trip.days[0].transferModes);
    expect(result.days[0].activities.map((activity) => activity.startTime)).toEqual([
      "09:00",
      "10:33",
      "11:20",
      "14:00",
    ]);
    expect(
      commute.dayCommutes(result.days[0], result.input.transport).map((leg) => leg.mode),
    ).toEqual(["walk", "drive", "bicycle"]);
  });

  it("waits for the earliest full opening window and propagates that delay", () => {
    const trip = fixture();
    trip.days[0].activities[1].alternatives![0].hours = [
      { weekday: 6, opens: "10:00", closes: "10:40" },
      { weekday: 6, opens: "11:00", closes: "13:00" },
    ];
    const result = preview(trip);
    expect(result.days[0].activities.map((activity) => activity.startTime)).toEqual([
      "09:00",
      "11:00",
      "11:55",
      "14:00",
    ]);
  });

  it("checks a replacement in the first position against its own opening windows", () => {
    const trip = fixture();
    trip.days[0].activities[0].alternatives = [option("first-replacement", 0)];
    trip.days[0].activities[0].alternatives[0].hours = [
      { weekday: 6, opens: "10:00", closes: "12:00" },
    ];
    const result = previewAlternative(
      trip,
      "day",
      "first",
      alternativeKey(option("first-replacement", 0)),
    );
    expect(result.days[0].activities[0].startTime).toBe("10:00");
    trip.days[0].activities[0].alternatives[0].hours = [];
    expect(() =>
      previewAlternative(trip, "day", "first", alternativeKey(option("first-replacement", 0))),
    ).toThrow(/No opening window can fit New park/);
  });

  it("keeps a reachable downstream appointment fixed and resumes scheduling from its fixed end", () => {
    const trip = fixture();
    trip.days[0].activities[2].keepPlaceAndTime = true;
    trip.days[0].activities[2].startTime = "12:00";
    const result = preview(trip);
    expect(result.days[0].activities[2]).toBe(trip.days[0].activities[2]);
    expect(checkAppointments(trip, result)).toBeUndefined();
  });

  it("retains the previous venue as a nonrecursive alternative and supports changing back", () => {
    const trip = fixture();
    const old = trip.days[0].activities[1];
    const first = preview(trip);
    const alternatives = first.days[0].activities[1].alternatives!;
    expect(alternatives).toHaveLength(2);
    const previous = alternatives.find((place) => place.placeId === old.placeId)!;
    expect(previous.recommendationReason).toBe("Previously selected for this stop.");
    for (const key of ["id", "duration", "startTime", "keepPlaceAndTime", "alternatives"])
      expect(previous).not.toHaveProperty(key);
    const restored = preview(first, alternativeKey(previous));
    expect(restored.days[0].activities[1]).toMatchObject({
      placeId: old.placeId,
      name: old.name,
      description: old.description,
      cost: old.cost,
      costStatus: old.costStatus,
    });
    expect(restored.days[0].activities[1].startTime).toBe("10:33");
    expect(
      restored.days[0].activities[1].alternatives?.some((place) => place.placeId === "replacement"),
    ).toBe(true);
    expect(restored.days[0].activities).toHaveLength(trip.days[0].activities.length);
    expect(trip.days[0].activities[1]).toBe(old);
  });

  it("keeps at most three distinct alternatives and removes the new primary", () => {
    const trip = fixture();
    trip.days[0].activities[1].alternatives!.push(option("third-option"));
    const result = preview(trip).days[0].activities[1];
    expect(result.alternatives?.map((place) => place.placeId)).toEqual([
      "second-option",
      "third-option",
      "place-target",
    ]);
    expect(new Set(result.alternatives!.map(alternativeKey)).size).toBe(3);
    expect(result.alternatives!.some((place) => place.googlePlaceId === result.googlePlaceId)).toBe(
      false,
    );
  });
});

describe("rejecting unavailable or conflicting replacements atomically", () => {
  it.each([
    ["missing-day", "target", /no longer in the selected day/],
    ["day", "missing-target", /no longer in the selected day/],
  ])("rejects stale target references %s/%s", (dayId, activityId, message) => {
    expect(() =>
      previewAlternative(
        fixture(),
        dayId as string,
        activityId as string,
        alternativeKey(option()),
      ),
    ).toThrow(message as RegExp);
  });

  it("rejects arbitrary candidate IDs that are not alternatives on this target", () => {
    const trip = fixture();
    expect(() => preview(trip, "google:invented")).toThrow(/alternative is no longer available/);
    expect(() =>
      preview(trip, alternativeKey({ placeId: "replacement", googlePlaceId: null })),
    ).toThrow(/alternative is no longer available/);
  });

  it("rejects the original venue and canonical duplicates scheduled on any other day", () => {
    const trip = fixture();
    const chosen = trip.days[0].activities[1].alternatives![0];
    trip.days[1].activities[0].googlePlaceId = chosen.googlePlaceId;
    expect(() => preview(trip)).toThrow(/already scheduled elsewhere/);
    trip.days[1].activities[0].googlePlaceId = null;
    chosen.placeId = trip.days[0].activities[1].placeId!;
    expect(() => preview(trip)).toThrow(/already selected for this stop/);
  });

  it("refuses to replace a locked target", () => {
    const trip = fixture();
    trip.days[0].activities[1].keepPlaceAndTime = true;
    expect(() => preview(trip)).toThrow(/Park is locked at 10:00.*Unlock it/);
  });

  it("reports an unreachable locked downstream visit without changing any original data", () => {
    const trip = fixture();
    trip.days[0].activities[2].keepPlaceAndTime = true;
    const snapshot = structuredClone(trip);
    expect(() => preview(trip)).toThrow(/Later visit is locked at 10:45.*cannot be reached/);
    expect(trip).toEqual(snapshot);
  });

  it("rejects a locked visit outside its full opening window even when it can be reached", () => {
    const trip = fixture();
    Object.assign(trip.days[0].activities[2], {
      keepPlaceAndTime: true,
      startTime: "12:00",
      hours: [{ weekday: 6, opens: "12:00", closes: "12:15" }],
    });
    expect(() => preview(trip)).toThrow(/locked at 12:00.*outside its available opening hours/);
  });

  it("rejects closed or too-short alternative opening windows", () => {
    const trip = fixture();
    const chosen = trip.days[0].activities[1].alternatives![0];
    chosen.hours = [];
    expect(() => preview(trip)).toThrow(/No opening window can fit New park/);
    chosen.hours = [{ weekday: 6, opens: "10:00", closes: "10:40" }];
    expect(() => preview(trip)).toThrow(/No opening window can fit New park/);
  });

  it.each(["selected", "inbound", "downstream", "single"])(
    "rejects missing %s coordinates",
    (where) => {
      const trip = fixture();
      if (where === "selected" || where === "single")
        trip.days[0].activities[1].alternatives![0].location = null;
      if (where === "inbound") trip.days[0].activities[0].location = null;
      if (where === "downstream") trip.days[0].activities[2].location = null;
      if (where === "single") trip.days[0].activities = [trip.days[0].activities[1]];
      expect(() => preview(trip)).toThrow(/location.*unavailable/);
    },
  );

  it("ignores unknown locations in an unaffected earlier prefix", () => {
    const trip = fixture();
    trip.days[0].activities[0].location = null;
    trip.days[0].activities[2].alternatives = [option("later-replacement", 0.02)];
    const result = previewAlternative(
      trip,
      "day",
      "third",
      alternativeKey(option("later-replacement", 0.02)),
    );
    expect(result.days[0].activities[0]).toBe(trip.days[0].activities[0]);
    expect(result.days[0].activities[1]).toBe(trip.days[0].activities[1]);
  });

  it.each([
    { minutes: null },
    { minutes: Number.NaN },
    { minutes: -1 },
    { meters: null },
    { meters: Number.POSITIVE_INFINITY },
    { meters: -1 },
    { bufferMinutes: Number.NaN },
    { toId: "outdated-target" },
  ])("rejects invalid local travel metrics %j", (invalid) => {
    const trip = fixture();
    const original = commute.dayCommutes;
    vi.spyOn(commute, "dayCommutes").mockImplementation((...args) => {
      const legs = original(...args);
      legs[0] = { ...legs[0], ...invalid };
      return legs;
    });
    expect(() => preview(trip)).toThrow(/Travel time.*unavailable/);
  });

  it("rejects a replacement whose travel cascade would run past midnight", () => {
    const trip = fixture();
    trip.days[0].activities[1].startTime = "23:00";
    trip.days[0].activities[2].startTime = "23:30";
    trip.days[0].activities[3].startTime = "23:45";
    const snapshot = structuredClone(trip);
    expect(() => preview(trip)).toThrow(/past midnight/);
    expect(trip).toEqual(snapshot);
  });

  it("validates strict stored data instead of accepting recursive or malformed alternatives", () => {
    const trip = fixture();
    Object.assign(trip.days[0].activities[1].alternatives![0], { id: "illegal-activity-id" });
    expect(() => preview(trip)).toThrow();
  });
});
