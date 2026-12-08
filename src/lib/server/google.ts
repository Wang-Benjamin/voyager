import "server-only";
import { z } from "zod";
import { type Activity, type Location, type RouteResult, type RouteLeg } from "../domain/schema";
import { isDemo, limit, required } from "./config";
import { consumeQuota } from "./quotas";
import { providerJson } from "./http";
import { AppError } from "./errors";

export type PlaceDetails = {
  placeId: string | null;
  name: string;
  rating: number | null;
  ratingCount: number | null;
  hours: string[];
  priceLevel: string | null;
  website: string | null;
  mapsUrl: string | null;
  reviews: {
    author: string;
    authorUrl: string | null;
    avatar: string | null;
    text: string;
    rating: number;
    time: string;
    url: string | null;
  }[];
  message?: string;
};
const googlePlaceSchema = z.object({
  id: z.string().optional(),
  displayName: z.object({ text: z.string().optional() }).optional(),
  location: z
    .object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) })
    .optional(),
  rating: z.number().min(1).max(5).optional(),
  userRatingCount: z.number().int().nonnegative().optional(),
  regularOpeningHours: z
    .object({ weekdayDescriptions: z.array(z.string()).max(7).optional() })
    .optional(),
  websiteUri: z.string().optional(),
  googleMapsUri: z.string().optional(),
  priceLevel: z.string().optional(),
  reviews: z
    .array(
      z.object({
        authorAttribution: z
          .object({
            displayName: z.string().optional(),
            uri: z.string().optional(),
            photoUri: z.string().optional(),
          })
          .optional(),
        text: z.object({ text: z.string().optional() }).optional(),
        rating: z.number().min(1).max(5).optional(),
        relativePublishTimeDescription: z.string().optional(),
        googleMapsUri: z.string().optional(),
      }),
    )
    .max(5)
    .optional(),
});
function googleData<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new AppError(
      502,
      "PLACE_DATA_INVALID",
      "Place information is temporarily unavailable. Please try again later.",
      true,
    );
  return parsed.data;
}
export function haversine(a: Location, b: Location) {
  const rad = Math.PI / 180;
  const deltaLat = (b.lat - a.lat) * rad;
  const deltaLng = (b.lng - a.lng) * rad;
  const value =
    Math.sin(deltaLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(deltaLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}
function external(value: string | undefined) {
  if (!value) return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

export async function googleOfficialWebsite(placeId: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const key = required("GOOGLE_MAPS_SERVER_API_KEY");
  await consumeQuota("google_details", limit("GOOGLE_PLACES_DETAILS_MONTHLY_LIMIT", 700), "month");
  signal.throwIfAborted();
  const place = googleData(
    googlePlaceSchema.pick({ id: true, websiteUri: true }),
    await providerJson<unknown>(
      `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`,
      { headers: { "X-Goog-Api-Key": key, "X-Goog-FieldMask": "id,websiteUri" }, signal },
      6000,
    ),
  );
  signal.throwIfAborted();
  if (place.id !== placeId || place.websiteUri?.includes(key)) return null;
  const website = external(place.websiteUri);
  if (!website) return null;
  const url = new URL(website);
  return url.username || url.password || url.port || url.href.length > 2048 ? null : url.href;
}
function withoutGoogleListing(
  activity: Activity,
  message: string,
  mapsUrl: string | null = null,
): PlaceDetails {
  return {
    placeId: null,
    name: activity.name,
    rating: null,
    ratingCount: null,
    hours: [],
    priceLevel: null,
    website: null,
    mapsUrl,
    reviews: [],
    message,
  };
}
function searchMaps(activity: Activity) {
  const url = new URL("https://www.google.com/maps/search/");
  const address = activity.address.trim();
  const includesName =
    address.split(",")[0].trim().toLocaleLowerCase("en-US") ===
    activity.name.trim().toLocaleLowerCase("en-US");
  url.searchParams.set("api", "1");
  url.searchParams.set(
    "query",
    includesName ? address : [activity.name, address].filter(Boolean).join(", "),
  );
  return url.toString();
}
export async function googleDetails(activity: Activity, reviews: boolean): Promise<PlaceDetails> {
  if (isDemo())
    return withoutGoogleListing(
      activity,
      "Ratings, reviews, and current hours will appear when travel services are connected.",
    );
  let placeId = activity.googlePlaceId;
  const headers = {
    "X-Goog-Api-Key": required("GOOGLE_MAPS_SERVER_API_KEY"),
    "Content-Type": "application/json",
  };
  if (!placeId) {
    await consumeQuota("google_search", limit("GOOGLE_PLACES_SEARCH_MONTHLY_LIMIT", 700), "month");
    const result = googleData(
      z.object({ places: z.array(googlePlaceSchema).max(3).optional() }),
      await providerJson<unknown>("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        headers: { ...headers, "X-Goog-FieldMask": "places.id,places.displayName,places.location" },
        body: JSON.stringify({
          textQuery: `${activity.name} ${activity.address}`,
          pageSize: 3,
          ...(activity.location
            ? {
                locationBias: {
                  circle: {
                    center: { latitude: activity.location.lat, longitude: activity.location.lng },
                    radius: 1000,
                  },
                },
              }
            : {}),
        }),
      }),
    );
    const normalized = (value: string) =>
      value
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .toLocaleLowerCase("en-US")
        .replace(/[^\p{L}\p{N}]/gu, "");
    let nameMatchCount = 0;
    let nearbyCount = 0;
    const candidate = result.places?.find((place) => {
      if (!place.id || !place.displayName?.text) return false;
      const a = normalized(place.displayName.text);
      const b = normalized(activity.name);
      const nameMatches = a.length > 2 && b.length > 2 && (a.includes(b) || b.includes(a));
      const near =
        !activity.location ||
        (place.location &&
          haversine(activity.location, {
            lat: place.location.latitude,
            lng: place.location.longitude,
          }) < 600);
      if (nameMatches) nameMatchCount++;
      if (near) nearbyCount++;
      return nameMatches && near;
    });
    if (!candidate?.id) {
      console.info(
        JSON.stringify({
          event: "google_place_unmatched",
          candidateCount: result.places?.length ?? 0,
          nameMatchCount,
          nearbyCount,
        }),
      );
      return withoutGoogleListing(
        activity,
        "We couldn't verify a matching Google listing. Search Google Maps to check this place.",
        searchMaps(activity),
      );
    }
    placeId = candidate.id;
  }
  if (!/^[a-zA-Z0-9_-]{1,300}$/.test(placeId))
    throw new AppError(400, "PLACE_ID", "This place reference isn't valid.");
  await consumeQuota(
    reviews ? "google_reviews" : "google_details",
    limit(
      reviews ? "GOOGLE_PLACES_REVIEWS_MONTHLY_LIMIT" : "GOOGLE_PLACES_DETAILS_MONTHLY_LIMIT",
      reviews ? 700 : 1000,
    ),
    "month",
  );
  const fields =
    "id,displayName,rating,userRatingCount,regularOpeningHours,websiteUri,googleMapsUri,priceLevel" +
    (reviews ? ",reviews" : "");
  const place = googleData(
    googlePlaceSchema,
    await providerJson<unknown>(
      `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`,
      { headers: { ...headers, "X-Goog-FieldMask": fields } },
    ),
  );
  return {
    placeId,
    name: place.displayName?.text ?? activity.name,
    rating: place.rating ?? null,
    ratingCount: place.userRatingCount ?? null,
    hours: place.regularOpeningHours?.weekdayDescriptions ?? [],
    priceLevel: place.priceLevel ?? null,
    website: external(place.websiteUri),
    mapsUrl: external(place.googleMapsUri),
    reviews: (place.reviews ?? []).slice(0, 5).map((review) => ({
      author: review.authorAttribution?.displayName ?? "Google Maps reviewer",
      authorUrl: external(review.authorAttribution?.uri),
      avatar: external(review.authorAttribution?.photoUri),
      text: review.text?.text ?? "",
      rating: review.rating ?? 0,
      time: review.relativePublishTimeDescription ?? "",
      url: external(review.googleMapsUri),
    })),
  };
}
export function decodePolyline(encoded: string): Location[] {
  const coordinates: Location[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  function next() {
    let value = 0;
    let shift = 0;
    let byte;
    do {
      if (index >= encoded.length || shift > 30) throw new Error("Invalid route geometry");
      byte = encoded.charCodeAt(index++) - 63;
      value |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    return value & 1 ? ~(value >> 1) : value >> 1;
  }
  while (index < encoded.length) {
    lat += next();
    lng += next();
    coordinates.push({ lat: lat / 1e5, lng: lng / 1e5 });
    if (coordinates.length > 30000) throw new Error("Route geometry too large");
  }
  return coordinates;
}
export async function googleRoute(
  activities: Pick<Activity, "id" | "location">[],
  mode: "walk" | "drive" | "transit" | "bicycle",
  requireMeasurements = false,
  signal?: AbortSignal,
): Promise<RouteResult> {
  signal?.throwIfAborted();
  if (activities.length < 2 || activities.some((activity) => !activity.location))
    return {
      path: [],
      legs: [],
      status: "unavailable",
      message: "At least two verified locations are needed to calculate a route.",
    };
  if (isDemo()) {
    const path = activities.map((activity) => activity.location!);
    const speed = mode === "walk" ? 70 : mode === "bicycle" ? 220 : 400;
    return {
      path,
      legs: activities.slice(0, -1).map((activity, index) => ({
        fromId: activity.id,
        toId: activities[index + 1].id,
        meters: Math.round(haversine(path[index], path[index + 1])),
        minutes: Math.max(1, Math.round((haversine(path[index], path[index + 1]) * 1.3) / speed)),
      })),
      status: "illustrative",
      message: "Illustrative route · travel times are rough estimates",
    };
  }
  const batches =
    mode === "transit"
      ? activities.slice(0, -1).map((activity, index) => [activity, activities[index + 1]])
      : [activities];
  const paths: Location[][] = [];
  const legs: RouteLeg[] = [];
  for (const batch of batches) {
    signal?.throwIfAborted();
    await consumeQuota("google_routes", limit("GOOGLE_ROUTES_MONTHLY_LIMIT", 7000), "month");
    signal?.throwIfAborted();
    const point = (activity: Pick<Activity, "id" | "location">) => ({
      location: { latLng: { latitude: activity.location!.lat, longitude: activity.location!.lng } },
    });
    const result = await providerJson<{
      routes?: {
        polyline?: { encodedPolyline?: string };
        legs?: { duration?: string; distanceMeters?: number }[];
      }[];
    }>("https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST",
      signal,
      headers: {
        "X-Goog-Api-Key": required("GOOGLE_MAPS_SERVER_API_KEY"),
        "Content-Type": "application/json",
        "X-Goog-FieldMask":
          "routes.polyline.encodedPolyline,routes.legs.duration,routes.legs.distanceMeters",
      },
      body: JSON.stringify({
        origin: point(batch[0]),
        destination: point(batch[batch.length - 1]),
        ...(batch.length > 2 ? { intermediates: batch.slice(1, -1).map(point) } : {}),
        travelMode: { walk: "WALK", drive: "DRIVE", transit: "TRANSIT", bicycle: "BICYCLE" }[mode],
        ...(mode === "drive" ? { routingPreference: "TRAFFIC_UNAWARE" } : {}),
        computeAlternativeRoutes: false,
      }),
    });
    signal?.throwIfAborted();
    const route = result.routes?.[0];
    if (
      !route?.polyline?.encodedPolyline ||
      route.legs?.length !== batch.length - 1 ||
      (requireMeasurements &&
        route.legs.some(
          (leg) =>
            typeof leg.distanceMeters !== "number" ||
            !Number.isFinite(leg.distanceMeters) ||
            leg.distanceMeters < 0 ||
            !/^\d+(?:\.\d+)?s$/.test(leg.duration ?? ""),
        ))
    )
      return {
        path: [],
        legs: [],
        status: "unavailable",
        message:
          "No route is available for this travel mode. Your activity markers are still shown.",
      };
    paths.push(decodePolyline(route.polyline.encodedPolyline));
    route.legs.forEach((leg, index) => {
      legs.push({
        fromId: batch[index].id,
        toId: batch[index + 1].id,
        minutes: Math.max(1, Math.ceil(Number.parseFloat(leg.duration ?? "0") / 60)),
        meters: leg.distanceMeters ?? 0,
      });
    });
  }
  return { path: paths.flat(), legs, status: "live" };
}
