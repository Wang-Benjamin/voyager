import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { googleRoute } from "@/lib/server/google";
import { consumeQuota } from "@/lib/server/quotas";

vi.mock("@/lib/server/quotas", () => ({ consumeQuota: vi.fn() }));
const request = vi.fn<typeof fetch>();
const stops = [
  { id: "first", location: { lat: 38.5, lng: -120.2 } },
  { id: "second", location: { lat: 40.7, lng: -120.95 } },
  { id: "third", location: { lat: 43.252, lng: -126.453 } },
];
const encodedPolyline = "_p~iF~ps|U_ulLnnqC_mqNvxq`@";
const measurements = [
  { duration: "120s", distanceMeters: 1234 },
  { duration: "180.5s", distanceMeters: 2345 },
];
function response(legs = measurements) {
  return Response.json({ routes: [{ polyline: { encodedPolyline }, legs }] });
}

beforeEach(() => {
  request.mockReset();
  vi.mocked(consumeQuota).mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("fetch", request);
  vi.stubEnv("APP_MODE", "connected");
  vi.stubEnv("GOOGLE_MAPS_SERVER_API_KEY", "test-only-route-key");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Google route quota cancellation boundaries", () => {
  it("rejects an already-cancelled request before consuming quota or contacting Google", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(googleRoute(stops, "transit", true, controller.signal)).rejects.toHaveProperty(
      "name",
      "AbortError",
    );
    expect(consumeQuota).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("does not start a provider request when cancellation arrives while quota is pending", async () => {
    let finishQuota!: () => void;
    vi.mocked(consumeQuota).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishQuota = resolve;
      }),
    );
    const controller = new AbortController();
    const pending = googleRoute(stops, "transit", true, controller.signal);
    expect(consumeQuota).toHaveBeenCalledOnce();
    controller.abort();
    finishQuota();
    await expect(pending).rejects.toHaveProperty("name", "AbortError");
    expect(consumeQuota).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  });

  it("never reserves the next transit leg after cancellation during completion of the first leg", async () => {
    const controller = new AbortController();
    request.mockResolvedValue(response(measurements.slice(0, 1)));
    const parseFloat = Number.parseFloat;
    vi.spyOn(Number, "parseFloat").mockImplementationOnce((value) => {
      // Complete the first leg's duration conversion, then cancel before the next loop iteration.
      const parsed = parseFloat(value);
      controller.abort();
      return parsed;
    });
    await expect(googleRoute(stops, "transit", true, controller.signal)).rejects.toHaveProperty(
      "name",
      "AbortError",
    );
    expect(request).toHaveBeenCalledOnce();
    expect(consumeQuota).toHaveBeenCalledOnce();
    const body = JSON.parse(String(request.mock.calls[0][1]?.body));
    expect(body.travelMode).toBe("TRANSIT");
    expect(body).not.toHaveProperty("intermediates");
  });

  it("keeps a successful uniform-mode group as one Google request with all ordered measurements", async () => {
    request.mockResolvedValue(response());
    const route = await googleRoute(stops, "walk", true, new AbortController().signal);
    expect(route).toEqual({
      status: "live",
      path: stops.map((stop) => stop.location),
      legs: [
        { fromId: "first", toId: "second", minutes: 2, meters: 1234 },
        { fromId: "second", toId: "third", minutes: 4, meters: 2345 },
      ],
    });
    expect(consumeQuota).toHaveBeenCalledExactlyOnceWith("google_routes", 7000, "month");
    expect(request).toHaveBeenCalledOnce();
    const body = JSON.parse(String(request.mock.calls[0][1]?.body));
    expect(body.travelMode).toBe("WALK");
    expect(body.intermediates).toHaveLength(1);
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(false);
  });

  it("keeps missing strict measurements unavailable", async () => {
    request.mockResolvedValue(
      Response.json({ routes: [{ polyline: { encodedPolyline }, legs: [{ duration: "120s" }] }] }),
    );
    expect(await googleRoute(stops.slice(0, 2), "walk", true)).toMatchObject({
      status: "unavailable",
      legs: [],
      path: [],
    });
    expect(request).toHaveBeenCalledOnce();
    expect(consumeQuota).toHaveBeenCalledOnce();
  });

  it("returns an illustrative demo route without quota or provider requests", async () => {
    vi.stubEnv("APP_MODE", "demo");
    expect(await googleRoute(stops, "transit", true)).toMatchObject({
      status: "illustrative",
      legs: expect.any(Array),
    });
    expect(request).not.toHaveBeenCalled();
    expect(consumeQuota).not.toHaveBeenCalled();
  });
});
