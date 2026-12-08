import type { Activity, ActivityAlternative, Itinerary } from "./schema";

type Place = Activity | ActivityAlternative;

function googleReference<T extends Place>(place: T): T {
  if (!place.sources.some((source) => source.provider === "google")) return place;
  return {
    ...place,
    name: "Saved Google place",
    address: "",
    location: null,
    openingHours: null,
    hours: null,
    costRange: null,
    priceLevel: null,
    ...(place.costStatus === "source" ? { cost: null, costStatus: "unknown" as const } : {}),
    sources: place.sources.map((source) =>
      source.provider === "google" ? { ...source, url: null } : source,
    ),
  };
}

export function needsGooglePlaceRefresh(place: Pick<Place, "name" | "sources">) {
  return (
    place.name === "Saved Google place" &&
    place.sources.some((source) => source.provider === "google")
  );
}

export function googleReferences<T extends Itinerary>(trip: T): T {
  return {
    ...trip,
    days: trip.days.map((day) => ({
      ...day,
      activities: day.activities.map((activity) => ({
        ...googleReference(activity),
        ...(activity.alternatives
          ? { alternatives: activity.alternatives.map(googleReference) }
          : {}),
      })),
    })),
  };
}
export function needsPlaceRefresh(trip: Itinerary) {
  return trip.days.some((day) =>
    day.activities.some(
      (activity) =>
        needsGooglePlaceRefresh(activity) || activity.alternatives?.some(needsGooglePlaceRefresh),
    ),
  );
}
