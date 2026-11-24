import type { Itinerary } from "./schema";

export function googleReferences<T extends Itinerary>(trip: T): T {
  return {
    ...trip,
    days: trip.days.map((day) => ({
      ...day,
      activities: day.activities.map((activity) => {
        if (!activity.sources.some((source) => source.provider === "google")) return activity;
        return {
          ...activity,
          name: "Saved Google place",
          address: "",
          location: null,
          openingHours: null,
          hours: null,
          costRange: null,
          priceLevel: null,
          ...(activity.costStatus === "source"
            ? { cost: null, costStatus: "unknown" as const }
            : {}),
          sources: activity.sources.map((source) =>
            source.provider === "google" ? { ...source, url: null } : source,
          ),
        };
      }),
    })),
  };
}
export function needsPlaceRefresh(trip: Itinerary) {
  return trip.days.some((day) =>
    day.activities.some(
      (activity) =>
        activity.name === "Saved Google place" &&
        activity.sources.some((source) => source.provider === "google"),
    ),
  );
}
