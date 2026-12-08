import "server-only";
import type { Location, PlaceCandidate, TripInput } from "../domain/schema";
import { isDemo } from "./config";
import {
  googlePlaces,
  googleCafes,
  googleResolve,
  googleUnavailable,
  reportGoogleFallback,
} from "./google-places";
import { geoCafes, retrievePlaces as geoPlaces, resolvePlace as geoResolve } from "./geoapify";

export type PlaceCollection = {
  candidates: PlaceCandidate[];
  timezone: string;
  center: Location;
  cacheStatus?: "hit" | "miss" | "shared";
  officialWebsites?: ReadonlyMap<string, string | null>;
};
const pending = new Map<string, Promise<PlaceCollection>>();
export async function retrievePlaces(
  input: TripInput,
  lowerCost = false,
): Promise<PlaceCollection> {
  const key = JSON.stringify([
    input.destination.toLowerCase(),
    input.startDate,
    lowerCost,
    [...input.interests].sort(),
  ]);
  const existing = pending.get(key);
  if (existing) return { ...(await existing), cacheStatus: "shared" };
  const task = googlePlaces(input, lowerCost).catch((error: unknown) => {
    if (!googleUnavailable(error)) throw error;
    reportGoogleFallback("planning");
    return geoPlaces(input, lowerCost);
  });
  if (pending.size < 100) pending.set(key, task);
  try {
    return await task;
  } finally {
    if (pending.get(key) === task) pending.delete(key);
  }
}
export async function nearbyCafes(center: Location) {
  if (!process.env.GOOGLE_MAPS_SERVER_API_KEY) return geoCafes(center);
  try {
    return await googleCafes(center);
  } catch (error) {
    if (!googleUnavailable(error) || !process.env.GEOAPIFY_API_KEY) throw error;
    return geoCafes(center);
  }
}

export async function resolvePlace(name: string, address: string, destination: string) {
  if (isDemo()) return geoResolve(name, address, destination);
  try {
    return await googleResolve(name, address, destination);
  } catch (error) {
    if (!googleUnavailable(error)) throw error;
    reportGoogleFallback("resolve");
    return geoResolve(name, address, destination);
  }
}
