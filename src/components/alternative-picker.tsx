"use client";
import { useId, useMemo, useRef, useState } from "react";
import { ArrowRight, ExternalLink } from "lucide-react";
import { alternativeKey, previewAlternative } from "@/lib/domain/alternative-selection";
import {
  activityCostLabel,
  activityCostRange,
  activityPriceSource,
  durationLabel,
  money,
  moneyRange,
  totals,
} from "@/lib/domain/itinerary";
import { needsGooglePlaceRefresh } from "@/lib/domain/place-storage";
import type { Activity, ActivityAlternative, Itinerary } from "@/lib/domain/schema";
import { Button, ErrorNotice, Modal } from "./ui";
import { PlacePhoto } from "./place-photo";
import { OfficialTicketPrice } from "./official-ticket-price";

type Props = {
  trip: Itinerary;
  dayId: string;
  activityId: string;
  busy: boolean;
  error?: string;
  onClose: () => void;
  onAccept: (selectedKey: string) => Promise<void>;
};

function samePlace(
  left: Pick<Activity, "placeId" | "googlePlaceId">,
  right: Pick<Activity, "placeId" | "googlePlaceId">,
) {
  return Boolean(
    (left.googlePlaceId && left.googlePlaceId === right.googlePlaceId) ||
    (left.placeId && left.placeId === right.placeId),
  );
}

function displayName(place: Pick<Activity, "name" | "sources">, index?: number) {
  if (!needsGooglePlaceRefresh(place)) return place.name;
  return index === undefined ? "Saved current place" : `Saved alternative ${index + 1}`;
}

function mapsLink(place: ActivityAlternative, destination: string) {
  const url = new URL("https://www.google.com/maps/search/");
  url.searchParams.set("api", "1");
  url.searchParams.set(
    "query",
    needsGooglePlaceRefresh(place) ? "Saved place" : `${place.name}, ${destination}`,
  );
  if (place.googlePlaceId) url.searchParams.set("query_place_id", place.googlePlaceId);
  return url.toString();
}

function costChange(before: Activity, after: Activity, trip: Itinerary, visitDate?: string) {
  const previous = activityCostRange(before, trip.input.travelers, trip.input.currency, visitDate);
  const next = activityCostRange(after, trip.input.travelers, trip.input.currency, visitDate);
  if (
    !previous ||
    !next ||
    previous.currency !== next.currency ||
    previous.max === null ||
    next.max === null
  )
    return "Compare the known price ranges above; some costs are unavailable.";
  const min = next.min - previous.max;
  const max = next.max - previous.min;
  const signed = (value: number) =>
    value > 0 ? `+${money(value, previous.currency)}` : money(value, previous.currency);
  if (min === 0 && max === 0) return "No change";
  return min === max ? signed(min) : `${signed(min)} to ${signed(max)}`;
}

