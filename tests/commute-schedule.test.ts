import { describe, expect, it } from "vitest";
import { fitCommuteSchedule, rescheduleCommutes } from "@/lib/domain/commute-schedule";
import { dayCommutes, setTransferMode } from "@/lib/domain/commute";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import type { TripDay } from "@/lib/domain/schema";

function fixture(): TripDay {
  const day = makeDemoTrip(defaultTripInput())!.days[0];
  return {
    ...day,
    activities: day.activities.slice(0, 3).map((activity, index) => ({
      ...activity,
      name: ["First stop", "Second stop", "Third stop"][index],
      startTime: ["09:00", "10:00", "10:45"][index],
      duration: 30,
      location: { lat: 0, lng: index * 0.01 },
      hours: null,
    })),
  };
}

describe("fitting visits around commute times", () => {
  it("preserves the first start and visit durations, never moving existing gaps earlier", () => {
    const day = fixture();
    const [a, b] = day.activities;
    const selected = setTransferMode(day, a.id, b.id, "walk");
    const snapshot = structuredClone(selected);
    const result = fitCommuteSchedule(selected, dayCommutes(selected, "walk"));
    expect(result.activities.map((activity) => activity.startTime)).toEqual([
      "09:00",
      "10:00",
      "10:55",
    ]);
    expect(result.activities.map((activity) => activity.duration)).toEqual([30, 30, 30]);
    expect(result.activities.map((activity) => activity.id)).toEqual(
      day.activities.map((activity) => activity.id),
    );
    expect(result.transferModes).toEqual(snapshot.transferModes);
    expect(result.activities[0]).toBe(selected.activities[0]);
    expect(selected).toEqual(snapshot);
  });

  it("preserves locked times when enough travel time and buffer fit beforehand", () => {
    const day = fixture();
    day.activities[1] = { ...day.activities[1], keepPlaceAndTime: true, startTime: "10:10" };
    const result = fitCommuteSchedule(day, dayCommutes(day, "walk"));
    expect(result.activities.map((activity) => activity.startTime)).toEqual([
      "09:00",
      "10:10",
      "11:05",
    ]);
    expect(result.activities[1]).toBe(day.activities[1]);
  });

  it("rejects an unreachable locked stop without changing the original day", () => {
    const day = fixture();
    day.activities[1] = { ...day.activities[1], keepPlaceAndTime: true, startTime: "09:40" };
    const snapshot = structuredClone(day);
    expect(() => fitCommuteSchedule(day, dayCommutes(day, "walk"))).toThrow(
      /Second stop is locked at 09:40.*cannot be reached/,
    );
    expect(day).toEqual(snapshot);
  });

  it("uses confirmed route durations when supplied and still reserves the separate buffer", () => {
    const day = fixture();
    const commutes = dayCommutes(day, "walk").map((commute) => ({
      ...commute,
      source: "google" as const,
      minutes: 40,
    }));
    const result = fitCommuteSchedule(day, commutes);
    expect(result.activities.map((activity) => activity.startTime)).toEqual([
      "09:00",
      "10:15",
      "11:30",
    ]);
  });

  it("rejects unavailable commute time instead of making a missing location look reachable", () => {
    const day = fixture();
    day.activities[1].location = null;
    expect(() => fitCommuteSchedule(day, dayCommutes(day, "walk"))).toThrow(
      /Travel time from First stop to Second stop is unavailable/,
    );
    expect(() => fitCommuteSchedule(fixture(), [])).toThrow(/unavailable/);
  });

  it("does not clamp an overflowing arrival or visit to 23:59", () => {
    const day = fixture();
    day.activities = day.activities.slice(0, 2);
    day.activities[0].startTime = "23:00";
    day.activities[1].startTime = "23:50";
    expect(() => fitCommuteSchedule(day, dayCommutes(day, "walk"))).toThrow(/past midnight/);
    expect(day.activities[1].startTime).toBe("23:50");
    const single = {
      ...day,
      activities: [{ ...day.activities[0], startTime: "23:30", duration: 40 }],
    };
    expect(() => fitCommuteSchedule(single, [])).toThrow(/past midnight/);
  });

  it("preserves long existing gaps and known zero-distance legs", () => {
    const day = fixture();
    day.activities[1].startTime = "15:00";
    day.activities[2].startTime = "19:00";
    expect(fitCommuteSchedule(day, dayCommutes(day, "walk"))).toEqual(day);
    day.activities[1].location = { ...day.activities[0].location! };
    day.activities[1].startTime = "09:30";
    expect(fitCommuteSchedule(day, dayCommutes(day, "drive")).activities[1].startTime).toBe(
      "09:35",
    );
  });

  it("accepts an empty day or a single visit ending exactly at midnight", () => {
    const day = fixture();
    expect(fitCommuteSchedule({ ...day, activities: [] }, [])).toEqual({ ...day, activities: [] });
    const single = {
      ...day,
      activities: [{ ...day.activities[0], startTime: "23:30", duration: 30 }],
    };
    expect(fitCommuteSchedule(single, [])).toEqual(single);
  });
});

