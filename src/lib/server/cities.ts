import "server-only";
import { isDemo } from "./config";
import type { CitySuggestion } from "../domain/planning";
import { googleCities, googleUnavailable, reportGoogleFallback } from "./google-places";
import { suggestCities as geoCities } from "./geoapify-cities";

const pending = new Map<string, Promise<CitySuggestion[]>>();
export async function suggestCities(query: string): Promise<CitySuggestion[]> {
  if (isDemo()) return geoCities(query);
  const key = query.trim().toLocaleLowerCase("en-US");
  const existing = pending.get(key);
  if (existing) return existing;
  const task = googleCities(query).catch(async (error: unknown) => {
    if (!googleUnavailable(error)) throw error;
    reportGoogleFallback("cities");
    return (await geoCities(query)).map((city) => ({ ...city, provider: "geoapify" as const }));
  });
  if (pending.size < 100) pending.set(key, task);
  try {
    return await task;
  } finally {
    if (pending.get(key) === task) pending.delete(key);
  }
}
