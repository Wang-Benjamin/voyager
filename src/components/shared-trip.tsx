"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { type Itinerary } from "@/lib/domain/schema";
import { api, readableError } from "@/lib/client/api";
import { TripWorkspace } from "./trip-workspace";
import { Spinner, ErrorNotice, Button } from "./ui";

export function SharedTrip() {
  const [trip, setTrip] = useState<Itinerary | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const token = window.location.hash.slice(1);
    if (!/^[a-zA-Z0-9_-]{43}$/.test(token)) {
      setError("This sharing link is incomplete. Ask the owner to copy a new link.");
      setLoading(false);
      return;
    }
    let active = true;
    let inFlight = false;
    const controller = new AbortController();
    let knownRevision: number | undefined;
    async function refresh() {
      if (inFlight || document.hidden) return;
      inFlight = true;
      try {
        const result = await api<{ itinerary?: Itinerary }>("shares/read", {
          method: "POST",
          body: { token, ...(knownRevision === undefined ? {} : { knownRevision }) },
          signal: controller.signal,
        });
        if (active) {
          if (!result.itinerary) return;
          const itinerary = result.itinerary;
          knownRevision = itinerary.revision;
          setTrip((previous) => (previous?.revision === itinerary.revision ? previous : itinerary));
          document.title = `${itinerary.title} · Shared trip · Voyager`;
          setError("");
        }
      } catch (error) {
        if (active) {
          setError(readableError(error));
          setTrip(null);
        }
      } finally {
        inFlight = false;
        if (active) setLoading(false);
      }
    }
    queueMicrotask(() => {
      if (active) void refresh();
    });
    const timer = setInterval(() => void refresh(), 15000);
    const focus = () => void refresh();
    document.addEventListener("visibilitychange", focus);
    return () => {
      active = false;
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", focus);
    };
  }, [retry]);
  if (loading)
    return (
      <div className="page page-loading">
        <Spinner label="Opening shared trip" />
      </div>
    );
  if (error)
    return (
      <div className="page narrow-page">
        <h1>This shared trip couldn’t open</h1>
        <ErrorNotice message={error} />
        <div className="dialog-actions">
          <Button variant="secondary" onClick={() => setRetry((value) => value + 1)}>
            Try again
          </Button>
          <Link href="/" className="button button-primary">
            Plan a trip
          </Link>
        </div>
      </div>
    );
  return trip ? (
    <TripWorkspace key={`${trip.id}:${trip.revision}`} initial={trip} readOnly subscribe={false} />
  ) : null;
}