describe("automatically rescheduling after a travel mode change", () => {
  it("cascades shorter and longer commute times immediately while preserving visits", () => {
    const day = { ...fixture(), transport: "bicycle" as const };
    const fast = rescheduleCommutes(day, dayCommutes(day, "walk"));
    expect(fast.activities.map((activity) => activity.startTime)).toEqual([
      "09:00",
      "09:43",
      "10:26",
    ]);
    const slowerMode = { ...fast, transport: "walk" as const };
    const slow = rescheduleCommutes(slowerMode, dayCommutes(slowerMode, "walk"));
    expect(slow.activities.map((activity) => activity.startTime)).toEqual([
      "09:00",
      "09:55",
      "10:50",
    ]);
    expect(slow.activities.map(({ id, duration, name }) => ({ id, duration, name }))).toEqual(
      day.activities.map(({ id, duration, name }) => ({ id, duration, name })),
    );
    expect(day.activities.map((activity) => activity.startTime)).toEqual([
      "09:00",
      "10:00",
      "10:45",
    ]);
  });

  it("leaves the entire prefix unchanged when only a later leg changes", () => {
    const day = fixture();
    const [, second, third] = day.activities;
    day.activities[0].location = null;
    const selected = setTransferMode(day, second.id, third.id, "bicycle");
    const result = rescheduleCommutes(selected, dayCommutes(selected, "walk"), 1);
    expect(result.activities[0]).toBe(selected.activities[0]);
    expect(result.activities[1]).toBe(selected.activities[1]);
    expect(result.activities[2].startTime).toBe("10:43");
    expect(result.transferModes).toEqual(selected.transferModes);
  });

  it("uses each selected mode and waits for known opening hours before continuing the cascade", () => {
    const day = fixture();
    const [a, b, c] = day.activities;
    const weekday = new Date(`${day.date}T12:00:00Z`).getUTCDay();
    b.hours = [{ weekday, opens: "10:00", closes: "12:00" }];
    const selected = setTransferMode(
      setTransferMode(day, a.id, b.id, "bicycle"),
      b.id,
      c.id,
      "transit",
    );
    const result = rescheduleCommutes(selected, dayCommutes(selected, "walk"));
    expect(result.activities.map((activity) => activity.startTime)).toEqual([
      "09:00",
      "10:00",
      "10:53",
    ]);
    expect(result.transferModes).toEqual(selected.transferModes);
  });

  it("chooses the earliest full opening window rather than shortening the visit", () => {
    const day = fixture();
    const weekday = new Date(`${day.date}T12:00:00Z`).getUTCDay();
    day.activities[1].hours = [
      { weekday, opens: "13:00", closes: "14:00" },
      { weekday, opens: "09:50", closes: "10:10" },
      { weekday, opens: "11:00", closes: "12:00" },
    ];
    const result = rescheduleCommutes(day, dayCommutes(day, "walk"));
    expect(result.activities[1].startTime).toBe("11:00");
    expect(result.activities[1].duration).toBe(30);
    expect(result.activities[2].startTime).toBe("11:55");
  });

  it("preserves a feasible locked anchor and recomputes later visits from its fixed end", () => {
    const day = fixture();
    day.activities[1].keepPlaceAndTime = true;
    const result = rescheduleCommutes(day, dayCommutes(day, "walk"));
    expect(result.activities[1]).toBe(day.activities[1]);
    expect(result.activities[2].startTime).toBe("10:55");
  });

  it("rejects a late locked arrival or a locked visit outside its full opening window atomically", () => {
    const day = fixture();
    day.activities[1] = { ...day.activities[1], keepPlaceAndTime: true, startTime: "09:40" };
    const snapshot = structuredClone(day);
    expect(() => rescheduleCommutes(day, dayCommutes(day, "walk"))).toThrow(
      /locked at 09:40.*cannot be reached/,
    );
    expect(day).toEqual(snapshot);
    day.activities[1].startTime = "10:00";
    day.activities[1].hours = [
      { weekday: new Date(`${day.date}T12:00:00Z`).getUTCDay(), opens: "10:00", closes: "10:20" },
    ];
    expect(() => rescheduleCommutes(day, dayCommutes(day, "walk"))).toThrow(
      /locked at 10:00.*outside its available opening hours/,
    );
  });

  it("rejects a closed day or an opening window too short for the unchanged duration", () => {
    const day = fixture();
    day.activities[1].hours = [];
    expect(() => rescheduleCommutes(day, dayCommutes(day, "walk"))).toThrow(
      /No opening window can fit Second stop/,
    );
    day.activities[1].hours = [
      { weekday: new Date(`${day.date}T12:00:00Z`).getUTCDay(), opens: "09:00", closes: "10:00" },
    ];
    expect(() => rescheduleCommutes(day, dayCommutes(day, "walk"))).toThrow(
      /No opening window can fit Second stop/,
    );
  });

  it("requires valid current edges and ignores unrelated commute entries", () => {
    const day = fixture();
    const commutes = dayCommutes(day, "walk");
    expect(() => rescheduleCommutes(day, commutes.slice(1))).toThrow(/unavailable/);
    expect(() => rescheduleCommutes(day, [{ ...commutes[0], meters: null }, commutes[1]])).toThrow(
      /unavailable/,
    );
    const unrelated = {
      ...commutes[0],
      toId: day.activities[2].id,
      minutes: Number.POSITIVE_INFINITY,
    };
    expect(rescheduleCommutes(day, [unrelated, ...commutes])).toEqual(
      rescheduleCommutes(day, commutes),
    );
  });

  it("rejects travel changes that cross midnight without clamping or partially changing the day", () => {
    const day = fixture();
    day.activities = day.activities.slice(0, 2);
    day.activities[0].startTime = "23:00";
    const snapshot = structuredClone(day);
    expect(() => rescheduleCommutes(day, dayCommutes(day, "walk"))).toThrow(/past midnight/);
    expect(day).toEqual(snapshot);
  });
});
