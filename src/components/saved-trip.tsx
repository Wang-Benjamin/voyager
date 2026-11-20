"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { type Plan } from "@/lib/domain/schema";
import { api, readableError } from "@/lib/client/api";
import { useSession } from "./providers";
import { TripWorkspace } from "./trip-workspace";
import { AuthDialog } from "./auth-dialog";
import { Button, ErrorNotice, Spinner } from "./ui";

export function SavedTrip({ id }: { id: string }) {
  const session = useSession();
  const [plan, setPlan] = useState<Plan | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [authOpen, setAuthOpen] = useState(false);
  const uid = session.profile?.uid;
  useEffect(() => {
    if (session.loading) return;
    if (!uid) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setError("");
    void api<{ plan: Plan }>(`plans/${encodeURIComponent(id)}`, { signal: controller.signal })
      .then((result) => {
        if (active) {
          setPlan(result.plan);
          document.title = `${result.plan.title} · Voyager`;
        }
      })
      .catch((error) => {
        if (active) setError(readableError(error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [id, session.loading, uid, retry]);
  if (session.loading || loading)
    return (
      <div className="page page-loading">
        <Spinner label="Opening trip" />
      </div>
    );
  if (!session.profile)
    return (
      <div className="page narrow-page">
        <h1>Your trip is waiting</h1>
        <p>Sign in with an account that has access to this trip.</p>
        <Button onClick={() => setAuthOpen(true)}>Sign in</Button>
        {authOpen ? <AuthDialog onClose={() => setAuthOpen(false)} /> : null}
      </div>
    );
  if (error)
    return (
      <div className="page narrow-page">
        <h1>This trip couldn’t open</h1>
        <ErrorNotice
          message={error}
          action="Try again"
          onAction={() => setRetry((value) => value + 1)}
        />
        <Link href="/trips" className="text-button">
          Back to my trips
        </Link>
      </div>
    );
  return plan ? <TripWorkspace key={plan.id} initial={plan} savedPlan={plan} /> : null;
}
