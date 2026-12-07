"use client";
import { useEffect, useState } from "react";
import Image from "next/image";
import { Clock3, MapPin, ExternalLink, Star, Pencil } from "lucide-react";
import { type Activity, type Itinerary } from "@/lib/domain/schema";
import { activityCostLabel, durationLabel, moneyRange } from "@/lib/domain/itinerary";
import { type PlaceDetails } from "@/lib/server/google";
import { api, ApiError, readableError } from "@/lib/client/api";
import { Modal, Button, ErrorNotice, Spinner } from "./ui";
import { PlacePhoto } from "./place-photo";

export function ActivityDetails({
  activity,
  trip,
  onClose,
  onEdit,
}: {
  activity: Activity;
  trip: Itinerary;
  onClose: () => void;
  onEdit?: () => void;
}) {
  const [details, setDetails] = useState<PlaceDetails | null>(null);
  const [reviews, setReviews] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const [canRetry, setCanRetry] = useState(false);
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
    <Modal title={activity.name} onClose={onClose}>
      <div className="activity-detail-body">
        <PlacePhoto
          placeId={activity.googlePlaceId ?? details?.placeId ?? null}
          name={activity.name}
          variant="hero"
        />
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
