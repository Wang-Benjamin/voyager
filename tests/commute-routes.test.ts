import { beforeEach, describe, expect, it, vi } from "vitest";
import { calculateCommuteRoute } from "@/lib/client/commute-routes";
import { api } from "@/lib/client/api";
import type { Activity, RouteResult } from "@/lib/domain/schema";
import type { CommuteEstimate, TransportMode } from "@/lib/domain/commute";

vi.mock("@/lib/client/api", async (original) => ({
  ...(await original<typeof import("@/lib/client/api")>()),
  api: vi.fn(),
}));

const request = vi.mocked(api);
type Stop = Pick<Activity, "id" | "location">;
type Transfer = Pick<CommuteEstimate, "fromId" | "toId" | "mode">;
const stops: Stop[] = Array.from({ length: 6 }, (_, index) => ({
  id: `stop_${index}`,
  location: { lat: 40 + index / 100, lng: -74 },
}));
const transfers = (modes: TransportMode[]): Transfer[] =>
  modes.map((mode, index) => ({ fromId: stops[index].id, toId: stops[index + 1].id, mode }));
function result(activities: Stop[], status: "live" | "illustrative" = "live"): RouteResult {
  return {
    path: activities.map((stop) => stop.location!),
    legs: activities.slice(0, -1).map((stop, index) => ({
      fromId: stop.id,
      toId: activities[index + 1].id,
      minutes: 10 + index,
      meters: 1000 + index,
    })),
    status,
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  request.mockReset();
});

