import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { nearbyCafes, retrievePlaces, resolvePlace } from "@/lib/server/places";
import { defaultTripInput } from "@/lib/domain/demo";
import { AppError } from "@/lib/server/errors";
import { consumeQuota } from "@/lib/server/quotas";
vi.mock("@/lib/server/quotas", () => ({ consumeQuota: vi.fn() }));
const request = vi.fn<typeof fetch>();
const fact = (id: string, name = id) => ({
  id,
  displayName: { text: name },
  formattedAddress: "5 Beekman St, New York, NY 10038",
  location: { latitude: 40.71, longitude: -74.0 },
  businessStatus: "OPERATIONAL",
  regularOpeningHours: {
    periods: [{ open: { day: 1, hour: 17, minute: 30 }, close: { day: 1, hour: 22 } }],
  },
  priceRange: {
    startPrice: { currencyCode: "USD", units: "20" },
    endPrice: { currencyCode: "USD", units: "30" },
  },
  priceLevel: "PRICE_LEVEL_MODERATE",
});
beforeEach(() => {
  vi.stubGlobal("fetch", request);
  request.mockReset();
  vi.stubEnv("APP_MODE", "connected");
  vi.stubEnv("GOOGLE_MAPS_SERVER_API_KEY", "test-key");
  vi.stubEnv("GEOAPIFY_API_KEY", "test-key");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
function google() {
  request.mockImplementation(async (url) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.includes("geocode"))
      return Response.json({
        status: "OK",
        results: [{ geometry: { location: { lat: 40.71, lng: -74 } } }],
      });
    if (parsed.pathname.includes("timezone"))
      return Response.json({ status: "OK", timeZoneId: "America/New_York" });
    return Response.json({
      places: [
        { ...fact("temple", "Temple Court"), websiteUri: "https://venue.example/visit" },
        fact("museum"),
        fact("park"),
        { ...fact("closed"), businessStatus: "CLOSED_PERMANENTLY" },
      ],
    });
  });
}
describe("Google source identity", () => {
  it("queries cafe types around the gap and preserves provider identity", async () => {
    google();
    const cafes = await nearbyCafes({ lat: 40.71, lng: -74 });
    const [url, init] = request.mock.calls[0];
    expect(String(url)).toContain("places:searchNearby");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      includedTypes: ["cafe", "coffee_shop"],
      locationRestriction: { circle: { center: { latitude: 40.71, longitude: -74 } } },
    });
    expect(cafes[0]).toMatchObject({
      name: "Temple Court",
      googlePlaceId: "temple",
      location: { lat: 40.71, lng: -74 },
      address: "5 Beekman St, New York, NY 10038",
    });
  });
  it("does not bypass the app spending quota through another service", async () => {
    vi.mocked(consumeQuota).mockRejectedValueOnce(
      new AppError(429, "QUOTA_REACHED", "Monthly limit reached."),
    );
    await expect(retrievePlaces(defaultTripInput())).rejects.toMatchObject({
      code: "QUOTA_REACHED",
    });
    expect(request).not.toHaveBeenCalled();
  });
  it("uses Geoapify on a Google network failure for a manual lookup", async () => {
    request.mockRejectedValueOnce(new TypeError("network unavailable")).mockResolvedValueOnce(
      Response.json({
        features: [
          {
            properties: {
              place_id: "fallback",
              name: "Fallback name",
              lat: 40,
              lon: -74,
              formatted: "Fallback address",
            },
          },
        ],
      }),
    );
    expect(await resolvePlace("Original", "Address", "New York")).toMatchObject({
      id: "fallback",
      source: { provider: "geoapify" },
    });
  });
  it("uses only Google, preserves canonical names and IDs, converts current hours and refetches on the next generation", async () => {
    google();
    const input = { ...defaultTripInput(), destination: "New York, NY, USA" };
    const [a, b] = await Promise.all([retrievePlaces(input), retrievePlaces(input)]);
    expect(b.cacheStatus).toBe("shared");
    expect(a.timezone).toBe("America/New_York");
    expect(a.candidates).toHaveLength(3);
    expect(a.officialWebsites?.get("temple")).toBe("https://venue.example/visit");
    expect(a.officialWebsites?.get("museum")).toBeNull();
    expect(a.candidates[0]).not.toHaveProperty("websiteUri");
    const searches = request.mock.calls.filter(([url]) =>
      String(url).includes("places:searchText"),
    );
    expect(searches.length).toBeGreaterThan(0);
    for (const [, init] of searches)
      expect(new Headers(init?.headers).get("X-Goog-FieldMask")).toContain("places.websiteUri");
    expect(a.candidates[0]).toMatchObject({
      name: "Temple Court",
      id: "temple",
      googlePlaceId: "temple",
      source: { provider: "google" },
      hours: [{ weekday: 1, opens: "17:30", closes: "22:00" }],
      costRange: { min: 2000, max: 3000, currency: "USD" },
    });
    expect(
      request.mock.calls.every(([url]) => new URL(String(url)).hostname.endsWith("googleapis.com")),
    ).toBe(true);
    const count = request.mock.calls.length;
    await retrievePlaces(input);
    expect(request.mock.calls.length).toBe(count * 2);
    expect(consumeQuota).toHaveBeenCalledWith("google_timezone", 1000, "month");
  });
  it("uses Google's canonical identity when finding a manual activity", async () => {
    google();
    expect(await resolvePlace("Temple Room", "5 Beekman St", "New York")).toMatchObject({
      name: "Temple Court",
      googlePlaceId: "temple",
      source: { provider: "google" },
    });
    expect(request).toHaveBeenCalledOnce();
    const mask = new Headers(request.mock.calls[0][1]!.headers).get("X-Goog-FieldMask");
    expect(mask).toContain("places.regularOpeningHours.periods");
    expect(mask).toContain("places.priceRange");
    expect(mask).not.toContain("places.websiteUri");
    expect(mask).not.toContain("reviews");
  });
  it("does not fall back on configuration errors or no matches", async () => {
    request.mockResolvedValueOnce(Response.json({ error: { code: 403 } }, { status: 403 }));
    await expect(retrievePlaces(defaultTripInput())).rejects.toMatchObject({
      code: "PROVIDER_SETUP",
    });
    request.mockResolvedValueOnce(Response.json({ status: "ZERO_RESULTS", results: [] }));
    await expect(retrievePlaces(defaultTripInput())).rejects.toMatchObject({
      code: "DESTINATION_UNKNOWN",
    });
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("targets lower-cost places without treating the search wording as price evidence", async () => {
    google();
    const result = await retrievePlaces(defaultTripInput(), true);
    const searches = request.mock.calls.filter(([url]) =>
      String(url).includes("places:searchText"),
    );
    expect(searches.length).toBeGreaterThan(0);
    for (const [, init] of searches)
      expect(JSON.parse(String(init?.body)).textQuery).toContain("free or low-cost");
    expect(result.candidates[0].costRange).toMatchObject({ currency: "USD", min: 2000, max: 3000 });
  });
  it("falls back as a complete collection after a Google service outage", async () => {
    request.mockImplementation(async (url) => {
      const host = new URL(String(url)).hostname;
      if (host.endsWith("googleapis.com"))
        return Response.json({ error: { code: 503 } }, { status: 503 });
      if (String(url).includes("geocode"))
        return Response.json({
          features: [
            { properties: { lat: 40.7, lon: -74, timezone: { name: "America/New_York" } } },
          ],
        });
      return Response.json({
        features: ["one", "two", "three"].map((name) => ({
          properties: {
            name,
            place_id: name,
            lat: 40.7,
            lon: -74,
            ...(name === "one" && { website: "https://venue.example/visit" }),
            ...(name === "two" && {
              datasource: { raw: { "contact:website": "https://dining.example/menu" } },
            }),
          },
        })),
      });
    });
    const result = await retrievePlaces(defaultTripInput());
    expect(result.candidates.every((place) => place.source.provider === "geoapify")).toBe(true);
    expect(result.candidates.every((place) => !place.googlePlaceId)).toBe(true);
    expect(result.officialWebsites).toEqual(
      new Map([
        ["one", "https://venue.example/visit"],
        ["two", "https://dining.example/menu"],
      ]),
    );
  });
});
