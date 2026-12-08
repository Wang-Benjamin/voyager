import {
  activityPlaceSchema,
  itinerarySchema,
  type Activity,
  type ActivityAlternative,
  type Itinerary,
} from "./schema";
import { dayCommutes } from "./commute";
import { checkAppointments, clock, minutes } from "./itinerary";

type PlaceIdentity = Pick<Activity, "placeId" | "googlePlaceId">;

export function alternativeKey(
  place: Pick<ActivityAlternative, "placeId" | "googlePlaceId">,
): string {
  return place.googlePlaceId ? `google:${place.googlePlaceId}` : `place:${place.placeId}`;
}

function samePlace(a: PlaceIdentity, b: PlaceIdentity) {
  return Boolean(
    (a.googlePlaceId && a.googlePlaceId === b.googlePlaceId) ||
    (a.placeId && a.placeId === b.placeId),
  );
}

// Copy only place fields: a recommendation must not acquire an activity ID,
// schedule, lock or recursive alternatives when it becomes the selected stop.
function placeSnapshot(place: Activity | ActivityAlternative) {
  return activityPlaceSchema.parse(
    Object.fromEntries(
      Object.keys(activityPlaceSchema.shape)
        .filter((key) => key in place)
        .map((key) => [key, place[key as keyof typeof activityPlaceSchema.shape]]),
    ),
  );
}

function validLocation(activity: Activity) {
  const location = activity.location;
  return Boolean(
    location &&
    Number.isFinite(location.lat) &&
    Number.isFinite(location.lng) &&
    Math.abs(location.lat) <= 90 &&
    Math.abs(location.lng) <= 180,
  );
}

export function previewAlternative(
  trip: Itinerary,
  dayId: string,
  activityId: string,
  selectedKey: string,
): Itinerary {
  itinerarySchema.parse(trip);
  const day = trip.days.find((item) => item.id === dayId);
  const targetIndex = day?.activities.findIndex((activity) => activity.id === activityId) ?? -1;
  if (!day || targetIndex < 0)
    throw new Error("This stop is no longer in the selected day. Reopen its alternatives.");
  const target = day.activities[targetIndex];
  if (target.keepPlaceAndTime)
    throw new Error(
      `${target.name} is locked at ${target.startTime}. Unlock it before replacing it.`,
    );
  const selected = target.alternatives?.find((place) => alternativeKey(place) === selectedKey);
  if (!selected)
    throw new Error(
      "This alternative is no longer available for this stop. Reopen its alternatives.",
    );
  if (samePlace(target, selected))
    throw new Error(
      "This place is already selected for this stop. Choose a different alternative.",
    );
  if (
    trip.days.some((currentDay) =>
      currentDay.activities.some(
        (activity) => activity.id !== target.id && samePlace(activity, selected),
      ),
    )
  )
    throw new Error(
      `${selected.name} is already scheduled elsewhere in this trip. Choose another place.`,
    );

  const previous: ActivityAlternative | undefined = target.placeId
    ? {
        ...placeSnapshot(target),
        placeId: target.placeId,
        recommendationReason: "Previously selected for this stop.",
      }
    : undefined;
  const alternatives: ActivityAlternative[] = [];
  for (const place of [
    ...(target.alternatives ?? []).filter((place) => !previous || !samePlace(place, previous)),
    ...(previous ? [previous] : []),
  ]) {
    if (samePlace(place, selected) || alternatives.some((other) => samePlace(other, place)))
      continue;
    alternatives.push(place);
    if (alternatives.length === 3) break;
  }
  const replacement: Activity = {
    ...placeSnapshot(selected),
    id: target.id,
    startTime: target.startTime,
    duration: target.duration,
    ...(target.keepPlaceAndTime !== undefined && { keepPlaceAndTime: target.keepPlaceAndTime }),
    alternatives,
  };
  const activities = [...day.activities];
  activities[targetIndex] = replacement;
  const changedDay = { ...day, activities };
  const commutes = dayCommutes(changedDay, trip.input.transport);
  const weekday = new Date(`${day.date}T12:00:00Z`).getUTCDay();

  for (let index = targetIndex; index < activities.length; index++) {
    const activity = activities[index];
    const previousActivity = activities[index - 1];
    if (!validLocation(activity) || (previousActivity && !validLocation(previousActivity)))
      throw new Error(
        `The location of ${!validLocation(activity) ? activity.name : previousActivity!.name} is unavailable. Verify the location before replacing this stop.`,
      );
    let start = minutes(activity.startTime);
    if (previousActivity) {
      const commute = commutes[index - 1];
      if (
        !commute ||
        commute.fromId !== previousActivity.id ||
        commute.toId !== activity.id ||
        commute.minutes === null ||
        commute.meters === null ||
        !Number.isFinite(commute.minutes) ||
        !Number.isFinite(commute.meters) ||
        !Number.isFinite(commute.bufferMinutes) ||
        commute.minutes < 0 ||
        commute.meters < 0 ||
        commute.bufferMinutes < 0
      )
        throw new Error(
          `Travel time from ${previousActivity.name} to ${activity.name} is unavailable. Verify their locations before replacing this stop.`,
        );
      const arrival =
        minutes(previousActivity.startTime) +
        previousActivity.duration +
        Math.ceil(commute.minutes + commute.bufferMinutes);
      if (activity.keepPlaceAndTime && arrival > start)
        throw new Error(
          `${activity.name} is locked at ${activity.startTime} and cannot be reached from ${previousActivity.name} in time. Unlock it or choose another alternative.`,
        );
      start = Math.max(start, arrival);
    }
    if (activity.hours !== null) {
      const windows = activity.hours
        .filter((hours) => hours.weekday === weekday)
        .map((hours) => ({ opens: minutes(hours.opens), closes: minutes(hours.closes) }))
        .sort((a, b) => a.opens - b.opens);
      const window = windows.find(
        (hours) =>
          Math.max(start, hours.opens) + activity.duration <= hours.closes &&
          (!activity.keepPlaceAndTime || start >= hours.opens),
      );
      if (!window)
        throw new Error(
          activity.keepPlaceAndTime
            ? `${activity.name} is locked at ${activity.startTime}, outside its available opening hours on ${day.date}. Unlock it or choose another alternative.`
            : `No opening window can fit ${activity.name} after this replacement on ${day.date}. Choose another alternative, visit time or day.`,
        );
      start = Math.max(start, window.opens);
    }
    if (start + activity.duration > 1440)
      throw new Error(
        `Replacing this stop would make ${activity.name} continue past midnight. Shorten a visit or choose another day.`,
      );
    if (start !== minutes(activity.startTime))
      activities[index] = { ...activity, startTime: clock(start) };
  }

  const proposed = {
    ...trip,
    days: trip.days.map((currentDay) => (currentDay.id === dayId ? changedDay : currentDay)),
  };
  itinerarySchema.parse(proposed);
  const conflict = checkAppointments(trip, proposed);
  if (conflict) throw new Error(conflict);
  return proposed;
}
