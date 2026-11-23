"use client";
import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import dynamic from "next/dynamic";
import { itinerarySchema, type Itinerary } from "@/lib/domain/schema";
import { googleReferences, needsPlaceRefresh } from "@/lib/domain/place-storage";
import { api } from "@/lib/client/api";
import { TripForm } from "./trip-form";
import { Spinner } from "./ui";

const TripWorkspace = dynamic(
  () => import("./trip-workspace").then((module) => module.TripWorkspace),
  {
    loading: () => (
      <div className="page page-loading">
        <Spinner label="Opening itinerary" />
      </div>
    ),
  },
);

export function Home() {
  const search = useSearchParams();
  const [draft, setDraft] = useState<Itinerary | null>(null);
  const [ready, setReady] = useState(false);
  const startNew = search.get("new") === "1";
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setReady(false);
    queueMicrotask(() => {
      if (!active) return;
      void (async () => {
        try {
          const stored = startNew ? null : sessionStorage.getItem("voyager:draft:v1");
          const parsed = stored ? itinerarySchema.parse(JSON.parse(stored)) : null;
          if (parsed && needsPlaceRefresh(parsed)) {
            try {
              const result = await api<{ itinerary: Itinerary }>("places/refresh", {
                method: "POST",
                body: { itinerary: googleReferences(parsed) },
                signal: controller.signal,
                timeout: 90000,
              });
              if (active) setDraft(result.itinerary);
            } catch {
              if (active) setDraft(parsed);
            }
          } else if (active) setDraft(parsed);
        } catch {
          sessionStorage.removeItem("voyager:draft:v1");
          if (active) setDraft(null);
        } finally {
          if (active) setReady(true);
        }
      })();
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [startNew]);
  const changed = useCallback((trip: Itinerary) => setDraft(trip), []);
  if (!ready)
    return (
      <div className="page page-loading">
        <Spinner label="Opening your planner" />
      </div>
    );
  return draft ? (
    <TripWorkspace key={draft.id} initial={draft} onDraftChange={changed} />
  ) : (
    <TripForm onGenerated={setDraft} />
  );
}
