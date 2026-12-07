"use client";
import { useEffect, useId, useState } from "react";
import Image from "next/image";
import { Clock3, MapPin, ExternalLink, Star, Pencil } from "lucide-react";
import { type Activity, type Itinerary } from "@/lib/domain/schema";
import {
  activityCostLabel,
  activityPriceBasis,
  activityPriceSource,
  durationLabel,
  moneyRange,
} from "@/lib/domain/itinerary";
import { type PlaceDetails } from "@/lib/server/google";
import { api, ApiError, readableError } from "@/lib/client/api";
import { Modal, Button, ErrorNotice, Spinner } from "./ui";
import { PlacePhoto } from "./place-photo";

function savedGoogleReference(place: Pick<Activity, "name" | "sources">) {
  return (
    place.name === "Saved Google place" &&
    place.sources.some((source) => source.provider === "google")
  );
}

function mapsLink(place: Pick<Activity, "name" | "address" | "googlePlaceId" | "sources">) {
  const url = new URL("https://www.google.com/maps/search/");
  url.searchParams.set("api", "1");
  url.searchParams.set(
    "query",
    savedGoogleReference(place)
      ? "Saved place"
      : [place.name, place.address].filter(Boolean).join(", "),
  );
  if (place.googlePlaceId) url.searchParams.set("query_place_id", place.googlePlaceId);
  return url.toString();
}

function PriceEstimateNote({
  place,
  city,
}: {
  place: Pick<
    Activity,
    "cost" | "costRange" | "priceLevel" | "costBasis" | "costStatus" | "priceEstimate"
  >;
  city: string;
}) {
  if (activityPriceSource(place) !== "ai" || !place.priceEstimate) return null;
  const estimate = place.priceEstimate;
  const date = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(estimate.estimatedAt));
  return (
    <p className="price-estimate-note">
      {moneyRange(estimate.min, estimate.max, estimate.currency)} {estimate.currency} per{" "}
      {activityPriceBasis(place) === "person" ? "person" : "group"}. Rough AI estimate for {city}{" "}
      and this activity category, generated {date}. Check the venue&apos;s current prices before
      booking.
    </p>
  );
}

