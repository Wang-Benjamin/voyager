import "server-only";
import { z } from "zod";
import type { Activity, Location, PlaceCandidate, TripInput } from "../domain/schema";
import type { CitySuggestion } from "../domain/planning";
import { required, limit } from "./config";
import { AppError } from "./errors";
import {
  ProviderRequestError,
  ProviderTransportError,
  ProviderResponseError,
  providerJson,
} from "./http";
import { consumeQuota } from "./quotas";
import { googlePricing } from "./place-pricing";

const point = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});
const time = z.object({
  day: z.number().int().min(0).max(6),
  hour: z.number().int().min(0).max(23).default(0),
  minute: z.number().int().min(0).max(59).default(0),
});
const place = z.object({
  id: z.string().min(1).max(300),
  displayName: z.object({ text: z.string().min(1) }),
  formattedAddress: z.string().optional(),
  location: point,
  businessStatus: z.string().optional(),
  priceRange: z.unknown().optional(),
  priceLevel: z.unknown().optional(),
  websiteUri: z.unknown().optional(),
  regularOpeningHours: z
    .object({
      periods: z
        .array(z.object({ open: time, close: time.optional() }))
        .max(28)
        .optional(),
    })
    .optional(),
});
const fields =
  "id,displayName,formattedAddress,location,businessStatus,regularOpeningHours.periods,priceRange,priceLevel";
const queries: Record<Activity["category"], string> = {
  sightseeing: "tourist attractions",
  museum: "museums",
  food: "restaurants",
  nature: "parks",
  shopping: "shopping malls",
  culture: "cultural landmarks",
  other: "tourist attractions",
};
function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success)
    throw new AppError(
      502,
      "GOOGLE_PLACE_RESPONSE",
      "Google place information is temporarily unavailable. Please try again.",
      true,
    );
  return result.data;
}
export function googleUnavailable(error: unknown) {
  return (
    error instanceof ProviderTransportError ||
    error instanceof ProviderResponseError ||
    (error instanceof ProviderRequestError &&
      (error.providerStatus === 429 || error.providerStatus >= 500)) ||
    (error instanceof AppError &&
      ["GOOGLE_PLACE_RESPONSE", "PLACE_DATA_INVALID"].includes(error.code))
  );
}
export function reportGoogleFallback(operation: string) {
  console.info(
    JSON.stringify({ event: "place_source_fallback", operation, from: "google", to: "geoapify" }),
  );
}
async function request(path: string, mask: string, body?: unknown, quota = "search") {
  const key = required("GOOGLE_MAPS_SERVER_API_KEY");
  const ceiling =
    quota === "details"
      ? limit("GOOGLE_PLACES_DETAILS_MONTHLY_LIMIT", 1000)
      : quota === "autocomplete"
        ? limit("GOOGLE_AUTOCOMPLETE_MONTHLY_LIMIT", 1000)
        : limit("GOOGLE_PLACES_SEARCH_MONTHLY_LIMIT", 700);
  await consumeQuota(
    quota === "details"
      ? "google_details"
      : quota === "search"
        ? "google_search"
        : `google_${quota}`,
    ceiling,
    "month",
  );
  return providerJson<unknown>(
    `https://places.googleapis.com/v1/${path}`,
    {
      method: body ? "POST" : "GET",
      headers: {
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": mask,
        "Content-Type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
    4000,
  );
}
async function search(body: Record<string, unknown>, includeWebsite = false) {
  return parse(
    z.object({ places: z.array(place).max(20).optional().default([]) }),
    await request(
      "places:searchText",
      (includeWebsite ? `${fields},websiteUri` : fields)
        .split(",")
        .map((field) => `places.${field}`)
        .join(","),
      body,
    ),
  ).places;
}
function hours(value: z.infer<typeof place>): Activity["hours"] {
  const periods = value.regularOpeningHours?.periods;
  if (!periods?.length) return null;
  const result: NonNullable<Activity["hours"]> = [];
  const clock = (minutes: number) =>
    `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  for (const period of periods) {
    const start = period.open.day * 1440 + period.open.hour * 60 + period.open.minute;
    const end = period.close
      ? period.close.day * 1440 + period.close.hour * 60 + period.close.minute
      : start + 10080;
    const length = end > start ? end - start : end + 10080 - start;
    for (let offset = 0; offset <= Math.floor(length / 1440) + 1; offset++) {
      const dayStart = Math.floor(start / 1440) * 1440 + offset * 1440;
      const opens = Math.max(start, dayStart) - dayStart;
      const closes = Math.min(start + length, dayStart + 1440) - dayStart;
      if (closes > opens && result.length < 28)
        result.push({
          weekday: Math.floor(dayStart / 1440) % 7,
          opens: clock(opens),
          closes: clock(Math.min(closes, 1439)),
        });
    }
  }
  return result.length ? result : null;
}
function candidate(value: z.infer<typeof place>, category: Activity["category"]): PlaceCandidate {
  return {
    id: value.id,
    googlePlaceId: value.id,
    name: value.displayName.text.slice(0, 160),
    category,
    address: (value.formattedAddress ?? "").slice(0, 300),
    location: { lat: value.location.latitude, lng: value.location.longitude },
    hours: hours(value),
    openingHours: null,
    ...googlePricing(value),
    source: {
      provider: "google",
      id: value.id,
      url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(value.displayName.text)}&query_place_id=${encodeURIComponent(value.id)}`,
      retrievedAt: new Date().toISOString(),
    },
  };
}
export async function googleCafes(center: Location) {
  const places = parse(
    z.object({ places: z.array(place).optional().default([]) }),
    await request(
      "places:searchNearby",
      fields
        .split(",")
        .map((f) => "places." + f)
        .join(","),
      {
        includedTypes: ["cafe", "coffee_shop"],
        maxResultCount: 12,
        rankPreference: "DISTANCE",
        locationRestriction: {
          circle: { center: { latitude: center.lat, longitude: center.lng }, radius: 2000 },
        },
      },
    ),
  ).places;
  return places
    .filter((p) => !p.businessStatus?.startsWith("CLOSED"))
    .map((p) => candidate(p, "food"));
}

