import "server-only";
import type { Itinerary, PlaceCandidate } from "../domain/schema";
import { googlePlace } from "./google-places";
import { needsPlaceRefresh } from "../domain/place-storage";
import { placePricing } from "./place-pricing";

export async function refreshGooglePlaces<T extends Itinerary>(trip: T): Promise<T> {
  if (!needsPlaceRefresh(trip)) return trip;
  const ids = [
    ...new Set(
      trip.days.flatMap((day) =>
        day.activities
          .filter(
            (item) =>
              item.googlePlaceId && item.sources.some((source) => source.provider === "google"),
          )
          .map((item) => item.googlePlaceId!),
      ),
    ),
  ];
  if (!ids.length) return trip;
  const refreshed = new Map<string, PlaceCandidate>();
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(6, ids.length) }, async () => {
      while (cursor < ids.length) {
        const id = ids[cursor++];
        try {
          refreshed.set(id, await googlePlace(id, "other"));
        } catch {
          /* Keep the reference and itinerary editable when fresh details are unavailable. */
        }
      }
    }),
  );
  const missing = refreshed.size < ids.length;
  return {
    ...trip,
    days: trip.days.map((day) => ({
      ...day,
      activities: day.activities.map((activity) => {
        const value = activity.googlePlaceId && refreshed.get(activity.googlePlaceId);
        if (!value) return activity;
        return {
          ...activity,
          name: value.name,
          address: value.address,
          location: value.location,
          openingHours: value.openingHours,
          hours: value.hours,
          sources: [value.source],
          ...(activity.costStatus === "user" ? {} : placePricing(value)),
        };
      }),
    })),
    limitations: [
      ...trip.limitations,
      ...(missing
        ? [
            "Some Google place details could not be refreshed. Reopen the trip to try again; saved stop references and your schedule are kept.",
          ]
        : []),
    ].slice(0, 20),
  };
}
