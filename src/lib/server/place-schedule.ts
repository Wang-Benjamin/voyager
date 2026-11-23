import "server-only";
import type { Activity, TripInput } from "../domain/schema";
import { clock, minutes } from "../domain/itinerary";
import { haversine } from "./google";

export function fitPlaceSchedule(activities: Activity[], date: string, input: TripInput) {
  if (
    !activities.some((activity) => activity.sources.some((source) => source.provider === "google"))
  )
    return activities;
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const remaining = [...activities];
  const result: Activity[] = [];
  let cursor = Math.min(...activities.map((activity) => minutes(activity.startTime)));
  while (remaining.length) {
    const previous = result.at(-1);
    const choices = remaining
      .flatMap((activity) => {
        const distance =
          previous?.location && activity.location
            ? haversine(previous.location, activity.location)
            : 0;
        const speed = { walk: 75, bicycle: 200, drive: 500, transit: 300 }[input.transport];
        const start = Math.max(
          cursor + (previous ? Math.max(20, Math.ceil(distance / speed)) : 0),
          minutes(activity.startTime),
        );
        const window = activity.hours
          ?.filter((hours) => hours.weekday === weekday)
          .map((hours) => ({ opens: minutes(hours.opens), closes: minutes(hours.closes) }))
          .filter((hours) => Math.max(start, hours.opens) + activity.duration <= hours.closes)
          .sort((a, b) => a.opens - b.opens)[0];
        if (activity.hours && !window) return [];
        const at = Math.max(start, window?.opens ?? 0);
        return at + activity.duration <= 1439 ? [{ activity, start: at, distance }] : [];
      })
      .sort((a, b) => a.start - b.start || a.distance - b.distance);
    const next = choices[0];
    if (!next) break;
    result.push({ ...next.activity, startTime: clock(next.start) });
    remaining.splice(remaining.indexOf(next.activity), 1);
    cursor = next.start + next.activity.duration;
  }
  return result;
}
