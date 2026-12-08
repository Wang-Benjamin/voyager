import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { googleDetails, googleOfficialWebsite } from "@/lib/server/google";
import { consumeQuota } from "@/lib/server/quotas";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";

vi.mock("@/lib/server/quotas", () => ({ consumeQuota: vi.fn() }));
const request = vi.fn<typeof fetch>();
const activity = {
  ...makeDemoTrip(defaultTripInput())!.days[0].activities[0],
  name: "Temple Room",
  address: "Temple Room, 5 Beekman Street, New York, NY 10000, United States of America",
  location: { lat: 40.7112, lng: -74.0068 },
  googlePlaceId: null,
};
beforeEach(() => {
  request.mockReset();
  vi.mocked(consumeQuota).mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("fetch", request);
  vi.stubEnv("APP_MODE", "connected");
  vi.stubEnv("GOOGLE_MAPS_SERVER_API_KEY", "test-only-placeholder-key");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe("Google listing identity and graceful unavailability", () => {
  it("looks up only the official website and rejects websites for a different place", async () => {
    request
      .mockResolvedValueOnce(
        Response.json({ id: "museum", websiteUri: "https://museum.example/visit" }),
      )
      .mockResolvedValueOnce(
        Response.json({ id: "other_museum", websiteUri: "https://other.example/visit" }),
      );
    const { signal } = new AbortController();
    await expect(googleOfficialWebsite("museum", signal)).resolves.toBe(
      "https://museum.example/visit",
    );
    await expect(googleOfficialWebsite("museum", signal)).resolves.toBeNull();
    expect(String(request.mock.calls[0][0])).toBe("https://places.googleapis.com/v1/places/museum");
    expect(new Headers(request.mock.calls[0][1]?.headers).get("X-Goog-FieldMask")).toBe(
      "id,websiteUri",
    );
    expect(consumeQuota).toHaveBeenCalledWith("google_details", 700, "month");
  });
  it("keeps a nearby differently named venue unmatched and offers a search without borrowing its ratings", async () => {
    request.mockResolvedValue(
      Response.json({
        places: [
          {
            id: "other_venue",
            displayName: { text: "Temple Court" },
            location: { latitude: activity.location.lat, longitude: activity.location.lng },
          },
        ],
      }),
    );
    const result = await googleDetails(activity, true);
    expect(result).toMatchObject({
      placeId: null,
      name: "Temple Room",
      rating: null,
      ratingCount: null,
      reviews: [],
      hours: [],
      website: null,
    });
    const url = new URL(result.mapsUrl!);
    expect(url.origin).toBe("https://www.google.com");
    expect(url.searchParams.get("api")).toBe("1");
    expect(url.searchParams.get("query")).toBe(activity.address);
    expect(url.searchParams.has("query_place_id")).toBe(false);
    expect(request).toHaveBeenCalledOnce();
    expect(consumeQuota).toHaveBeenCalledTimes(1);
    expect(consumeQuota).toHaveBeenCalledWith("google_search", 700, "month");
    const logs = vi.mocked(console.info).mock.calls.map(([value]) => JSON.parse(value));
    expect(logs).toContainEqual({
      event: "google_place_unmatched",
      candidateCount: 1,
      nameMatchCount: 0,
      nearbyCount: 1,
    });
    expect(JSON.stringify(logs)).not.toMatch(/Temple|Beekman|test-only/);
  });
  it("offers a correctly encoded search when there are no results", async () => {
    request.mockResolvedValue(Response.json({ places: [] }));
    const result = await googleDetails(
      { ...activity, name: "Café & Tea #1", address: "5 Test Street" },
      false,
    );
    expect(result.placeId).toBeNull();
    expect(new URL(result.mapsUrl!).searchParams.get("query")).toBe("Café & Tea #1, 5 Test Street");
    expect(request).toHaveBeenCalledOnce();
  });
  it("rejects the same venue name at an unrelated location", async () => {
    request.mockResolvedValue(
      Response.json({
        places: [
          {
            id: "wrong_city",
            displayName: { text: activity.name },
            location: { latitude: 35.6, longitude: 139.7 },
          },
        ],
      }),
    );
    const result = await googleDetails(activity, false);
    expect(result.placeId).toBeNull();
    expect(request).toHaveBeenCalledOnce();
  });
  it("retrieves live details only for a matching name near the source location", async () => {
    request
      .mockResolvedValueOnce(
        Response.json({
          places: [
            {
              id: "matching_venue",
              displayName: { text: "Témple Room" },
              location: { latitude: activity.location.lat, longitude: activity.location.lng },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          id: "matching_venue",
          displayName: { text: "Temple Room" },
          rating: 4.5,
          userRatingCount: 12,
          googleMapsUri: "https://maps.google.com/?cid=123",
        }),
      );
    expect(await googleDetails(activity, false)).toMatchObject({
      placeId: "matching_venue",
      rating: 4.5,
      ratingCount: 12,
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(new Headers(request.mock.calls[1][1]!.headers).get("X-Goog-FieldMask")).not.toContain(
      "reviews",
    );
  });
  it("does not disguise a rejected Google service key as an unmatched listing", async () => {
    request.mockResolvedValue(
      Response.json({ error: { code: 403, message: "API key rejected" } }, { status: 403 }),
    );
    await expect(googleDetails(activity, false)).rejects.toMatchObject({
      code: "PROVIDER_SETUP",
      retryable: false,
    });
    expect(request).toHaveBeenCalledOnce();
  });
});
