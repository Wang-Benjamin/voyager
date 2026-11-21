"use client";
import { Check, Coffee, Landmark, MapPin, Trees } from "lucide-react";
import { planningStages, type PlanningStage, type PlanningPreview } from "@/lib/domain/planning";
import { Button } from "./ui";

const stages = {
  finding_places: {
    title: "Finding your stops",
    detail: "Looking for places that fit your interests",
  },
  planning_days: {
    title: "Connecting the dots",
    detail: "Making time for sights, meals, and a little wandering",
  },
  checking_plan: {
    title: "One last look",
    detail: "Checking your dates, stops, and daily schedule",
  },
};
export function GenerationProgress({
  stage,
  destination,
  previews = [],
  dayCount,
  onCancel,
}: {
  stage: PlanningStage;
  destination: string;
  previews?: PlanningPreview[];
  dayCount?: number;
  onCancel?: () => void;
}) {
  const current = planningStages.indexOf(stage);
  return (
    <section className="generation-progress" aria-label="Itinerary generation progress">
      <div className="generation-journey" aria-hidden="true">
        <svg viewBox="0 0 360 160" fill="none">
          <path
            d="M28 104C90 104 64 40 132 40S198 120 256 104 300 48 332 48"
            stroke="currentColor"
            strokeWidth="2"
            strokeDasharray="4 6"
          />
          <g className="journey-traveler">
            <circle r="10" fill="var(--primary)" />
            <circle r="3" fill="white" />
          </g>
        </svg>
        <span className="journey-stop journey-coffee">
          <Coffee size={24} />
        </span>
        <span className="journey-stop journey-museum">
          <Landmark size={24} />
        </span>
        <span className="journey-stop journey-park">
          <Trees size={24} />
        </span>
      </div>
      <div className="generation-progress-copy">
        <p className="generation-destination">
          <MapPin size={16} />
          {destination}
        </p>
        <h2>Good trips take a little plotting</h2>
        <div role="status" aria-live="polite" aria-atomic="true">
          <h3>{stages[stage].title}</h3>
          <p>
            {previews.length
              ? `${previews.length} of ${dayCount} days ready to preview`
              : stages[stage].detail}
          </p>
        </div>
        <ol className="generation-stages">
          {planningStages.map((item, index) => (
            <li
              key={item}
              className={index === current ? "current" : index < current ? "complete" : ""}
              aria-current={index === current ? "step" : undefined}
            >
              <span>{index < current ? <Check size={14} /> : index + 1}</span>
              {stages[item].title}
            </li>
          ))}
        </ol>
        {previews.length ? (
          <section className="generation-preview" aria-label="Itinerary preview">
            <p>Draft preview · final checks still to come</p>
            <ol tabIndex={0} aria-label="Preview days">
              {previews.map((day, index) => (
                <li key={day.date}>
                  <h4>
                    Day {index + 1} · {day.title}
                  </h4>
                  <p>{day.stops.map((stop) => stop.name).join(" · ")}</p>
                </li>
              ))}
            </ol>
          </section>
        ) : null}
        {onCancel ? (
          <Button variant="ghost" className="generation-cancel" onClick={onCancel}>
            Stop planning
          </Button>
        ) : null}
      </div>
    </section>
  );
}
