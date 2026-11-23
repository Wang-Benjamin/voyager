import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { suggestCities } from "@/lib/server/cities";
import { consumeQuota } from "@/lib/server/quotas";
vi.mock("@/lib/server/quotas", () => ({ consumeQuota: vi.fn() }));
const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  vi.stubEnv("APP_MODE", "connected");
  vi.stubEnv("GOOGLE_MAPS_SERVER_API_KEY", "test-placeholder-only");
  vi.stubEnv("GEOAPIFY_API_KEY", "test-placeholder-only");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe("Google-first city autocomplete", () => {
  it("coalesces concurrent city searches without keeping a stale Google result cache", async () => {
    fetchMock.mockImplementation(async () =>
      Response.json({
        suggestions: [
          { placePrediction: { placeId: "chicago", text: { text: "Chicago, IL, USA" } } },
        ],
      }),
    );
    const [a, b] = await Promise.all([suggestCities("Chic"), suggestCities("Chic")]);
    expect(a).toEqual(b);
    expect(a[0]).toEqual({ id: "chicago", label: "Chicago, IL, USA", provider: "google" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    expect(body.includedPrimaryTypes).toEqual(["(cities)"]);
    expect(consumeQuota).toHaveBeenCalledWith("google_autocomplete", 1000, "month");
    await suggestCities("Chic");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("uses Geoapify on a temporary Google error and tries Google again on the next search", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ error: { code: 503 } }, { status: 503 }))
      .mockResolvedValueOnce(
        Response.json({
          features: [{ properties: { place_id: "paris", city: "Paris", country: "France" } }],
        }),
      )
      .mockResolvedValueOnce(Response.json({ suggestions: [] }));
    expect((await suggestCities("Pari"))[0].provider).toBe("geoapify");
    expect(await suggestCities("Pari")).toEqual([]);
    expect(String(fetchMock.mock.calls[1][0])).toContain("api.geoapify.com");
    expect(String(fetchMock.mock.calls[2][0])).toContain("places.googleapis.com");
  });
  it("does not hide Google setup errors or substitute Geoapify for an empty result", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ suggestions: [] }));
    expect(await suggestCities("Empty")).toEqual([]);
    fetchMock.mockResolvedValueOnce(Response.json({ error: { code: 403 } }, { status: 403 }));
    await expect(suggestCities("Denied")).rejects.toMatchObject({ code: "PROVIDER_SETUP" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("makes no service requests in demo mode", async () => {
    vi.stubEnv("APP_MODE", "demo");
    expect(await suggestCities("lis")).toEqual([{ id: "lisbon", label: "Lisbon, Portugal" }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
