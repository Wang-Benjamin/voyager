"use client";
import { AlertTriangle, ArrowRight, Bike, Car, Footprints, TramFront } from "lucide-react";
import { estimateCommute, type CommuteEstimate } from "@/lib/domain/commute";
import { clock, durationLabel, minutes } from "@/lib/domain/itinerary";
import type { Activity, TripInput } from "@/lib/domain/schema";
import { AppSelect } from "./ui";

type Mode = TripInput["transport"];
type Props = {
  from: Activity;
  to: Activity;
  mode: Mode;
  editable: boolean;
  busy: boolean;
  onModeChange: (mode: Mode) => void;
  estimate?: CommuteEstimate;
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

export function CommuteRow({
  from,
  to,
  mode,
  editable,
  busy,
  onModeChange,
  estimate: supplied,
}: Props) {
  const estimate = supplied ?? estimateCommute(from, to, mode);
  const Icon = icons[mode];
  const available = minutes(to.startTime) - (minutes(from.startTime) + from.duration);
  const arrival =
    estimate.minutes === null
      ? null
      : minutes(from.startTime) + from.duration + estimate.minutes + estimate.bufferMinutes;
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
        {estimate.meters === null || estimate.minutes === null ? (
          <span>Travel estimate unavailable. Verify both locations.</span>
        ) : (
          <span>
            {estimate.source === "google" ? "Google Maps route estimate" : "Estimated"}{" "}
            {estimate.meters < 1000
              ? `${Math.round(estimate.meters)} m`
              : `${(estimate.meters / 1000).toFixed(1)} km`}
            {" · "}
            {durationLabel(estimate.minutes)} travel
          </span>
        )}
        <span className="commute-buffer">+ {estimate.bufferMinutes} min buffer</span>
      </div>
      {mode === "transit" && estimate.source === "google" ? (
        <p className="commute-note">
          Google Maps transit estimate; departure time is not matched to your trip date.
        </p>
      ) : estimate.rough ? (
        <p className="commute-note">
          Rough public transit estimate; actual timetables and live traffic are not included.
        </p>
      ) : mode === "drive" ? (
        <p className="commute-note">
          {estimate.source === "google"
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
