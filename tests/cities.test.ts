import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { suggestCities } from "@/lib/server/cities";
import { consumeQuota } from "@/lib/server/quotas";
vi.mock("@/lib/server/quotas", () => ({ consumeQuota: vi.fn() }));
const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  vi.stubEnv("APP_MODE", "connected");
  vi.stubEnv("GEOAPIFY_API_KEY", "test-placeholder-only");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe("city autocomplete", () => {
  it("deduplicates concurrent searches, requests cities only, and caches successful suggestions", async () => {
    fetchMock.mockImplementation(async () =>
      Response.json({
        features: [
          {
            properties: {
              place_id: "chicago",
              city: "Chicago",
              state: "Illinois",
              country: "United States",
            },
          },
        ],
      }),
    );
    const [a, b] = await Promise.all([suggestCities("Chic"), suggestCities("Chic")]);
    expect(a).toEqual(b);
    expect(a[0].label).toBe("Chicago, Illinois, United States");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname).toBe("/v1/geocode/autocomplete");
    expect(url.searchParams.get("type")).toBe("city");
    expect(url.searchParams.get("format")).toBe("geojson");
    expect(consumeQuota).toHaveBeenCalledWith("geoapify", 2000);
    await suggestCities("chic");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("does not cache malformed provider results", async () => {
    fetchMock.mockImplementation(async () => Response.json({ results: [] }));
    await expect(suggestCities("Malformed")).rejects.toMatchObject({ code: "CITY_RESPONSE" });
    await expect(suggestCities("Malformed")).rejects.toMatchObject({ code: "CITY_RESPONSE" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("makes no service requests in demo mode", async () => {
    vi.stubEnv("APP_MODE", "demo");
    expect(await suggestCities("lis")).toEqual([{ id: "lisbon", label: "Lisbon, Portugal" }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