describe("explicit per-transfer road route calculation", () => {
  it("requests an entire uniform-mode day once", async () => {
    request.mockResolvedValue(result(stops));
    const route = await calculateCommuteRoute(
      stops,
      transfers(Array(5).fill("walk")),
      new AbortController().signal,
    );
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]).toEqual([
      "routes",
      expect.objectContaining({
        method: "POST",
        body: { activities: stops, mode: "walk" },
        timeout: 45000,
      }),
    ]);
    expect(route).toEqual(result(stops));
  });

  it("sends only endpoint identity and coordinates even when passed full activity objects", async () => {
    const activities = stops
      .slice(0, 2)
      .map((stop) => ({ ...stop, name: "A place", duration: 60 }));
    request.mockResolvedValue(result(activities));
    await calculateCommuteRoute(activities, transfers(["walk"]), new AbortController().signal);
    expect(request.mock.calls[0][1]!.body).toEqual({ activities: stops.slice(0, 2), mode: "walk" });
  });

  it("groups only consecutive equal modes and preserves leg order despite response order", async () => {
    const first = deferred<RouteResult>();
    request.mockImplementation(async (_path, options) => {
      const group = options!.body as { activities: Stop[]; mode: TransportMode };
      return group.mode === "walk" ? first.promise : result(group.activities);
    });
    const pending = calculateCommuteRoute(
      stops.slice(0, 5),
      transfers(["walk", "walk", "drive", "walk"]),
      new AbortController().signal,
    );
    expect(request).toHaveBeenCalledTimes(2);
    const bodies = request.mock.calls.map((call) => call[1]!.body);
    expect(bodies).toEqual([
      { activities: stops.slice(0, 3), mode: "walk" },
      { activities: stops.slice(2, 4), mode: "drive" },
    ]);
    // Use a separate response for the final walking group.
    request.mockImplementation(async (_path, options) =>
      result((options!.body as { activities: Stop[] }).activities),
    );
    first.resolve(result(stops.slice(0, 3)));
    const route = await pending;
    expect(request).toHaveBeenCalledTimes(3);
    expect(route.legs.map((leg) => [leg.fromId, leg.toId])).toEqual(
      transfers(["walk", "walk", "drive", "walk"]).map((leg) => [leg.fromId, leg.toId]),
    );
    expect(request.mock.calls[2][1]!.body).toEqual({ activities: stops.slice(3, 5), mode: "walk" });
  });

  it("runs at most two transport groups concurrently", async () => {
    const jobs = Array.from({ length: 5 }, () => deferred<RouteResult>());
    let next = 0;
    request.mockImplementation(() => jobs[next++].promise);
    const pending = calculateCommuteRoute(
      stops,
      transfers(["walk", "drive", "transit", "bicycle", "walk"]),
      new AbortController().signal,
    );
    expect(request).toHaveBeenCalledTimes(2);
    jobs[1].resolve(result(stops.slice(1, 3)));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    jobs[0].resolve(result(stops.slice(0, 2)));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
    jobs[2].resolve(result(stops.slice(2, 4)));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(5));
    jobs[3].resolve(result(stops.slice(3, 5)));
    jobs[4].resolve(result(stops.slice(4, 6)));
    expect((await pending).legs).toHaveLength(5);
  });

  it("keeps demo responses explicitly illustrative", async () => {
    request.mockResolvedValue(result(stops.slice(0, 2), "illustrative"));
    expect(
      await calculateCommuteRoute(
        stops.slice(0, 2),
        transfers(["walk"]),
        new AbortController().signal,
      ),
    ).toMatchObject({
      status: "illustrative",
      message: expect.stringContaining("rough estimates"),
    });
  });

  it.each([
    { status: "unavailable", path: [], legs: [] },
    { ...result(stops.slice(0, 2)), legs: [] },
    { ...result(stops.slice(0, 2)), path: [{ lat: NaN, lng: 0 }] },
    ...[NaN, Infinity, -1, undefined].map((minutes) => ({
      ...result(stops.slice(0, 2)),
      legs: [{ fromId: "stop_0", toId: "stop_1", minutes, meters: 1000 }],
    })),
    ...[NaN, Infinity, -1, undefined].map((meters) => ({
      ...result(stops.slice(0, 2)),
      legs: [{ fromId: "stop_0", toId: "stop_1", minutes: 10, meters }],
    })),
    {
      ...result(stops.slice(0, 2)),
      legs: [{ fromId: "other", toId: "stop_1", minutes: 10, meters: 1000 }],
    },
  ])(
    "rejects incomplete or invalid provider metrics instead of inventing a route: %j",
    async (value) => {
      request.mockResolvedValue(value);
      await expect(
        calculateCommuteRoute(stops.slice(0, 2), transfers(["walk"]), new AbortController().signal),
      ).rejects.toMatchObject({ code: "ROUTE_UNAVAILABLE" });
    },
  );

  it.each([
    { activities: [stops[0], { ...stops[1], location: null }], commutes: transfers(["walk"]) },
    { activities: stops.slice(0, 2), commutes: [] },
    {
      activities: stops.slice(0, 2),
      commutes: [{ fromId: "stop_1", toId: "stop_0", mode: "walk" }],
    },
    {
      activities: stops.slice(0, 2),
      commutes: [{ fromId: "stop_0", toId: "stop_1", mode: "flight" }],
    },
  ])(
    "rejects invalid input without calling the route service",
    async ({ activities, commutes }) => {
      await expect(
        calculateCommuteRoute(activities, commutes as Transfer[], new AbortController().signal),
      ).rejects.toMatchObject({ code: "ROUTE_INPUT" });
      expect(request).not.toHaveBeenCalled();
    },
  );

  it("returns unavailable for fewer than two stops without making requests", async () => {
    expect(
      await calculateCommuteRoute(stops.slice(0, 1), [], new AbortController().signal),
    ).toMatchObject({ status: "unavailable", legs: [] });
    expect(request).not.toHaveBeenCalled();
  });

  it("aborts active groups and never starts queued groups after cancellation", async () => {
    const controller = new AbortController();
    const jobs = [deferred<RouteResult>(), deferred<RouteResult>()];
    let index = 0;
    request.mockImplementation(() => jobs[index++].promise);
    const pending = calculateCommuteRoute(
      stops,
      transfers(["walk", "drive", "transit", "walk", "drive"]),
      controller.signal,
    );
    const assertion = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    expect(request.mock.calls.every((call) => call[1]!.signal!.aborted)).toBe(true);
    jobs[0].resolve(result(stops.slice(0, 2)));
    jobs[1].resolve(result(stops.slice(1, 3)));
    await assertion;
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not start another group when an invalid response and a success settle together", async () => {
    request
      .mockResolvedValueOnce({ status: "unavailable", legs: [], path: [] })
      .mockResolvedValueOnce(result(stops.slice(1, 3)));
    await expect(
      calculateCommuteRoute(
        stops,
        transfers(["walk", "drive", "transit", "walk", "drive"]),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "ROUTE_UNAVAILABLE" });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("stops queued groups when any calculated group is invalid", async () => {
    const second = deferred<RouteResult>();
    request
      .mockResolvedValueOnce({ status: "unavailable", legs: [], path: [] })
      .mockImplementationOnce(() => second.promise);
    const pending = calculateCommuteRoute(
      stops,
      transfers(["walk", "drive", "transit", "walk", "drive"]),
      new AbortController().signal,
    );
    await expect(pending).rejects.toMatchObject({ code: "ROUTE_UNAVAILABLE" });
    expect(request.mock.calls[1][1]!.signal!.aborted).toBe(true);
    second.resolve(result(stops.slice(1, 3)));
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(2);
  });
});
