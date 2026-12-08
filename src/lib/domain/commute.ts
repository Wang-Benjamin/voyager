import type { Activity, TripInput } from "./schema";

export type TransportMode = TripInput["transport"];
export type TransferMode = { fromId: string; toId: string; mode: TransportMode };
type TransferDay = {
  activities: readonly Pick<Activity, "id">[];
  transport?: TransportMode;
  transferModes?: TransferMode[];
};
type CommuteStop = Pick<Activity, "id" | "location">;

export type CommuteEstimate = {
  fromId: string;
  toId: string;
  mode: TransportMode;
  meters: number | null;
  minutes: number | null;
  source: "estimated" | "google";
  rough: boolean;
  bufferMinutes: number;
};

// Local planning heuristics, not road routing, traffic or public-transport schedules.
export const COMMUTE_HEURISTICS = {
  roadFactor: { walk: 1.3, bicycle: 1.3, drive: 1.4, transit: 1.4 },
  metersPerMinute: { walk: 75, bicycle: 200, drive: 400, transit: 300 },
  accessMinutes: { walk: 0, bicycle: 0, drive: 8, transit: 12 },
  bufferMinutes: 5,
} as const;

function adjacent(day: TransferDay, fromId: string, toId: string) {
  return (
    fromId !== toId &&
    day.activities.some(
      (activity, index) => activity.id === fromId && day.activities[index + 1]?.id === toId,
    )
  );
}

export function pruneTransferModes<T extends TransferDay>(day: T): T {
  if (day.transferModes === undefined) return day;
  const selected = new Map<string, TransferMode>();
  for (const preference of day.transferModes) {
    if (adjacent(day, preference.fromId, preference.toId))
      selected.set(JSON.stringify([preference.fromId, preference.toId]), preference);
  }
  const transferModes = day.activities.slice(0, -1).flatMap((activity, index) => {
    const preference = selected.get(JSON.stringify([activity.id, day.activities[index + 1].id]));
    return preference ? [preference] : [];
  });
  return { ...day, transferModes };
}

export function transferModeFor(
  day: TransferDay,
  fromId: string,
  toId: string,
  defaultMode: TransportMode,
): TransportMode {
  const fallback = day.transport ?? defaultMode;
  if (!adjacent(day, fromId, toId)) return fallback;
  return (
    day.transferModes?.findLast(
      (preference) => preference.fromId === fromId && preference.toId === toId,
    )?.mode ?? fallback
  );
}

export function setTransferMode<T extends TransferDay>(
  day: T,
  fromId: string,
  toId: string,
  mode: TransportMode,
): T {
  const clean = pruneTransferModes(day);
  if (!adjacent(clean, fromId, toId)) return clean;
  return pruneTransferModes({
    ...clean,
    transferModes: [
      ...(clean.transferModes ?? []).filter(
        (preference) => preference.fromId !== fromId || preference.toId !== toId,
      ),
      { fromId, toId, mode },
    ],
  });
}

function validLocation(
  location: Activity["location"],
): location is NonNullable<Activity["location"]> {
  return Boolean(
    location &&
    Number.isFinite(location.lat) &&
    Number.isFinite(location.lng) &&
    Math.abs(location.lat) <= 90 &&
    Math.abs(location.lng) <= 180,
  );
}

export function estimateCommute(
  from: CommuteStop,
  to: CommuteStop,
  mode: TransportMode,
): CommuteEstimate {
  const result: CommuteEstimate = {
    fromId: from.id,
    toId: to.id,
    mode,
    meters: null,
    minutes: null,
    source: "estimated",
    rough: mode === "transit",
    bufferMinutes: COMMUTE_HEURISTICS.bufferMinutes,
  };
  if (!validLocation(from.location) || !validLocation(to.location)) return result;
  const rad = Math.PI / 180;
  const deltaLat = (to.location.lat - from.location.lat) * rad;
  const deltaLng = (to.location.lng - from.location.lng) * rad;
  const arc =
    Math.sin(deltaLat / 2) ** 2 +
    Math.cos(from.location.lat * rad) *
      Math.cos(to.location.lat * rad) *
      Math.sin(deltaLng / 2) ** 2;
  const clamped = Math.max(0, Math.min(1, arc));
  const directMeters = 6371000 * 2 * Math.atan2(Math.sqrt(clamped), Math.sqrt(1 - clamped));
  const modeledMeters = directMeters * COMMUTE_HEURISTICS.roadFactor[mode];
  return {
    ...result,
    meters: Math.round(modeledMeters),
    minutes:
      directMeters === 0
        ? 0
        : Math.ceil(modeledMeters / COMMUTE_HEURISTICS.metersPerMinute[mode]) +
          COMMUTE_HEURISTICS.accessMinutes[mode],
  };
}

export function dayCommutes(
  day: Omit<TransferDay, "activities"> & { activities: readonly CommuteStop[] },
  defaultMode: TransportMode,
): CommuteEstimate[] {
  return day.activities.slice(0, -1).map((from, index) => {
    const to = day.activities[index + 1];
    return estimateCommute(from, to, transferModeFor(day, from.id, to.id, defaultMode));
  });
}

export function commuteSignature(
  activities: readonly CommuteStop[],
  modes: readonly TransportMode[],
): string {
  return JSON.stringify({
    activities: activities.map(({ id, location }) => ({
      id,
      location: location ? { lat: location.lat, lng: location.lng } : null,
    })),
    modes,
  });
}
