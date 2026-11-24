import "server-only";
import { tripDates, type PlaceCandidate, type TripInput } from "../domain/schema";
import { clock } from "../domain/itinerary";
import { AppError } from "./errors";
import type { ModelOutput } from "./model-input";

export function basicPlan(input: TripInput, candidates: PlaceCandidate[]): ModelOutput {
  const places = [...new Map(candidates.map((place) => [place.id, place])).values()];
  if (!places.length)
    throw new AppError(
      422,
      "PLACES_UNAVAILABLE",
      "We couldn't find enough places to plan this trip. Try another destination.",
    );
  const dates = tripDates(input.startDate, input.endDate);
  const cap = { relaxed: 4, moderate: 6, intensive: 8 }[input.pace];
  const interests = new Set(input.interests);
  const food = places.filter((place) => place.category === "food");
  const visits = places
    .filter((place) => place.category !== "food")
    .sort((a, b) => Number(interests.has(b.category)) - Number(interests.has(a.category)));
  const pool = visits.length ? visits : places;
  const visitsPerDay = Math.min(
    cap - (food.length ? 1 : 0),
    Math.max(1, Math.floor(pool.length / dates.length)),
  );
  const used = new Set<string>();
  let repeated = false;
  const days = dates.map((date, dayIndex) => {
    const chosen: PlaceCandidate[] = [];
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    const available = pool.filter(
      (place) => !place.hours || place.hours.some((hours) => hours.weekday === weekday),
    );
    const dayPool = available.length ? available : pool.filter((place) => !place.hours);
    let anchor =
      dayPool.find((place) => !used.has(place.id)) ??
      dayPool[dayIndex % Math.max(1, dayPool.length)];
    while (chosen.length < visitsPerDay) {
      const remaining = dayPool.filter((place) => !chosen.includes(place));
      remaining.sort(
        (a, b) =>
          Number(used.has(a.id)) - Number(used.has(b.id)) ||
          Number(!interests.has(a.category)) - Number(!interests.has(b.category)) ||
          distance(a, anchor) - distance(b, anchor),
      );
      const next = remaining[0];
      if (!next) break;
      repeated ||= used.has(next.id);
      chosen.push(next);
      used.add(next.id);
      anchor = next;
    }
    const meal = food[dayIndex % Math.max(1, food.length)];
    if (meal && !chosen.includes(meal)) chosen.splice(Math.min(2, chosen.length), 0, meal);
    let cursor = 9 * 60;
    const activities = chosen.flatMap((place) => {
      const duration = place.category === "food" ? 60 : input.pace === "relaxed" ? 90 : 60;
      let start = place.category === "food" ? Math.max(cursor, 12 * 60) : cursor;
      if (place.hours) {
        const window = place.hours
          .filter((hours) => hours.weekday === weekday)
          .map((hours) => ({ opens: time(hours.opens), closes: time(hours.closes) }))
          .find((hours) => Math.max(start, hours.opens) + duration <= hours.closes);
        if (!window) return [];
        start = Math.max(start, window.opens);
      }
      if (start + duration > 21 * 60) return [];
      cursor = start + duration + 30;
      return [
        {
          candidateId: place.id,
          description: "",
          startTime: clock(start),
          duration,
          cost: null,
          costBasis: "person" as const,
        },
      ];
    });
    if (!activities.length)
      throw new AppError(
        422,
        "PLACES_UNAVAILABLE",
        "We couldn't assemble a usable basic itinerary from the available places. Try another destination.",
      );
    return { date, title: `Day ${dayIndex + 1}`, activities };
  });
  return {
    clarification: null,
    days,
    limitations: [
      "This basic itinerary was assembled from retrieved places because AI planning was unavailable. Free-text requests have not been interpreted; review dietary, accessibility and other requirements before using it.",
      "Some costs may be unavailable, so the budget has not been verified. Suggested visit and travel times are estimates. Verify opening hours and availability before traveling.",
      ...(repeated ? ["Some places repeat because the available place list is limited."] : []),
    ],
  };
}
const time = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
function distance(a: PlaceCandidate, b?: PlaceCandidate) {
  if (!a.location || !b?.location) return Infinity;
  return Math.hypot(
    (a.location.lng - b.location.lng) * Math.cos((a.location.lat * Math.PI) / 180),
    a.location.lat - b.location.lat,
  );
}