export async function googleCities(input: string): Promise<CitySuggestion[]> {
  const data = parse(
    z.object({
      suggestions: z
        .array(
          z.object({
            placePrediction: z
              .object({ placeId: z.string(), text: z.object({ text: z.string() }) })
              .optional(),
          }),
        )
        .optional()
        .default([]),
    }),
    await request(
      "places:autocomplete",
      "suggestions.placePrediction.placeId,suggestions.placePrediction.text.text",
      { input, includedPrimaryTypes: ["(cities)"], languageCode: "en" },
      "autocomplete",
    ),
  );
  return data.suggestions
    .flatMap(({ placePrediction: item }) =>
      item && item.text.text.length <= 160
        ? [{ id: item.placeId, label: item.text.text, provider: "google" as const }]
        : [],
    )
    .slice(0, 6);
}
export async function googleResolve(name: string, address: string, destination: string) {
  const results = await search({
    textQuery: `${name}, ${address}, ${destination}`,
    pageSize: 3,
    languageCode: "en",
  });
  const match = results.find(
    (item) => !["CLOSED_PERMANENTLY", "CLOSED_TEMPORARILY"].includes(item.businessStatus ?? ""),
  );
  if (!match)
    throw new AppError(
      422,
      "LOCATION_UNKNOWN",
      "Google couldn't find that place. Check its name and address.",
    );
  return candidate(match, "other");
}
export async function googlePlace(id: string, category: Activity["category"]) {
  return candidate(
    parse(place, await request(`places/${encodeURIComponent(id)}`, fields, undefined, "details")),
    category,
  );
}
async function timezone(center: Location, date: string) {
  const key = required("GOOGLE_MAPS_SERVER_API_KEY");
  await consumeQuota("google_timezone", limit("GOOGLE_TIMEZONE_MONTHLY_LIMIT", 1000), "month");
  const url = new URL("https://maps.googleapis.com/maps/api/timezone/json");
  url.search = new URLSearchParams({
    location: `${center.lat},${center.lng}`,
    timestamp: String(Math.floor(Date.parse(`${date}T12:00:00Z`) / 1000)),
    key,
  }).toString();
  const value = parse(
    z.object({ status: z.string(), timeZoneId: z.string().optional() }),
    await providerJson<unknown>(url.toString(), {}, 4000),
  );
  if (["UNKNOWN_ERROR", "OVER_QUERY_LIMIT"].includes(value.status))
    throw new AppError(
      502,
      "GOOGLE_PLACE_RESPONSE",
      "Google time zone information is temporarily unavailable.",
      true,
    );
  if (value.status !== "OK" || !value.timeZoneId)
    throw new AppError(
      503,
      "GOOGLE_SETUP",
      "The app owner needs to enable Google's Time Zone API and check its key restrictions.",
    );
  try {
    new Intl.DateTimeFormat("en", { timeZone: value.timeZoneId });
  } catch {
    throw new AppError(
      502,
      "GOOGLE_PLACE_RESPONSE",
      "Google returned an unavailable time zone.",
      true,
    );
  }
  return value.timeZoneId;
}
export async function googlePlaces(input: TripInput, lowerCost = false) {
  const key = required("GOOGLE_MAPS_SERVER_API_KEY");
  await consumeQuota("google_geocoding", limit("GOOGLE_GEOCODING_MONTHLY_LIMIT", 1000), "month");
  const url = new URL("https://maps.googleapis.com/maps/api/geocode/json");
  url.search = new URLSearchParams({ address: input.destination, language: "en", key }).toString();
  const geocoded = parse(
    z.object({
      status: z.string(),
      results: z
        .array(
          z.object({
            geometry: z.object({
              location: z.object({
                lat: z.number().min(-90).max(90),
                lng: z.number().min(-180).max(180),
              }),
            }),
          }),
        )
        .optional()
        .default([]),
    }),
    await providerJson<unknown>(url.toString(), {}, 4000),
  );
  if (["UNKNOWN_ERROR", "OVER_QUERY_LIMIT"].includes(geocoded.status))
    throw new AppError(
      502,
      "GOOGLE_PLACE_RESPONSE",
      "Google city information is temporarily unavailable.",
      true,
    );
  if (!["OK", "ZERO_RESULTS"].includes(geocoded.status))
    throw new AppError(
      503,
      "GOOGLE_SETUP",
      "The app owner needs to enable Google's Geocoding API and check its key restrictions.",
    );
  const city = geocoded.results[0];
  if (!city)
    throw new AppError(
      422,
      "DESTINATION_UNKNOWN",
      "Google couldn't find that city. Include the city and country.",
    );
  const center = city.geometry.location;
  const interests = [
    ...new Set<Activity["category"]>([
      ...(lowerCost ? (["nature"] as const) : []),
      ...(input.interests.length ? input.interests : (["sightseeing", "culture"] as const)),
      "food",
    ]),
  ].slice(0, 5);
  const [zone, results] = await Promise.all([
    timezone(center, input.startDate),
    Promise.all(
      interests.map(async (interest) => ({
        interest,
        places: await search(
          {
            textQuery: `${lowerCost ? "free or low-cost " : ""}${queries[interest]} in ${input.destination}`,
            pageSize: 12,
            languageCode: "en",
            locationBias: {
              circle: { center: { latitude: center.lat, longitude: center.lng }, radius: 12000 },
            },
          },
          !lowerCost,
        ),
      })),
    ),
  ]);
  const unique = new Map<string, PlaceCandidate>();
  const officialWebsites = new Map<string, string | null>();
  for (const result of results)
    for (const item of result.places)
      if (
        !unique.has(item.id) &&
        !["CLOSED_PERMANENTLY", "CLOSED_TEMPORARILY"].includes(item.businessStatus ?? "")
      ) {
        unique.set(item.id, candidate(item, result.interest));
        if (!lowerCost) {
          const website = item.websiteUri;
          officialWebsites.set(
            item.id,
            typeof website === "string" && website.length <= 2048 && !website.includes(key)
              ? website
              : null,
          );
        }
      }
  if (!lowerCost && unique.size < 3)
    throw new AppError(
      422,
      "INSUFFICIENT_PLACES",
      "Google found too few places for this trip. Try a nearby city or broaden your interests.",
      true,
    );
  return {
    candidates: [...unique.values()].slice(0, 50),
    timezone: zone,
    center,
    cacheStatus: "miss" as const,
    ...(!lowerCost && { officialWebsites }),
  };
}
