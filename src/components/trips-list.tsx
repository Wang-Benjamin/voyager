"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { Map as MapIcon, Plus, Search, X } from "lucide-react";
import { type Plan, type PlanSummary } from "@/lib/domain/schema";
import { toItinerary } from "@/lib/domain/itinerary";
import { api, readableError } from "@/lib/client/api";
import { useSession, useNotify } from "./providers";
import { AuthDialog } from "./auth-dialog";
import { SavedTripCard } from "./saved-trip-card";
import { Button, Input, Spinner, ErrorNotice, EmptyState, ConfirmDialog } from "./ui";

function orderKey(uid: string) {
  return `voyager:trip-order:v1:${uid}`;
}

function orderedTrips(trips: PlanSummary[], uid: string) {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(orderKey(uid)) ?? "[]");
    if (!Array.isArray(saved)) return trips;
    const ranks = new Map(saved.map((id, index) => [id, index]));
    // Trips not in the saved order are new and keep the server's most-recent-first order.
    return trips.toSorted((a, b) => (ranks.get(a.id) ?? -1) - (ranks.get(b.id) ?? -1));
  } catch {
    return trips;
  }
}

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
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const load = useCallback(async () => {
    if (!uid) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const result = await api<{ plans: PlanSummary[] }>("plans");
      setTrips(orderedTrips(result.plans, uid));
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
          icon={<MapIcon size={30} />}
          title="Sign in to see your trips"
          action={<Button onClick={() => setAuthOpen(true)}>Sign in</Button>}
        />
        {authOpen ? <AuthDialog onClose={() => setAuthOpen(false)} /> : null}
      </div>
    );
  const filtered = trips.filter((trip) =>
    `${trip.title} ${trip.input.destination}`.toLowerCase().includes(query.toLowerCase()),
  );
  const visibleIds = filtered.map((trip) => trip.id);
  function moveTrip(from: number, to: number) {
    if (
      !uid ||
      from === to ||
      from < 0 ||
      from >= filtered.length ||
      to < 0 ||
      to >= filtered.length
    )
      return;
    const sorted = arrayMove(filtered, from, to);
    const visible = new Set(visibleIds);
    let index = 0;
    const next = trips.map((trip) => (visible.has(trip.id) ? sorted[index++] : trip));
    setTrips(next);
    try {
      localStorage.setItem(orderKey(uid), JSON.stringify(next.map((trip) => trip.id)));
    } catch {
      // Keep the new order for this visit when browser storage is unavailable.
    }
  }
  const SectionHeading = compact ? "h2" : "h1";
  return (
    <section className={compact ? "account-trips" : "page trips-page"}>
      <header className="page-heading heading-with-action">
        <SectionHeading>{compact ? "Saved trips" : "My trips"}</SectionHeading>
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
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={({ active, over }) => {
                if (over)
                  moveTrip(
                    visibleIds.indexOf(String(active.id)),
                    visibleIds.indexOf(String(over.id)),
                  );
              }}
            >
              <SortableContext items={visibleIds} strategy={verticalListSortingStrategy}>
                <ul className="saved-trips-list" aria-label="Trip list">
                  {filtered.map((trip, index) => (
                    <SavedTripCard
                      key={trip.id}
                      trip={trip}
                      compact={compact}
                      index={index}
                      count={filtered.length}
                      busy={Boolean(busy)}
                      copying={busy === trip.id && !deleting}
                      onMove={(offset) => moveTrip(index, index + offset)}
                      onDuplicate={() => void duplicate(trip)}
                      onDelete={() => {
                        setError("");
                        setDeleting(trip);
                      }}
                    />
                  ))}
                </ul>
              </SortableContext>
            </DndContext>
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
          {trips.length >= 100 ? (
            <p className="list-limit">Showing your 100 latest trips.</p>
          ) : null}
        </>
      ) : (
        <p className="trips-empty" role="status">
          <MapIcon size={19} aria-hidden="true" />
          No saved trips yet.
        </p>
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
