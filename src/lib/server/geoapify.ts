import "server-only";
import {
  type PlaceCandidate,
  type Location,
  type TripInput,
  type Activity,
} from "../domain/schema";
import { parseWeeklyHours } from "../domain/itinerary";
import { isDemo, required, limit } from "./config";
import { demoCandidates } from "../domain/demo";
import { providerJson } from "./http";
import { consumeQuota } from "./quotas";
import { AppError } from "./errors";

type Feature = {
  properties: {
    place_id?: string;
    name?: string;
    formatted?: string;
    lat?: number;
    lon?: number;
    categories?: string[];
    timezone?: { name?: string };
    website?: string;
    datasource?: { raw?: Record<string, unknown> };
  };
  geometry?: { coordinates: number[] };
};
type Features = { features: Feature[] };
export type PlaceCollection = {
  candidates: PlaceCandidate[];
  timezone: string;
  center: Location;
  cacheStatus?: "hit" | "miss" | "shared";
  officialWebsites?: ReadonlyMap<string, string | null>;
};
const categories: Record<Activity["category"], string> = {
  sightseeing: "tourism.attraction",
  museum: "entertainment.museum",
  food: "catering.restaurant",
  nature: "leisure.park",
  shopping: "commercial.shopping_mall",
  culture: "heritage",
  other: "tourism.attraction",
};
async function geo(path: string, params: Record<string, string>) {
  await consumeQuota("geoapify", limit("GEOAPIFY_DAILY_LIMIT", 2000));
  const url = new URL(path, process.env.GEOAPIFY_BASE_URL || "https://api.geoapify.com");
  Object.entries({ ...params, apiKey: required("GEOAPIFY_API_KEY") }).forEach(([key, value]) =>
    url.searchParams.set(key, value),
  );
  return providerJson<Features>(url.toString());
}
export async function geoCafes(center: Location): Promise<PlaceCandidate[]> {
  const result = await geo("/v2/places", {
    categories: "catering.cafe",
    filter: `circle:${center.lng},${center.lat},2000`,
    bias: `proximity:${center.lng},${center.lat}`,
    limit: "12",
  });
  return result.features.flatMap(({ properties: p }) => {
    if (!p.place_id || !p.name || typeof p.lat !== "number" || typeof p.lon !== "number") return [];
    const raw = p.datasource?.raw?.opening_hours;
    const openingHours = typeof raw === "string" ? raw.slice(0, 500) : null;
    return [
      {
        id: p.place_id,
        name: p.name.slice(0, 160),
        category: "food",
        address: (p.formatted ?? "").slice(0, 300),
        location: { lat: p.lat, lng: p.lon },
        openingHours,
        hours: parseWeeklyHours(openingHours),
        source: {
          id: p.place_id,
          provider: "geoapify",
          retrievedAt: new Date().toISOString(),
          url: null,
        },
      },
    ];
  });
}

