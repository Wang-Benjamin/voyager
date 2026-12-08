"use client";
import { useEffect, useState } from "react";
import Image from "next/image";
import { Clock3, MapPin, ExternalLink, Star, Pencil } from "lucide-react";
import { type Activity, type Itinerary } from "@/lib/domain/schema";
import {
  activityCostLabel,
  activityPriceBasis,
  activityPriceSource,
  durationLabel,
  estimateAmount,
  money,
  moneyRange,
  type ActivityPrice,
} from "@/lib/domain/itinerary";
import { type PlaceDetails } from "@/lib/server/google";
import { api, ApiError, readableError } from "@/lib/client/api";
import { Modal, Button, ErrorNotice, Spinner } from "./ui";
import { PlacePhoto } from "./place-photo";
import { OfficialTicketPrice } from "./official-ticket-price";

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
  visitDate,
}: {
  place: ActivityPrice;
  city: string;
  visitDate?: string;
}) {
  if (activityPriceSource(place, visitDate) !== "ai" || !place.priceEstimate) return null;
  const estimate = place.priceEstimate;
  const date = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(estimate.estimatedAt));
  if (estimate.scope === "official-menu" || estimate.scope === "official-website")
    return (
      <p className="price-estimate-note">
        {money(estimateAmount(estimate), estimate.currency)} {estimate.currency} per{" "}
        {activityPriceBasis(place, visitDate) === "person" ? "person" : "group"}.{" "}
        {estimate.scope === "official-menu"
          ? "Estimates one meal per person from the official menu. Tax and tip are not included in this estimate."
          : "Estimate based on information from the official website."}{" "}
        Generated {date}.{" "}
        <a href={estimate.sourceUrl} target="_blank" rel="noopener noreferrer">
          {estimate.scope === "official-menu" ? "View official menu" : "View official website"}{" "}
          <ExternalLink size={13} aria-hidden="true" />
        </a>
      </p>
    );
  return (
    <p className="price-estimate-note">
      {money(estimateAmount(estimate), estimate.currency)} {estimate.currency} per{" "}
      {activityPriceBasis(place, visitDate) === "person" ? "person" : "group"}. Rough estimate for{" "}
      {city} and this activity category, generated {date}. Check the venue&apos;s current prices
      before booking.
    </p>
  );
}

export function ActivityDetails({
  activity,
  trip,
  visitDate,
  onClose,
  onEdit,
}: {
  activity: Activity;
  trip: Itinerary;
  visitDate?: string;
  onClose: () => void;
  onEdit?: () => void;
}) {
  const [details, setDetails] = useState<PlaceDetails | null>(null);
  const [reviews, setReviews] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const [canRetry, setCanRetry] = useState(false);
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
          variant="preview"
        />
        {storedReference && displayName === "Saved place" ? (
          <p className="saved-place-note">
            {loading
              ? "Refreshing this saved Google Maps place. Your planned visit time is kept."
              : "This saved place's current details are unavailable. Open its Google Maps listing to verify it."}
          </p>
        ) : null}
        {activity.description ? <p>{activity.description}</p> : null}
        <div className="detail-facts">
          <span>
            <Clock3 size={17} />
            {activity.startTime} · {durationLabel(activity.duration)} planned visit
          </span>
          <span>
            {activityCostLabel(activity, trip.input.travelers, trip.input.currency, visitDate)}
          </span>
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
        <PriceEstimateNote place={activity} city={city} visitDate={visitDate} />
        <OfficialTicketPrice place={activity} visitDate={visitDate} />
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
        {onEdit ? (
          <div className="dialog-actions">
            <Button variant="secondary" onClick={onEdit}>
              <Pencil size={16} />
              Edit activity
            </Button>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
