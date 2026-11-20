"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  Plus,
  Search,
  X,
  MapPin,
  CalendarDays,
  Users,
  ArrowUpRight,
  Copy,
  Trash2,
  Map,
} from "lucide-react";
import { type Plan, type PlanSummary } from "@/lib/domain/schema";
import { localDate, toItinerary } from "@/lib/domain/itinerary";
import { api, readableError } from "@/lib/client/api";
import { useSession, useNotify } from "./providers";
import { AuthDialog } from "./auth-dialog";
import { Button, Input, Spinner, ErrorNotice, EmptyState, ConfirmDialog } from "./ui";

export function TripsList({ compact = false }: { compact?: boolean }) {
  const session = useSession();
  const notify = useNotify();
  const [trips, setTrips] = useState<PlanSummary[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [authOpen, setAuthOpen] = useState(false);
  const [deleting, setDeleting] = useState<PlanSummary | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const uid = session.profile?.uid;
  const load = useCallback(async () => {
    if (!uid) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const result = await api<{ plans: PlanSummary[] }>("plans");
      setTrips(result.plans);
    } catch (error) {
      setError(readableError(error));
    } finally {
      setLoading(false);
    }
  }, [uid]);
  useEffect(() => {
    if (!session.loading) void load();
  }, [session.loading, load]);
  async function duplicate(trip: PlanSummary) {
    setBusy(trip.id);
    setError("");
    try {
      const result = await api<{ plan: Plan }>(`plans/${trip.id}`);
      const copy = {
        ...toItinerary(result.plan),
        id: crypto.randomUUID(),
        title: `${result.plan.title.slice(0, 145)} (copy)`,
        revision: 0,
      };
      await api("plans", {
        method: "POST",
        body: { itinerary: copy, mutationId: crypto.randomUUID() },
      });
      notify("A private copy was added to your trips.");
      await load();
    } catch (error) {
      setError(readableError(error));
    } finally {
      setBusy(null);
    }
  }
  async function remove() {
    if (!deleting) return;
    setBusy(deleting.id);
    setError("");
    try {
      await api(`plans/${deleting.id}`, {
        method: "DELETE",
        body: { expectedRevision: deleting.revision, mutationId: crypto.randomUUID() },
      });
      setTrips((previous) => previous.filter((trip) => trip.id !== deleting.id));
      setDeleting(null);
      notify("Trip deleted.");
    } catch (error) {
      setError(readableError(error));
    } finally {
      setBusy(null);
    }
  }
  if (!session.loading && !session.profile)
    return (
      <div className={compact ? "" : "page"}>
        <EmptyState
          icon={<Map size={30} />}
          title="Keep your next adventure close"
          action={<Button onClick={() => setAuthOpen(true)}>Sign in to see your trips</Button>}
        >
          Save a plan and find it here, ready for your next visit.
        </EmptyState>
        {authOpen ? <AuthDialog onClose={() => setAuthOpen(false)} /> : null}
      </div>
    );
  const filtered = trips.filter((trip) =>
    `${trip.title} ${trip.input.destination}`.toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <section className={compact ? "account-trips" : "page trips-page"}>
      <header className="page-heading heading-with-action">
        <div>
          <h1>{compact ? "Saved trips" : "Your next chapters"}</h1>
          <p>
            {trips.length
              ? `${trips.length} ${trips.length === 1 ? "trip" : "trips"}, ready when you are.`
              : "A place for every plan you want to keep."}
          </p>
        </div>
        <Link className="button button-primary" href="/?new=1">
          <Plus size={17} />
          New trip
        </Link>
      </header>
      {error ? (
        <ErrorNotice message={error} action="Try again" onAction={() => void load()} />
      ) : null}
      {loading || session.loading ? (
        <div className="page-loading">
          <Spinner label="Loading saved trips" />
        </div>
      ) : trips.length ? (
        <>
          <div className="trip-search">
            <Search size={19} />
            <Input
              aria-label="Search saved trips"
              placeholder="Find a destination or trip…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query ? (
              <button
                className="icon-button"
                aria-label="Clear search"
                type="button"
                onClick={() => setQuery("")}
              >
                <X size={17} />
              </button>
            ) : null}
          </div>
          {filtered.length ? (
            <ul className="saved-trips-list">
              {filtered.map((trip, index) => (
                <li className="saved-trip" key={trip.id}>
                  <div className={`destination-tile tile-${index % 3}`} aria-hidden="true">
                    <MapPin size={31} strokeWidth={1.3} />
                    <span>{trip.input.destination.split(",")[0]}</span>
                  </div>
                  <div className="saved-trip-info">
                    <span className="saved-trip-role">
                      {trip.role === "owner" ? "Your trip" : `Shared · ${trip.role}`}
                    </span>
                    <Link href={`/trips/${trip.id}`}>
                      <h2>{trip.title}</h2>
                    </Link>
                    <div className="saved-trip-meta">
                      <span>
                        <CalendarDays size={15} />
                        {localDate(trip.input.startDate)}–
                        {localDate(trip.input.endDate, {
                          month: "short",
                          day: "numeric",
                          year: "numeric",
                        })}
                      </span>
                      <span>
                        <Users size={15} />
                        {trip.input.travelers} travelers
                      </span>
                      <span>{trip.activityCount} activities</span>
                    </div>
                  </div>
                  <div className="saved-trip-actions">
                    <Link
                      className="icon-button"
                      href={`/trips/${trip.id}`}
                      aria-label={`Open ${trip.title}`}
                    >
                      <ArrowUpRight size={21} />
                    </Link>
                    <button
                      className="icon-button"
                      type="button"
                      aria-label={`Duplicate ${trip.title}`}
                      disabled={Boolean(busy)}
                      onClick={() => void duplicate(trip)}
                    >
                      {busy === trip.id && !deleting ? <Spinner /> : <Copy size={17} />}
                    </button>
                    {trip.role === "owner" ? (
                      <button
                        className="icon-button"
                        type="button"
                        aria-label={`Delete ${trip.title}`}
                        disabled={Boolean(busy)}
                        onClick={() => {
                          setError("");
                          setDeleting(trip);
                        }}
                      >
                        <Trash2 size={17} />
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState
              icon={<Search size={27} />}
              title="No trips match that search"
              action={
                <Button variant="secondary" onClick={() => setQuery("")}>
                  Clear search
                </Button>
              }
            >
              Try another destination or trip name.
            </EmptyState>
          )}
          <p className="list-limit">Showing up to 100 of your most recently updated trips.</p>
        </>
      ) : (
        <EmptyState
          icon={<Map size={30} />}
          title="Your first trip starts here"
          action={
            <Link href="/?new=1" className="button button-primary">
              Plan a trip
            </Link>
          }
        >
          Build an itinerary, make it yours, and save it for later.
        </EmptyState>
      )}
      {deleting ? (
        <ConfirmDialog
          title={`Delete “${deleting.title}”?`}
          description="This permanently deletes the trip for you and everyone it is shared with. This cannot be undone."
          onClose={() => setDeleting(null)}
          onConfirm={() => void remove()}
          busy={Boolean(busy)}
          error={error}
        />
      ) : null}
    </section>
  );
}