export function ActivityDetails({
  activity,
  trip,
  onClose,
  onEdit,
  onChooseAlternative,
}: {
  activity: Activity;
  trip: Itinerary;
  onClose: () => void;
  onEdit?: () => void;
  onChooseAlternative?: () => void;
}) {
  const [details, setDetails] = useState<PlaceDetails | null>(null);
  const [reviews, setReviews] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const [canRetry, setCanRetry] = useState(false);
  const alternativesHeading = useId();
  const storedReference = savedGoogleReference(activity);
  const displayName = storedReference
    ? details?.name && details.name !== "Saved Google place"
      ? details.name
      : "Saved place"
    : activity.name;
  const city = trip.input.destination.split(",")[0];
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setError("");
    setCanRetry(false);
    queueMicrotask(() => {
      if (!active) return;
      void api<PlaceDetails>("places/details", {
        method: "POST",
        body: {
          activity: { ...activity, googlePlaceId: details?.placeId ?? activity.googlePlaceId },
          reviews,
        },
        signal: controller.signal,
        timeout: 30000,
      })
        .then((result) => {
          if (active) setDetails(result);
        })
        .catch((error) => {
          if (active) {
            setError(readableError(error));
            setCanRetry(!(error instanceof ApiError) || error.retryable);
          }
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    });
    return () => {
      active = false;
      controller.abort();
    }; /* The resolved place ID is reused only inside this open dialog. */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activity.id, reviews, retry]);
  return (
    <Modal title={displayName} onClose={onClose}>
      <div className="activity-detail-body">
        <PlacePhoto
          placeId={activity.googlePlaceId ?? details?.placeId ?? null}
          name={displayName}
          variant="hero"
        />
        {storedReference && displayName === "Saved place" ? (
          <p className="saved-place-note">
            {loading
              ? "Refreshing this saved Google Maps place. Your visit time and saved options are kept."
              : "This saved place's current details are unavailable. Open its Google Maps listing to verify it."}
          </p>
        ) : null}
        {activity.description ? <p>{activity.description}</p> : null}
        <div className="detail-facts">
          <span>
            <Clock3 size={17} />
            {activity.startTime} · {durationLabel(activity.duration)} planned visit
          </span>
          <span>{activityCostLabel(activity, trip.input.travelers, trip.input.currency)}</span>
          <span>
            <MapPin size={17} />
            {activity.address || "Location needs verification"}
          </span>
        </div>
        {activity.costRange ? (
          <p className="field-hint">
            {moneyRange(
              activity.costRange.min,
              activity.costRange.max,
              activity.costRange.currency,
            )}{" "}
            {activity.costRange.currency} per {activity.costBasis === "person" ? "person" : "group"}
            . Reported price estimate; actual spending and ticket prices may vary.
            {activity.costRange.currency !== trip.input.currency
              ? " Excluded from the trip total because its currency differs from your budget."
              : ""}
          </p>
        ) : null}
        <PriceEstimateNote place={activity} city={city} />
        <p className="field-hint">
          Visit time is planned, not a verified time needed at the venue. Adjust it to your pace.
        </p>
        {activity.sources.length ? (
          <div className="source-links">
            {activity.sources.map((source) =>
              source.url ? (
                <a key={source.id} href={source.url} target="_blank" rel="noopener noreferrer">
                  View place source
                  <ExternalLink size={13} />
                </a>
              ) : (
                <span key={source.id}>
                  {source.provider === "demo"
                    ? "Sample place · details unverified"
                    : "Added by a traveler"}
                </span>
              ),
            )}
          </div>
        ) : null}
        {storedReference && !details?.mapsUrl ? (
          <div className="source-links">
            <a href={mapsLink(activity)} target="_blank" rel="noopener noreferrer">
              Open saved place in Google Maps <ExternalLink size={13} />
            </a>
          </div>
        ) : null}
        {activity.alternatives?.length ? (
          <section className="activity-alternatives" aria-labelledby={alternativesHeading}>
            <h3 id={alternativesHeading}>Alternatives</h3>
            <p className="field-hint">
              Saved options for this stop. Review travel time and opening hours before changing your
              plan.
              {activity.alternatives.length === 1 ? " Only one matching option was available." : ""}
            </p>
            <ol className="alternative-list">
              {activity.alternatives.map((alternative, index) => {
                const reference = savedGoogleReference(alternative);
                const name = reference ? `Saved alternative ${index + 1}` : alternative.name;
                const sample = alternative.sources.some((source) => source.provider === "demo");
                return (
                  <li
                    key={alternative.googlePlaceId ?? alternative.placeId}
                    className="alternative-option"
                  >
                    <div className="alternative-heading">
                      <strong>{name}</strong>
                      <span className="alternative-cost">
                        {activityCostLabel(alternative, trip.input.travelers, trip.input.currency)}
                      </span>
                    </div>
                    <p className="alternative-reason">{alternative.recommendationReason}</p>
                    {reference ? (
                      <p className="field-hint">
                        Current place details will refresh when this trip reconnects.
                      </p>
                    ) : alternative.address ? (
                      <p className="alternative-address">
                        <MapPin size={13} aria-hidden="true" />
                        {alternative.address}
                      </p>
                    ) : null}
                    <PriceEstimateNote place={alternative} city={city} />
                    {sample ? (
                      <p className="field-hint">
                        Sample estimate; place details and prices are unverified.
                      </p>
                    ) : null}
                    <div className="alternative-links">
                      <a
                        href={mapsLink(alternative)}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`${alternative.googlePlaceId ? "Open" : "Search for"} ${name} in Google Maps`}
                      >
                        {alternative.googlePlaceId ? "Open in Google Maps" : "Search Google Maps"}
                        <ExternalLink size={13} aria-hidden="true" />
                      </a>
                      {alternative.sources.some((source) => source.provider === "google") ? (
                        <span className="google-attribution" translate="no">
                          Google Maps
                        </span>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ol>
          </section>
        ) : null}
        <div className="google-details">
          <h3>Place details</h3>
          {loading ? (
            <div className="inline-loading">
              <Spinner />
              Loading place information…
            </div>
          ) : null}
          {error ? (
            <ErrorNotice
              message={error}
              action={canRetry ? "Try again" : undefined}
              onAction={canRetry ? () => setRetry((value) => value + 1) : undefined}
            />
          ) : null}
          {details ? (
            <>
              {details.message ? <p className="muted">{details.message}</p> : null}
              {details.rating !== null ? (
                <div className="rating-line">
                  <Star size={18} fill="currentColor" />
                  <strong>{details.rating.toFixed(1)}</strong>
                  <span>({details.ratingCount?.toLocaleString()} reviews)</span>
                  <span className="google-attribution">Google Maps</span>
                </div>
              ) : null}
              {details.hours.length ? (
                <details className="hours-details">
                  <summary>Opening hours</summary>
                  <ul>
                    {details.hours.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </details>
              ) : null}
              <div className="source-links">
                {details.mapsUrl ? (
                  <a href={details.mapsUrl} target="_blank" rel="noopener noreferrer">
                    {details.placeId ? "Open in Google Maps" : "Search Google Maps"}
                    <ExternalLink size={13} />
                  </a>
                ) : null}
                {details.website ? (
                  <a href={details.website} target="_blank" rel="noopener noreferrer">
                    Official website
                    <ExternalLink size={13} />
                  </a>
                ) : null}
              </div>
              {details.placeId && !reviews ? (
                <Button variant="secondary" onClick={() => setReviews(true)}>
                  Read reviews
                </Button>
              ) : null}
              {reviews && !loading ? (
                <div className="reviews-list">
                  {details.reviews.length ? (
                    details.reviews.map((review, index) => (
                      <article key={index} className="review">
                        <div className="review-author">
                          {review.avatar ? (
                            <Image
                              src={review.avatar}
                              width={32}
                              height={32}
                              alt=""
                              referrerPolicy="no-referrer"
                              unoptimized
                            />
                          ) : null}
                          <div>
                            {review.authorUrl ? (
                              <a href={review.authorUrl} target="_blank" rel="noopener noreferrer">
                                {review.author}
                              </a>
                            ) : (
                              <strong>{review.author}</strong>
                            )}
                            <span>
                              {review.rating}/5 · {review.time}
                            </span>
                          </div>
                        </div>
                        <p>{review.text}</p>
                        {review.url ? (
                          <a href={review.url} target="_blank" rel="noopener noreferrer">
                            View review on Google Maps
                          </a>
                        ) : null}
                      </article>
                    ))
                  ) : (
                    <p className="muted">No reviews are available for this place.</p>
                  )}
                  <p className="field-hint">
                    Reviews from Google Maps, ordered by relevance. Up to five are shown.
                  </p>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
        {onEdit || onChooseAlternative ? (
          <div className="dialog-actions">
            {onChooseAlternative ? (
              <Button variant="secondary" onClick={onChooseAlternative}>
                Choose alternative
              </Button>
            ) : null}
            {onEdit ? (
              <Button variant="secondary" onClick={onEdit}>
                <Pencil size={16} />
                Edit activity
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