export function AlternativePicker({
  trip,
  dayId,
  activityId,
  busy,
  error,
  onClose,
  onAccept,
}: Props) {
  const [selectedKey, setSelectedKey] = useState("");
  const [accepting, setAccepting] = useState(false);
  const [acceptError, setAcceptError] = useState("");
  const applying = useRef(false);
  const controlId = useId();
  const locked = busy || accepting;
  const day = trip.days.find((item) => item.id === dayId);
  const current = day?.activities.find((item) => item.id === activityId);
  const alternatives = current?.alternatives ?? [];
  const plannedPlaces = trip.days.flatMap((item) => item.activities);
  const decision = useMemo(() => {
    if (!selectedKey) return { proposal: null, error: "" };
    try {
      return { proposal: previewAlternative(trip, dayId, activityId, selectedKey), error: "" };
    } catch (failure) {
      return {
        proposal: null,
        error:
          failure instanceof Error ? failure.message : "This replacement could not be previewed.",
      };
    }
  }, [trip, dayId, activityId, selectedKey]);
  const proposedDay = decision.proposal?.days.find((item) => item.id === dayId);
  const proposed = proposedDay?.activities.find((item) => item.id === activityId);
  const beforeBudget = totals(trip);
  const afterBudget = decision.proposal ? totals(decision.proposal) : null;
  const changedTimes =
    proposedDay?.activities.flatMap((place) => {
      const previous = day?.activities.find((item) => item.id === place.id);
      return previous && previous.startTime !== place.startTime
        ? [
            {
              id: place.id,
              name: displayName(place),
              before: previous.startTime,
              after: place.startTime,
            },
          ]
        : [];
    }) ?? [];

  function close() {
    if (!locked) onClose();
  }
  async function accept() {
    if (locked || applying.current || !selectedKey || !decision.proposal || decision.error) return;
    applying.current = true;
    setAccepting(true);
    setAcceptError("");
    try {
      await onAccept(selectedKey);
    } catch (failure) {
      setAcceptError(
        failure instanceof Error
          ? failure.message
          : "The replacement could not be saved. Please try again.",
      );
    } finally {
      applying.current = false;
      setAccepting(false);
    }
  }

  return (
    <Modal
      title="Choose an alternative"
      description="Choose one saved option and review its cost and visit times before applying it."
      onClose={close}
      busy={locked}
    >
      <div className="alternative-picker">
        {error || acceptError ? <ErrorNotice message={error || acceptError} /> : null}
        {current ? (
          <div className="alternative-picker-current">
            <span className="field-hint">Current stop</span>
            <strong>{displayName(current)}</strong>
            <span>
              {activityCostLabel(current, trip.input.travelers, trip.input.currency, day?.date)}
            </span>
            <span className="field-hint">
              {current.startTime} · {durationLabel(current.duration)} planned visit
            </span>
          </div>
        ) : (
          <ErrorNotice message="This stop is no longer in the current itinerary. Close this window and choose a current activity." />
        )}
        {alternatives.length ? (
          <fieldset className="alternative-picker-fieldset" disabled={locked}>
            <legend>Saved alternatives</legend>
            <ul className="alternative-picker-options">
              {alternatives.map((alternative, index) => {
                const key = alternativeKey(alternative);
                const name = displayName(alternative, index);
                const unavailable =
                  current && samePlace(current, alternative)
                    ? "This is the current place."
                    : plannedPlaces.some((place) => samePlace(place, alternative))
                      ? "This place is already planned elsewhere in your itinerary."
                      : "";
                const selected = selectedKey === key;
                const id = `${controlId}-${index}`;
                return (
                  <li key={key} className={`alternative-pick-option ${selected ? "selected" : ""}`}>
                    <div className="alternative-pick-overview">
                      <div className="alternative-pick-copy">
                        <label htmlFor={id} className="alternative-pick-label">
                          <input
                            id={id}
                            type="radio"
                            name={controlId}
                            value={key}
                            aria-label={name}
                            aria-describedby={`${id}-price ${id}-reason${unavailable ? ` ${id}-unavailable` : ""}${selected && decision.error ? ` ${controlId}-selection-error` : ""}`}
                            checked={selected}
                            disabled={locked || Boolean(unavailable)}
                            onChange={() => {
                              if (locked || unavailable) return;
                              setSelectedKey(key);
                              setAcceptError("");
                            }}
                          />
                          <span className="alternative-pick-summary">
                            <strong>{name}</strong>
                            <span id={`${id}-price`}>
                              {activityCostLabel(
                                alternative,
                                trip.input.travelers,
                                trip.input.currency,
                                day?.date,
                              )}
                            </span>
                          </span>
                        </label>
                        <p id={`${id}-reason`} className="alternative-reason">
                          {alternative.recommendationReason}
                        </p>
                      </div>
                      <div className="alternative-pick-photo">
                        <PlacePhoto placeId={alternative.googlePlaceId} name={name} />
                      </div>
                    </div>
                    {needsGooglePlaceRefresh(alternative) ? (
                      <p className="field-hint">
                        Saved Google Maps reference; current place details need refreshing.
                      </p>
                    ) : null}
                    {activityPriceSource(alternative, day?.date) === "ai" ? (
                      alternative.priceEstimate?.scope === "official-menu" ||
                      alternative.priceEstimate?.scope === "official-website" ? (
                        <p className="field-hint">
                          {alternative.priceEstimate.scope === "official-menu"
                            ? "Estimates one meal per person from the official menu. Tax and tip are not included in this estimate."
                            : "Estimate based on information from the official website."}{" "}
                          <a
                            href={alternative.priceEstimate.sourceUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {alternative.priceEstimate.scope === "official-menu"
                              ? "View official menu"
                              : "View official website"}{" "}
                            <ExternalLink size={13} aria-hidden="true" />
                          </a>
                        </p>
                      ) : (
                        <p className="field-hint">
                          Rough estimate based on the city and activity category. Verify current
                          venue prices.
                        </p>
                      )
                    ) : null}
                    {unavailable ? (
                      <p id={`${id}-unavailable`} className="alternative-pick-unavailable">
                        {unavailable}
                      </p>
                    ) : null}
                    <div className="alternative-links">
                      <a
                        href={mapsLink(alternative, trip.input.destination)}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`${alternative.googlePlaceId ? "Open" : "Search for"} ${name} in Google Maps`}
                      >
                        {alternative.googlePlaceId ? "Open in Google Maps" : "Search Google Maps"}
                        <ExternalLink size={13} aria-hidden="true" />
                      </a>
                    </div>
                    <OfficialTicketPrice place={alternative} visitDate={day?.date} />
                  </li>
                );
              })}
            </ul>
          </fieldset>
        ) : (
          <p className="alternative-picker-empty">
            No saved alternatives are available for this stop. Generate a new itinerary to receive
            saved options.
          </p>
        )}
        {decision.error ? (
          <div id={`${controlId}-selection-error`}>
            <ErrorNotice message={decision.error} />
          </div>
        ) : null}
        {decision.proposal && current && proposed && afterBudget ? (
          <section
            className="alternative-picker-preview"
            aria-labelledby={`${controlId}-preview`}
            aria-live="polite"
          >
            <h3 id={`${controlId}-preview`}>Replacement preview</h3>
            <dl className="alternative-picker-budget">
              <div>
                <dt>{beforeBudget.unknown ? "Known trip costs before" : "Trip estimate before"}</dt>
                <dd>
                  {beforeBudget.known
                    ? moneyRange(beforeBudget.total, beforeBudget.totalMax, trip.input.currency)
                    : "Unavailable"}
                </dd>
              </div>
              <div>
                <dt>{afterBudget.unknown ? "Known trip costs after" : "Trip estimate after"}</dt>
                <dd>
                  {afterBudget.known
                    ? moneyRange(afterBudget.total, afterBudget.totalMax, trip.input.currency)
                    : "Unavailable"}
                </dd>
              </div>
            </dl>
            <p className="alternative-picker-change">
              Estimated cost change:{" "}
              <strong>{costChange(current, proposed, trip, day?.date)}</strong>
            </p>
            <p className="field-hint">
              Group budget: {money(beforeBudget.budget, trip.input.currency)}.{" "}
              {beforeBudget.unknown || afterBudget.unknown
                ? "Some stop prices are unknown or use another currency, so totals are incomplete."
                : ""}
            </p>
            {afterBudget.total > afterBudget.budget ? (
              <p className="alternative-pick-unavailable">
                The known trip costs exceed your group budget.
              </p>
            ) : null}
            <h4>Visit times</h4>
            <p className="field-hint">
              {proposed.startTime === current.startTime
                ? `The replacement keeps the current stop's ${current.startTime} start and ${durationLabel(current.duration)} visit.`
                : `The replacement keeps the ${durationLabel(current.duration)} visit. Its start moves from ${current.startTime} to ${proposed.startTime}.`}
            </p>
            {changedTimes.length ? (
              <ul className="alternative-picker-times" aria-label="Updated visit times">
                {changedTimes.map((change) => (
                  <li key={change.id}>
                    <span>{change.name}</span>
                    <span>
                      <span className="sr-only">from </span>
                      <time>{change.before}</time>
                      <ArrowRight size={14} aria-hidden="true" />
                      <span className="sr-only">to </span>
                      <time>{change.after}</time>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="field-hint">No visit start times change.</p>
            )}
          </section>
        ) : null}
        <div className="dialog-actions">
          <Button variant="secondary" disabled={locked} onClick={close}>
            Cancel
          </Button>
          <Button
            aria-label="Apply replacement"
            disabled={!selectedKey || !decision.proposal || Boolean(decision.error)}
            busy={locked}
            onClick={() => void accept()}
          >
            Apply replacement
          </Button>
        </div>
      </div>
    </Modal>
  );
}
