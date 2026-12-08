import "server-only";
import { z } from "zod";
import {
  priceLevelSchema,
  type Activity,
  type TripInput,
  type PlaceCandidate,
} from "../domain/schema";
import { activityCostRange, toMinor } from "../domain/itinerary";

const amount = z.object({
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
  units: z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]).optional(),
  nanos: z.number().int().min(0).max(999999999).optional(),
});
export const googlePricingSchema = z.object({
  priceRange: z.object({ startPrice: amount, endPrice: amount.optional() }).optional(),
  priceLevel: priceLevelSchema.optional().catch(undefined),
});

// A missing/malformed price must never make the rest of a valid place unusable.
export function googlePricing(value: unknown): Pick<PlaceCandidate, "costRange" | "priceLevel"> {
  const level = googlePricingSchema.shape.priceLevel.safeParse(
    (value as { priceLevel?: unknown })?.priceLevel,
  );
  const priceLevel = level.success ? (level.data ?? null) : null;
  const parsed = googlePricingSchema.safeParse(value);
  const range = parsed.success ? parsed.data.priceRange : undefined;
  if (!range) return { costRange: null, priceLevel };
  const convert = (value: z.infer<typeof amount>) =>
    toMinor(Number(value.units ?? 0) + (value.nanos ?? 0) / 1e9, value.currencyCode);
  const min = convert(range.startPrice);
  const max = range.endPrice ? convert(range.endPrice) : null;
  if (
    !Number.isSafeInteger(min) ||
    min < 0 ||
    min > 1000000000 ||
    (range.endPrice && range.endPrice.currencyCode !== range.startPrice.currencyCode) ||
    (max !== null && (!Number.isSafeInteger(max) || max < min || max > 1000000000))
  )
    return { costRange: null, priceLevel };
  return { costRange: { min, max, currency: range.startPrice.currencyCode }, priceLevel };
}

export function placePricing(
  place: Pick<PlaceCandidate, "costRange" | "priceLevel">,
): Pick<Activity, "cost" | "costRange" | "priceLevel" | "costBasis" | "costStatus"> {
  const free = place.priceLevel === "PRICE_LEVEL_FREE" && !place.costRange;
  return {
    cost: free ? 0 : null,
    costRange: place.costRange ?? null,
    priceLevel: place.priceLevel ?? null,
    costBasis: "person",
    costStatus: free || place.costRange ? "source" : "unknown",
  };
}

export function compareAlternative(
  activity: Activity,
  place: PlaceCandidate,
  input: TripInput,
  visitDate?: string,
) {
  const before = activityCostRange(activity, input.travelers, input.currency, visitDate);
  const after = activityCostRange(placePricing(place), input.travelers, input.currency);
  if (!after || after.max === null) return "unknown";
  if (before?.currency === after.currency)
    return after.max < before.min ? "lower estimate" : "not cheaper";
  return !before && after.max === 0 ? "free option; original price unknown" : "unknown";
}