export async function resolvePlace(
  name: string,
  address: string,
  destination: string,
): Promise<PlaceCandidate> {
  if (isDemo()) {
    const candidate = demoCandidates(destination)?.candidates.find(
      (place) =>
        place.name.toLowerCase().includes(name.toLowerCase()) ||
        name.toLowerCase().includes(place.name.toLowerCase()),
    );
    if (!candidate)
      throw new AppError(
        422,
        "LOCATION_UNKNOWN",
        "This place isn't in the local sample. You can still add it and set its coordinates manually.",
      );
    return candidate;
  }
  const result = await geo("/v1/geocode/search", { text: `${name}, ${address}`, limit: "1" });
  const place = result.features[0]?.properties;
  if (!place?.place_id || typeof place.lat !== "number" || typeof place.lon !== "number")
    throw new AppError(
      422,
      "LOCATION_UNKNOWN",
      "We couldn't find that location. Try a more complete street address.",
    );
  return {
    id: place.place_id,
    name: place.name ?? name,
    category: "other",
    address: place.formatted ?? address,
    location: { lat: place.lat, lng: place.lon },
    hours: null,
    openingHours: null,
    source: {
      provider: "geoapify",
      id: place.place_id,
      url: `https://www.openstreetmap.org/?mlat=${place.lat}&mlon=${place.lon}#map=18/${place.lat}/${place.lon}`,
      retrievedAt: new Date().toISOString(),
    },
  };
}
export async function retrievePlaces(
  input: TripInput,
  lowerCost = false,
): Promise<PlaceCollection> {
  const task = (async () => {
    const geocoded = await geo("/v1/geocode/search", {
      text: input.destination,
      type: "city",
      limit: "1",
    });
    const city = geocoded.features[0]?.properties;
    if (
      !city ||
      typeof city.lat !== "number" ||
      typeof city.lon !== "number" ||
      !city.timezone?.name
    )
      throw new AppError(
        422,
        "DESTINATION_UNKNOWN",
        "We couldn't identify that destination and its time zone. Include the city and country, then try again.",
        false,
        { destination: "Include a city and country." },
      );
    const center = { lat: city.lat, lng: city.lon };
    const interestGroups = [
      ...new Set([
        ...(lowerCost ? ["nature"] : []),
        ...(input.interests.length ? input.interests : ["sightseeing", "culture"]),
        "food",
      ]),
    ].slice(0, 5);
    const responses = await Promise.allSettled(
      interestGroups.map((interest) =>
        geo("/v2/places", {
          categories: categories[interest as Activity["category"]],
          filter: `circle:${city.lon},${city.lat},12000`,
          bias: `proximity:${city.lon},${city.lat}`,
          limit: "12",
        }),
      ),
    );
    const unique = new Map<string, PlaceCandidate>();
    const officialWebsites = new Map<string, string>();
    for (let index = 0; index < responses.length; index++) {
      const response = responses[index];
      if (response.status !== "fulfilled") continue;
      for (const feature of response.value.features) {
        const props = feature.properties;
        if (
          !props.place_id ||
          !props.name ||
          typeof props.lat !== "number" ||
          typeof props.lon !== "number"
        )
          continue;
        const raw = props.datasource?.raw;
        const website = [props.website, raw?.website, raw?.["contact:website"]].find(
          (value): value is string =>
            typeof value === "string" && value.length <= 2048 && /^https:\/\//i.test(value.trim()),
        );
        if (website) officialWebsites.set(props.place_id, website.trim());
        const openingHours =
          typeof raw?.opening_hours === "string" ? raw.opening_hours.slice(0, 500) : null;
        unique.set(props.place_id, {
          id: props.place_id,
          name: props.name.slice(0, 160),
          category: interestGroups[index] as Activity["category"],
          address: (props.formatted ?? input.destination).slice(0, 300),
          location: { lat: props.lat, lng: props.lon },
          openingHours,
          hours: parseWeeklyHours(openingHours),
          ...(lowerCost &&
            ["museum", "nature", "sightseeing", "culture"].includes(interestGroups[index]) &&
            raw?.fee === "no" &&
            !raw["fee:conditional"] && { priceLevel: "PRICE_LEVEL_FREE" as const }),
          source: {
            provider: "geoapify",
            id: props.place_id,
            url: `https://www.openstreetmap.org/?mlat=${props.lat}&mlon=${props.lon}#map=18/${props.lat}/${props.lon}`,
            retrievedAt: new Date().toISOString(),
          },
        });
      }
    }
    if (!lowerCost && unique.size < 3)
      throw new AppError(
        422,
        "INSUFFICIENT_PLACES",
        "There isn't enough place information for this destination yet. Try a nearby city or broaden your preferences.",
        true,
      );
    const collection = {
      candidates: [...unique.values()].slice(0, 50),
      timezone: city.timezone.name,
      center,
      officialWebsites,
    };
    return collection;
  })();
  return task;
}
