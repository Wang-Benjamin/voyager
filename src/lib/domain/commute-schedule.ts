import type { TripDay } from "./schema";
import type { CommuteEstimate } from "./commute";
import { clock, minutes } from "./itinerary";

export function fitCommuteSchedule(day: TripDay, commutes: CommuteEstimate[]): TripDay {
  const activities: TripDay["activities"] = [];
  for (const activity of day.activities) {
    const previous = activities.at(-1);
    let start = minutes(activity.startTime);
    if (previous) {
      const commute = commutes.find(
        (leg) => leg.fromId === previous.id && leg.toId === activity.id,
      );
      if (
        !commute ||
        commute.minutes === null ||
        !Number.isFinite(commute.minutes) ||
        commute.minutes < 0 ||
        !Number.isFinite(commute.bufferMinutes) ||
        commute.bufferMinutes < 0
      )
        throw new Error(
          `Travel time from ${previous.name} to ${activity.name} is unavailable. Verify their locations before fitting the schedule.`,
        );
      const arrival =
        minutes(previous.startTime) +
        previous.duration +
        Math.ceil(commute.minutes + commute.bufferMinutes);
      if (activity.keepPlaceAndTime && arrival > start)
        throw new Error(
          `${activity.name} is locked at ${activity.startTime} and cannot be reached from ${previous.name} in time. Unlock it or change the surrounding visits.`,
        );
      if (!activity.keepPlaceAndTime) start = Math.max(start, arrival);
    }
    if (start + activity.duration > 1440)
      throw new Error(
        `Fitting travel times would make ${activity.name} continue past midnight. Shorten a visit or move an activity to another day.`,
      );
    activities.push(
      start === minutes(activity.startTime) ? activity : { ...activity, startTime: clock(start) },
    );
  }
  return { ...day, activities };
}

export function rescheduleCommutes(
  day: TripDay,
  commutes: CommuteEstimate[],
  fromIndex = 0,
): TripDay {
  if (!day.activities.length) return day;
  if (!Number.isInteger(fromIndex) || fromIndex < 0 || fromIndex >= day.activities.length)
    throw new Error("Choose a current activity before recalculating its travel times.");
  const weekday = new Date(`${day.date}T12:00:00Z`).getUTCDay();
  const activities = day.activities.slice(0, fromIndex + 1);
  for (let index = fromIndex + 1; index < day.activities.length; index++) {
    const activity = day.activities[index];
    const previous = activities[index - 1];
    const commute = commutes.find((leg) => leg.fromId === previous.id && leg.toId === activity.id);
    if (
      !commute ||
      commute.minutes === null ||
      commute.meters === null ||
      !Number.isFinite(commute.minutes) ||
      !Number.isFinite(commute.meters) ||
      commute.minutes < 0 ||
      commute.meters < 0 ||
      !Number.isFinite(commute.bufferMinutes) ||
      commute.bufferMinutes < 0
    )
      throw new Error(
        `Travel time from ${previous.name} to ${activity.name} is unavailable. Verify their locations before changing the travel mode.`,
      );
    const arrival =
      minutes(previous.startTime) +
      previous.duration +
      Math.ceil(commute.minutes + commute.bufferMinutes);
    let start = activity.keepPlaceAndTime ? minutes(activity.startTime) : arrival;
    if (activity.keepPlaceAndTime && arrival > start)
      throw new Error(
        `${activity.name} is locked at ${activity.startTime} and cannot be reached from ${previous.name} in time. Unlock it or change the surrounding visits.`,
      );
    if (start + activity.duration > 1440)
      throw new Error(
        `Changing travel times would make ${activity.name} continue past midnight. Shorten a visit or move an activity to another day.`,
      );
    if (activity.hours !== null) {
      const windows = activity.hours
        .filter((hours) => hours.weekday === weekday)
        .map((hours) => ({ opens: minutes(hours.opens), closes: minutes(hours.closes) }))
        .sort((a, b) => a.opens - b.opens);
      if (activity.keepPlaceAndTime) {
        if (
          !windows.some(
            (window) => start >= window.opens && start + activity.duration <= window.closes,
          )
        )
          throw new Error(
            `${activity.name} is locked at ${activity.startTime}, outside its available opening hours on ${day.date}. Unlock it or choose another day.`,
          );
      } else {
        const window = windows.find(
          (hours) => Math.max(start, hours.opens) + activity.duration <= hours.closes,
        );
        if (!window)
          throw new Error(
            `No opening window can fit ${activity.name} after this travel change on ${day.date}. Choose another mode, visit time or day.`,
          );
        start = Math.max(start, window.opens);
      }
    }
    activities.push(
      start === minutes(activity.startTime) ? activity : { ...activity, startTime: clock(start) },
    );
  }
  return { ...day, activities };
}
