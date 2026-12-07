"use client";
import { api, ApiError } from "./api";
import { transportModes, type Activity, type Location, type RouteResult } from "../domain/schema";
import type { CommuteEstimate, TransportMode } from "../domain/commute";

type Stop = Pick<Activity, "id" | "location">;
type Transfer = Pick<CommuteEstimate, "fromId" | "toId" | "mode">;
type Group = { activities: Stop[]; mode: TransportMode };

function validLocation(location: Location | null): location is Location {
  return Boolean(
    location &&
    Number.isFinite(location.lat) &&
    Number.isFinite(location.lng) &&
    Math.abs(location.lat) <= 90 &&
    Math.abs(location.lng) <= 180,
  );
}

function unavailable(): never {
  throw new ApiError(
    "A road route could not be calculated for every transfer. Local estimates are still available.",
    "ROUTE_UNAVAILABLE",
    502,
  );
}

function validateRoute(route: RouteResult, group: Group): RouteResult {
  if (
    !route ||
    !["live", "illustrative"].includes(route.status) ||
    !Array.isArray(route.path) ||
    route.path.length < 2 ||
    !route.path.every(validLocation) ||
    !Array.isArray(route.legs) ||
    route.legs.length !== group.activities.length - 1
  )
    unavailable();
  for (const [index, leg] of route.legs.entries()) {
    if (
      !leg ||
      leg.fromId !== group.activities[index].id ||
      leg.toId !== group.activities[index + 1].id ||
      !Number.isFinite(leg.minutes) ||
      leg.minutes < 0 ||
      !Number.isFinite(leg.meters) ||
      leg.meters < 0
    )
      unavailable();
  }
  return route;
}

// One request per contiguous transport mode; the server handles transit's individual legs.
export async function calculateCommuteRoute(
  activities: Stop[],
  commutes: Transfer[],
  signal: AbortSignal,
): Promise<RouteResult> {
  signal.throwIfAborted();
  if (activities.length < 2)
    return {
      path: [],
      legs: [],
      status: "unavailable",
      message: "At least two verified locations are needed to calculate a route.",
    };
  if (
    activities.length > 12 ||
    !activities.every(
      (activity) =>
        activity &&
        typeof activity.id === "string" &&
        activity.id.length > 0 &&
        validLocation(activity.location),
    ) ||
    new Set(activities.map((activity) => activity.id)).size !== activities.length ||
    commutes.length !== activities.length - 1 ||
    !commutes.every(
      (commute, index) =>
        commute &&
        commute.fromId === activities[index].id &&
        commute.toId === activities[index + 1].id &&
        transportModes.includes(commute.mode),
    )
  )
    throw new ApiError(
      "Verify the locations and transport choices for this day's transfers first.",
      "ROUTE_INPUT",
      400,
      {},
      false,
    );

  const routeStops = activities.map(({ id, location }) => ({
    id,
    location: { lat: location!.lat, lng: location!.lng },
  }));
  const groups: Group[] = [];
  for (const [index, commute] of commutes.entries()) {
    const previous = groups.at(-1);
    if (previous?.mode === commute.mode) previous.activities.push(routeStops[index + 1]);
    else
      groups.push({ activities: [routeStops[index], routeStops[index + 1]], mode: commute.mode });
  }

  const cancelled = new AbortController();
  const requestSignal = AbortSignal.any([signal, cancelled.signal]);
  const results: RouteResult[] = new Array(groups.length);
  let cursor = 0;
  try {
    await Promise.all(
      Array.from({ length: Math.min(2, groups.length) }, async () => {
        try {
          while (cursor < groups.length) {
            requestSignal.throwIfAborted();
            const index = cursor++;
            const group = groups[index];
            const result = await api<RouteResult>("routes", {
              method: "POST",
              body: group,
              signal: requestSignal,
              timeout: 45000,
            });
            requestSignal.throwIfAborted();
            results[index] = validateRoute(result, group);
          }
        } catch (error) {
          cancelled.abort();
          throw error;
        }
      }),
    );
  } catch (error) {
    cancelled.abort();
    throw error;
  }
  signal.throwIfAborted();
  const illustrative = results.some((result) => result.status === "illustrative");
  return {
    path: results.flatMap((result) => result.path),
    legs: results.flatMap((result) => result.legs),
    status: illustrative ? "illustrative" : "live",
    ...(illustrative ? { message: "Illustrative route · travel times are rough estimates" } : {}),
  };
}
