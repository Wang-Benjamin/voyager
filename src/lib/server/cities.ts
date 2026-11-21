import "server-only";
import { z } from "zod";
import { isDemo, required, limit } from "./config";
import { providerJson } from "./http";
import { consumeQuota } from "./quotas";
import { AppError } from "./errors";
import { type CitySuggestion } from "../domain/planning";

const responseSchema = z.object({
  features: z.array(
    z.object({
      properties: z.object({
        place_id: z.string(),
        city: z.string().optional(),
        name: z.string().optional(),
        state: z.string().optional(),
        country: z.string(),
      }),
    }),
  ),
});
const demoCities: CitySuggestion[] = [
  { id: "lisbon", label: "Lisbon, Portugal" },
  { id: "paris", label: "Paris, France" },
  { id: "tokyo", label: "Tokyo, Japan" },
];
const cache = new Map<string, { expires: number; values: CitySuggestion[] }>();
const pending = new Map<string, Promise<CitySuggestion[]>>();

export async function suggestCities(query: string): Promise<CitySuggestion[]> {
  const key = query.trim().toLocaleLowerCase("en-US");
  if (isDemo()) return demoCities.filter((city) => city.label.toLowerCase().includes(key));
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.values;
  if (pending.has(key)) return pending.get(key)!;
  const task = (async () => {
    await consumeQuota("geoapify", limit("GEOAPIFY_DAILY_LIMIT", 2000));
    const url = new URL(
      "/v1/geocode/autocomplete",
      process.env.GEOAPIFY_BASE_URL || "https://api.geoapify.com",
    );
    url.search = new URLSearchParams({
      text: query,
      type: "city",
      lang: "en",
      limit: "6",
      format: "geojson",
      apiKey: required("GEOAPIFY_API_KEY"),
    }).toString();
    const parsed = responseSchema.safeParse(await providerJson<unknown>(url.toString()));
    if (!parsed.success)
      throw new AppError(
        502,
        "CITY_RESPONSE",
        "City suggestions are temporarily unavailable. You can still enter a city and country.",
        true,
      );
    const unique = new Map<string, CitySuggestion>();
    for (const { properties: city } of parsed.data.features) {
      const name = city.city || city.name;
      if (!name) continue;
      const label = [...new Set([name, city.state, city.country].filter(Boolean))].join(", ");
      if (label.length <= 160) unique.set(label, { id: city.place_id, label });
    }
    const values = [...unique.values()].slice(0, 6);
    if (cache.size >= 200) cache.delete(cache.keys().next().value!);
    cache.set(key, { values, expires: Date.now() + 600000 });
    return values;
  })();
  if (pending.size < 100) pending.set(key, task);
  try {
    return await task;
  } finally {
    pending.delete(key);
  }
}
