"use client";
import { AlertTriangle, ArrowRight, Bike, Car, Footprints, TramFront } from "lucide-react";
import { COMMUTE_HEURISTICS, estimateCommute, type CommuteEstimate } from "@/lib/domain/commute";
import { clock, durationLabel, minutes } from "@/lib/domain/itinerary";
import type { RouteState } from "@/lib/client/route-state";
import type { Activity, TripInput } from "@/lib/domain/schema";
import { AppSelect, Spinner } from "./ui";

type Mode = TripInput["transport"];
type Props = {
  from: Activity;
  to: Activity;
  mode: Mode;
  editable: boolean;
  busy: boolean;
  onModeChange: (mode: Mode) => void;
  estimate?: CommuteEstimate;
  routeState?: RouteState;
};

const options: { value: Mode; label: string }[] = [
  { value: "walk", label: "Walk" },
  { value: "transit", label: "Public transit" },
  { value: "bicycle", label: "Bicycle" },
  { value: "drive", label: "Drive" },
];
const icons = { walk: Footprints, transit: TramFront, bicycle: Bike, drive: Car };

function arrivalLabel(value: number) {
  const days = Math.floor(value / 1440);
  const time = clock(value % 1440);
  return days === 0 ? time : `${time} (+${days} ${days === 1 ? "day" : "days"})`;
}

function measuredCommute(
  estimate: CommuteEstimate | null,
): estimate is CommuteEstimate & { meters: number; minutes: number } {
  return Boolean(
    estimate &&
    estimate.meters !== null &&
    estimate.minutes !== null &&
    Number.isFinite(estimate.meters) &&
    Number.isFinite(estimate.minutes) &&
    estimate.meters >= 0 &&
    estimate.minutes >= 0,
  );
}

export function CommuteRow({
  from,
  to,
  mode,
  editable,
  busy,
  onModeChange,
  estimate: supplied,
  routeState,
}: Props) {
  const status = routeState?.status ?? "local";
  const google =
    supplied?.source === "google" &&
    supplied.fromId === from.id &&
    supplied.toId === to.id &&
    supplied.mode === mode
      ? supplied
      : null;
  const estimate =
    status === "local"
      ? (supplied ?? estimateCommute(from, to, mode))
      : status === "ready"
        ? google
        : null;
  const measured = measuredCommute(estimate) ? estimate : null;
  const bufferMinutes = estimate?.bufferMinutes ?? COMMUTE_HEURISTICS.bufferMinutes;
  const showNotes = status === "local" || (status === "ready" && Boolean(measured));
  const Icon = icons[mode];
  const available = minutes(to.startTime) - (minutes(from.startTime) + from.duration);
  const arrival = measured
    ? minutes(from.startTime) + from.duration + measured.minutes + bufferMinutes
    : null;
  const tight = arrival !== null && arrival > minutes(to.startTime);

  return (
    <div className="commute-row" role="group" aria-label={`Travel from ${from.name} to ${to.name}`}>
      <div className="commute-heading">
        <span className="commute-destination">
          <Icon size={16} aria-hidden="true" />
          <ArrowRight size={14} aria-hidden="true" />
          <span>To {to.name}</span>
        </span>
        {editable ? (
          <AppSelect
            value={mode}
            onChange={(value) => onModeChange(value as Mode)}
            options={options}
            label={`Transport from ${from.name} to ${to.name}`}
            disabled={busy}
          />
        ) : (
          <span className="commute-mode">
            {options.find((option) => option.value === mode)?.label}
          </span>
        )}
      </div>
      <div className="commute-metrics">
        {status === "loading" ? (
          <span>
            <Spinner label="Calculating Google Maps travel time" />
            Calculating Google Maps travel time…
          </span>
        ) : status === "error" ? (
          <span>Google Maps travel time unavailable.</span>
        ) : status === "unavailable" ? (
          <span>Google Maps travel time unavailable. Verify both locations.</span>
        ) : !measured ? (
          <span>
            {status === "local"
              ? "Travel estimate unavailable. Verify both locations."
              : "Google Maps travel time unavailable."}
          </span>
        ) : (
          <span>
            {measured.source === "google" ? "Google Maps route estimate" : "Estimated"}{" "}
            {measured.meters < 1000
              ? `${Math.round(measured.meters)} m`
              : `${(measured.meters / 1000).toFixed(1)} km`}
            {" · "}
            {durationLabel(measured.minutes)} travel
          </span>
        )}
        <span className="commute-buffer">+ {bufferMinutes} min buffer</span>
      </div>
      {(status === "error" || status === "unavailable" || (status === "ready" && !measured)) &&
      routeState?.message ? (
        <p className="commute-note">{routeState.message}</p>
      ) : null}
      {showNotes && mode === "transit" && estimate?.source === "google" ? (
        <p className="commute-note">
          Google Maps transit estimate; departure time is not matched to your trip date.
        </p>
      ) : showNotes && estimate?.rough ? (
        <p className="commute-note">
          Rough public transit estimate; actual timetables and live traffic are not included.
        </p>
      ) : showNotes && mode === "drive" ? (
        <p className="commute-note">
          {estimate?.source === "google"
            ? "Google Maps driving estimate excludes live traffic."
            : "Driving estimate includes parking time, without live traffic."}
        </p>
      ) : null}
      {tight ? (
        <p className="commute-warning">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>
            Tight connection: earliest estimated arrival {arrivalLabel(arrival)} including the
            buffer;{" "}
            {available >= 0
              ? `${durationLabel(available)} available between visits.`
              : `visits overlap by ${durationLabel(-available)}.`}
          </span>
        </p>
      ) : null}
    </div>
  );
}
