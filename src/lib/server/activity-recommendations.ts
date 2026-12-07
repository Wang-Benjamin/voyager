import "server-only";
import type {
  Activity,
  ActivityAlternative,
  PlaceCandidate,
  PriceEstimate,
  TripInput,
} from "../domain/schema";
import { minutes } from "../domain/itinerary";
import { haversine } from "./google";
import { placePricing } from "./place-pricing";

export type GeneratedEstimate = {
  min: number;
  max: number;
  basis: "person" | "group";
};
export type GeneratedAlternative = {
  candidateId: string;
  reason: string;
  estimate?: GeneratedEstimate | null;
};

// The model estimates a city/category allowance, not a verified venue price.
// Keep it separate so a later Google refresh cannot erase the fallback.
export function generatedPriceEstimate(
  place: PlaceCandidate,
  estimate: GeneratedEstimate | null | undefined,
  input: TripInput,
  estimatedAt: string,
): PriceEstimate | undefined {
  const source = placePricing(place);
  if (source.cost !== null || source.costRange || !estimate) return undefined;
  if (
    !Number.isSafeInteger(estimate.min) ||
    !Number.isSafeInteger(estimate.max) ||
    estimate.min < 0 ||
    estimate.max < estimate.min ||
    estimate.max > 1000000000
  )
    return undefined;
  return {
    min: estimate.min,
    max: estimate.max,
    currency: input.currency,
    basis: estimate.basis,
    estimatedAt,
    method: "ai",
    scope: "city-category",
  };
}

const identity = (place: PlaceCandidate) =>
  place.googlePlaceId ? `google:${place.googlePlaceId}` : `${place.source.provider}:${place.id}`;

export function activityRecommendations(
  activity: Activity,
  proposed: readonly GeneratedAlternative[] | undefined,
  candidates: readonly PlaceCandidate[],
  scheduledIds: ReadonlySet<string>,
  date: string,
  input: TripInput,
  estimatedAt: string,
): ActivityAlternative[] {
  const byId = new Map(candidates.map((place) => [place.id, place]));
  const used = new Set(candidates.filter((place) => scheduledIds.has(place.id)).map(identity));
  if (activity.googlePlaceId) used.add(`google:${activity.googlePlaceId}`);
  if (activity.placeId) {
    const primary = byId.get(activity.placeId);
    if (primary) used.add(identity(primary));
  }
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const start = minutes(activity.startTime);
  const fits = (place: PlaceCandidate) =>
    !used.has(identity(place)) &&
    place.category === activity.category &&
    (!place.hours ||
      place.hours.some(
        (window) =>
          window.weekday === weekday &&
          minutes(window.opens) <= start &&
          minutes(window.closes) >= start + activity.duration,
      ));
  const selected: { place: PlaceCandidate; reason: string; estimate?: GeneratedEstimate | null }[] =
    [];
  const add = (
    place: PlaceCandidate | undefined,
    reason: string,
    estimate?: GeneratedEstimate | null,
  ) => {
    if (!place || !fits(place) || selected.length >= 3) return;
    used.add(identity(place));
    selected.push({ place, reason, estimate });
  };
  for (const suggestion of proposed ?? [])
    add(byId.get(suggestion.candidateId), suggestion.reason, suggestion.estimate);
  // Older model responses and basic plans can still offer real retrieved options.
  // These supplements have no invented AI price or model-authored explanation.
  const distance = (place: PlaceCandidate) =>
    activity.location && place.location ? haversine(activity.location, place.location) : Infinity;
  const ordered = [...candidates].sort(
    (a, b) =>
      Number(b.category === activity.category) - Number(a.category === activity.category) ||
      distance(a) - distance(b),
  );
  for (const place of ordered)
    add(place, "Another retrieved option for this visit. Check suitability before choosing it.");
  return selected.map(({ place, reason, estimate }) => {
    const pricing = placePricing(place);
    const priceEstimate = generatedPriceEstimate(place, estimate, input, estimatedAt);
    return {
      placeId: place.id,
      googlePlaceId: place.googlePlaceId ?? null,
      name: place.name,
      description: "",
      category: place.category,
      address: place.address,
      location: place.location,
      openingHours: place.openingHours,
      hours: place.hours,
      sources: [place.source],
      ...pricing,
      ...(priceEstimate ? { priceEstimate } : {}),
      recommendationReason:
        reason.trim().slice(0, 160) || "Another retrieved option for this visit.",
    };
  });
}
