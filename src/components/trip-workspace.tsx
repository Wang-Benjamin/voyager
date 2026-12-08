"use client";
import { googleReferences, needsPlaceRefresh } from "@/lib/domain/place-storage";
import { undoRevision, type RevisionUndo } from "@/lib/domain/undo-revision";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import dynamic from "next/dynamic";
import { arrayMove } from "@dnd-kit/sortable";
import {
  Bookmark,
  Share2,
  CalendarDays,
  Users,
  ArrowRight,
  Check,
  Wallet,
  AlertTriangle,
  ChevronDown,
  Pencil,
  LockKeyhole,
  Copy,
  WifiOff,
} from "lucide-react";
import {
  type Activity,
  type Itinerary,
  type Plan,
  type RevisionResult,
  type RouteResult,
  type Warning,
  itinerarySchema,
  refinementContext,
} from "@/lib/domain/schema";
import {
  toItinerary,
  totals,
  money,
  localDate,
  warnings,
  mergeProposal,
  checkAppointments,
  reflowDay,
  reorderWarnings,
  moneyRange,
} from "@/lib/domain/itinerary";
import { api, ApiError, readableError } from "@/lib/client/api";
import { useSession, useNotify } from "./providers";
import { Button, AppSelect, Input, Modal, ErrorNotice, ConfirmDialog } from "./ui";
import { Timeline } from "./timeline";
import { MapPanel } from "./map-panel";
import { PlacePhotosProvider } from "./place-photo";
import {
  dayCommutes,
  setTransferMode,
  commuteSignature,
  type TransportMode,
} from "@/lib/domain/commute";
import { fitCommuteSchedule, rescheduleCommutes } from "@/lib/domain/commute-schedule";
import { previewAlternative } from "@/lib/domain/alternative-selection";
import type { RouteState } from "@/lib/client/route-state";
const AlternativePicker = dynamic(
  () => import("./alternative-picker").then((module) => module.AlternativePicker),
  { loading: () => null },
);
const AuthDialog = dynamic(() => import("./auth-dialog").then((module) => module.AuthDialog), {
  loading: () => null,
});
const ActivityDetails = dynamic(
  () => import("./activity-details").then((module) => module.ActivityDetails),
  { loading: () => null },
);
const ActivityEditor = dynamic(
  () => import("./activity-editor").then((module) => module.ActivityEditor),
  { loading: () => null },
);
const ProposalDialog = dynamic(
  () => import("./proposal-dialog").then((module) => module.ProposalDialog),
  { loading: () => null },
);
const SharingDialog = dynamic(
  () => import("./sharing-dialog").then((module) => module.SharingDialog),
  { loading: () => null },
);

type Proposal = Extract<RevisionResult, { kind: "proposal" }> & {
  previewBase?: Itinerary;
  requirements?: string[];
  manual?: boolean;
  timing?: boolean;
  scheduleIssues?: Warning[];
};
type Pending = { itinerary: Itinerary; expectedRevision: number; mutationId: string };
const DRAFT_KEY = "voyager:draft:v1";
const PENDING_KEY = "voyager:pending:v1";
const quickSuggestions = ["Reduce walking", "Find cheaper options", "Add coffee break"];
export function TripWorkspace({
  initial,
  savedPlan,
  readOnly = false,
  onDraftChange,
  subscribe = true,
}: {
  initial: Itinerary;
  savedPlan?: Plan;
  readOnly?: boolean;
  onDraftChange?: (trip: Itinerary) => void;
  subscribe?: boolean;
}) {
  const router = useRouter();
  const session = useSession();
  const notify = useNotify();
  const [trip, setTrip] = useState(() => toItinerary(initial));
  const [plan, setPlan] = useState<Plan | null>(savedPlan ?? null);
  const [dayIndex, setDayIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [revising, setRevising] = useState(false);
  const [error, setError] = useState("");
  const [revisionError, setRevisionError] = useState("");
  const revisionInputVersion = useRef(0);
  const feedbackInput = useRef<HTMLInputElement>(null);
  const [feedback, setFeedback] = useState("");
  const [scope, setScope] = useState("current");
  const [selectedDays, setSelectedDays] = useState<string[]>([]);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [proposalError, setProposalError] = useState("");
  const [undo, setUndo] = useState<RevisionUndo | null>(null);
  const pendingSuccess = useRef<{ id: string; done: (confirmed: Itinerary) => void } | null>(null);
  const [detail, setDetail] = useState<Activity | null>(null);
  const [alternative, setAlternative] = useState<{
    dayId: string;
    activityId: string;
    baseTrip: Itinerary;
  } | null>(null);
  const [alternativeError, setAlternativeError] = useState("");
  const [editor, setEditor] = useState<{ activity?: Activity; dayId: string } | null>(null);
  const [remove, setRemove] = useState<Activity | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [newTitle, setNewTitle] = useState(initial.title);
  const [route, setRoute] = useState<(RouteResult & { signature: string }) | null>(null);
  const [routeReport, setRouteReport] = useState<{ signature: string; state: RouteState } | null>(
    null,
  );
  const [pending, setPending] = useState<Pending | null>(null);
  const [remote, setRemote] = useState<Plan | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  const latest = useRef({ trip, plan, pending, busy });
  latest.current = { trip, plan, pending, busy };
  const createId = useRef(crypto.randomUUID());
  const previousProfile = useRef(session.profile?.uid);
  const role = plan && session.profile ? plan.members[session.profile.uid]?.role : null;
  const editable = !readOnly && (!plan || role === "owner" || role === "editor");
  const locked = busy || revising || Boolean(pending);
  const day = trip.days[Math.min(dayIndex, trip.days.length - 1)];
  const estimates = useMemo(
    () => dayCommutes(day, trip.input.transport),
    [day, trip.input.transport],
  );
  const routeSignature = commuteSignature(
    day.activities,
    estimates.map((leg) => leg.mode),
  );
  const currentRoute = route?.signature === routeSignature ? route : null;
  const routeState: RouteState =
    session.mode !== "connected"
      ? { status: "local" }
      : routeReport?.signature === routeSignature
        ? routeReport.state
        : { status: "loading" };
  const commutes = estimates.map((estimate) => {
    const leg =
      currentRoute?.status === "live"
        ? currentRoute.legs.find(
            (leg) => leg.fromId === estimate.fromId && leg.toId === estimate.toId,
          )
        : undefined;
    return leg
      ? { ...estimate, minutes: leg.minutes, meters: leg.meters, source: "google" as const }
      : estimate;
  });
  const cost = totals(trip);
  const issues = warnings(trip, currentRoute?.legs, true).filter(
    (issue) =>
      session.mode !== "connected" ||
      issue.code !== "travel" ||
      (currentRoute?.status === "live" && issue.dayId === day.id),
  );
  const routeChanged = useCallback(
    (value: RouteResult | null, signature: string, state?: RouteState) => {
      setRoute(value ? { ...value, signature } : null);
      setRouteReport({
        signature,
        state: state ?? { status: value?.status === "live" ? "ready" : "local" },
      });
    },
    [],
  );
  const planId = plan?.id;
  useEffect(() => {
    document.title = `${trip.title} · Voyager`;
  }, [trip.title]);

  const receive = useCallback((incoming: Plan) => {
    const current = latest.current;
    if (incoming.revision <= (current.plan?.revision ?? 0)) return;
    if (current.pending && incoming.receipts.includes(current.pending.mutationId)) return;
    if (current.pending || current.busy) {
      setRemote(incoming);
      return;
    }
    setPlan(incoming);
    setTrip(toItinerary(incoming));
  }, []);
  useEffect(() => {
    if (!planId || readOnly || !subscribe) return;
    let unsubscribe: (() => void) | undefined;
    let active = true;
    let polling = false;
    const id = planId;
    async function poll() {
      if (!active || polling || document.hidden) return;
      polling = true;
      try {
        const result = await api<{ plan?: Plan }>(
          `plans/${id}?knownRevision=${latest.current.plan?.revision ?? 0}`,
        );
        if (active && result.plan) receive(result.plan);
      } catch (error) {
        if (active && error instanceof ApiError && [401, 403, 404].includes(error.status))
          setError(error.message);
      } finally {
        polling = false;
      }
    }
    if (session.mode === "connected") {
      void Promise.all([import("@/lib/client/firestore"), import("firebase/firestore")])
        .then(([client, firestore]) => {
          if (active)
            unsubscribe = firestore.onSnapshot(
              firestore.doc(client.firebaseDatabase(), "plans", id),
              (snapshot) => {
                if (!active) return;
                if (snapshot.exists()) {
                  if (snapshot.data().revision > (latest.current.plan?.revision ?? 0)) void poll();
                } else setError("This trip was deleted or is no longer available.");
              },
              () => {
                if (active)
                  setError(
                    "Live updates paused. Your current work is kept here. Reopen the trip to check your access.",
                  );
              },
            );
        })
        .catch((error) => {
          if (active) setError(readableError(error));
        });
    }
    const timer = session.mode === "demo" ? setInterval(() => void poll(), 4000) : null;
    const focus = () => void poll();
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", focus);
    return () => {
      active = false;
      unsubscribe?.();
      if (timer) clearInterval(timer);
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", focus);
    };
  }, [planId, readOnly, subscribe, session.mode, receive]);
  useEffect(() => {
    if (!savedPlan) return;
    let active = true;
    const controller = new AbortController();
    try {
      const stored = sessionStorage.getItem(PENDING_KEY);
      if (!stored) return;
      const value = JSON.parse(stored) as Pending & { uid: string };
      if (value.itinerary?.id === savedPlan.id && value.uid === session.profile?.uid) {
        const recovered = { ...value, itinerary: itinerarySchema.parse(value.itinerary) };
        if (needsPlaceRefresh(recovered.itinerary)) {
          queueMicrotask(() => {
            if (!active) return;
            void api<{ itinerary: Itinerary }>("places/refresh", {
              method: "POST",
              body: { itinerary: recovered.itinerary },
              timeout: 90000,
              signal: controller.signal,
            })
              .then(({ itinerary }) => {
                if (
                  !active ||
                  latest.current.pending?.mutationId !== recovered.mutationId ||
                  latest.current.busy
                )
                  return;
                setTrip(itinerary);
                setPending({ ...recovered, itinerary });
              })
              .catch((error) => {
                if (active) setError(readableError(error));
              });
          });
        }
        setTrip(recovered.itinerary);
        setPending(recovered);
        if (value.expectedRevision !== savedPlan.revision) setRemote(savedPlan);
        setError("Your unsaved edit was recovered. Retry saving or review the latest trip.");
      }
    } catch {
      sessionStorage.removeItem(PENDING_KEY);
    }
    return () => {
      active = false;
      controller.abort();
    };
    // Recovery is scoped to the loaded trip and authenticated account.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedPlan?.id, session.profile?.uid]);
  useEffect(() => {
    if (!plan && !readOnly) {
      try {
        sessionStorage.setItem(DRAFT_KEY, JSON.stringify(googleReferences(trip)));
      } catch {
        setError(
          "This browser couldn't retain your draft. Keep this tab open until you've saved the trip.",
        );
      }
      onDraftChange?.(trip);
    }
  }, [trip, plan, readOnly, onDraftChange]);
  useEffect(() => {
    if (!pending) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [pending]);
  useEffect(() => {
    if (previousProfile.current && !session.profile)
      setError("You're signed out. Sign in again to save this trip.");
    previousProfile.current = session.profile?.uid;
  }, [session.profile]);

  function keepPending(value: Pending | null) {
    if (!value) pendingSuccess.current = null;
    setPending(value);
    try {
      if (value)
        sessionStorage.setItem(
          PENDING_KEY,
          JSON.stringify({
            ...value,
            itinerary: googleReferences(value.itinerary),
            uid: session.profile?.uid,
          }),
        );
      else sessionStorage.removeItem(PENDING_KEY);
    } catch {
      notify("Keep this tab open: your browser couldn't retain the unsaved edit.", "error");
    }
  }
  async function sendPending(value: Pending) {
    setBusy(true);
    setError("");
    try {
      const result = await api<{ plan: Plan }>(`plans/${value.itinerary.id}`, {
        method: "PATCH",
        body: value,
      });
      setPlan(result.plan);
      setTrip(toItinerary(result.plan));
      if (pendingSuccess.current?.id === value.mutationId)
        pendingSuccess.current.done(toItinerary(result.plan));
      keepPending(null);
      setRemote(null);
      notify("Trip saved.");
    } catch (error) {
      setError(readableError(error));
      if (error instanceof ApiError && error.code === "CONFLICT") {
        try {
          const result = await api<{ plan: Plan }>(`plans/${value.itinerary.id}`);
          setRemote(result.plan);
        } catch {}
      }
      throw error;
    } finally {
      setBusy(false);
    }
  }
  async function commit(next: Itinerary, onSuccess?: (confirmed: Itinerary) => void) {
    if (!editable) throw new Error("You no longer have permission to edit this trip.");
    if (latest.current.pending)
      throw new Error(
        "An earlier edit is waiting to save. Close this dialog, then retry saving or discard that edit first.",
      );
    if (latest.current.busy)
      throw new Error("A change is still saving. Wait a moment and try again.");
    const clean = itinerarySchema.parse(next);
    if (!plan) {
      const changed = {
        ...clean,
        revision: trip.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      setTrip(changed);
      onSuccess?.(changed);
      notify("Draft updated.");
      return;
    }
    const value = {
      itinerary: clean,
      expectedRevision: plan.revision,
      mutationId: crypto.randomUUID(),
    };
    setTrip(clean);
    pendingSuccess.current = onSuccess ? { id: value.mutationId, done: onSuccess } : null;
    keepPending(value);
    await sendPending(value);
  }
  async function saveNew(force = false, source = trip) {
    if (!session.profile && !force) {
      setAuthOpen(true);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await api<{ plan: Plan }>("plans", {
        method: "POST",
        body: { itinerary: toItinerary(source), mutationId: createId.current },
      });
      sessionStorage.removeItem(DRAFT_KEY);
      keepPending(null);
      setPlan(result.plan);
      setTrip(toItinerary(result.plan));
      notify("Trip saved to your account.");
      router.push(`/trips/${result.plan.id}`);
    } catch (error) {
      setError(readableError(error));
    } finally {
      setBusy(false);
    }
  }
  function clearRevisionError() {
    revisionInputVersion.current++;
    setRevisionError("");
  }
  function updateFeedback(value: string) {
    clearRevisionError();
    setFeedback(value);
  }
  function chooseAlternative(activity: Activity) {
    if (locked || !editable) return;
    const targetDay = trip.days.find((item) => item.activities.some((a) => a.id === activity.id));
    if (!targetDay) return;
    setError("");
    setAlternativeError("");
    setDetail(null);
    setAlternative({ dayId: targetDay.id, activityId: activity.id, baseTrip: trip });
  }
  async function acceptAlternative(selectedKey: string) {
    if (!alternative) return;
    setAlternativeError("");
    try {
      if (locked) throw new Error("Finish saving the previous change before replacing a place.");
      if (latest.current.trip !== alternative.baseTrip)
        throw new Error(
          "This trip changed while you were choosing. Close and reopen the alternatives to review the latest itinerary.",
        );
      const next = previewAlternative(
        alternative.baseTrip,
        alternative.dayId,
        alternative.activityId,
        selectedKey,
      );
      await commit(next, () => {
        setAlternative(null);
        notify("Alternative applied. Visit times and budget updated.");
      });
    } catch (error) {
      setAlternativeError(readableError(error));
    }
  }
  async function requestRevision() {
    if (locked || !editable) return;
    const reportError = setRevisionError;
    reportError("");
    const version = revisionInputVersion.current;
    const isCurrent = () => revisionInputVersion.current === version;
    const days =
      scope === "current"
        ? [day.id]
        : scope === "all"
          ? trip.days.map((item) => item.id)
          : selectedDays;
    if (!days.length) {
      reportError("Choose at least one day to update.");
      return;
    }
    if (!feedback.trim()) {
      reportError(
        "Describe what you'd like to change, such as “Make the second day more relaxed.”",
      );
      return;
    }
    setRevising(true);
    try {
      const result = await api<RevisionResult>("planner/revise", {
        method: "POST",
        body: {
          itinerary: toItinerary(trip),
          dayIds: days,
          feedback,
        },
      });
      if (!isCurrent()) return;
      if (result.kind !== "proposal") {
        reportError(result.message);
        return;
      }
      setProposalError("");
      setProposal({
        ...result,
        previewBase: trip,
        requirements: [feedback],
      });
    } catch (error) {
      if (isCurrent()) reportError(readableError(error));
    } finally {
      setRevising(false);
    }
  }
  async function refineProposal(note: string, signal: AbortSignal) {
    if (!proposal?.previewBase || !proposal.requirements || !editable || locked) return false;
    setProposalError("");
    try {
      const result = await api<RevisionResult>("planner/revise", {
        method: "POST",
        signal,
        body: {
          itinerary: proposal.previewBase,
          dayIds: proposal.dayIds,
          feedback: note,
          refinement: refinementContext(proposal, proposal.requirements),
        },
      });
      if (signal.aborted) return false;
      if (result.kind !== "proposal") {
        return result.message;
      }
      setProposal((current) =>
        current !== proposal
          ? current
          : {
              ...proposal,
              ...result,
              dayIds: proposal.dayIds,
              review: { ...proposal.review, ...result.review },
              requirements: [...proposal.requirements!, note],
            },
      );
      return true;
    } catch (error) {
      return signal.aborted ? false : readableError(error);
    }
  }
  async function acceptProposal() {
    if (!proposal) return;
    try {
      const next = mergeProposal(trip, proposal.proposal, proposal.dayIds, proposal.baseRevision);
      const conflict = !proposal.manual && checkAppointments(trip, next);
      if (conflict) throw new Error(conflict);
      await commit(next, (confirmed) => {
        if (!proposal.manual)
          setUndo({
            tripId: trip.id,
            days: trip.days
              .filter((d) => proposal.dayIds.includes(d.id))
              .map((before) => ({
                before,
                applied: next.days.find((d) => d.id === before.id)!,
                confirmed: confirmed.days.find((d) => d.id === before.id)!,
              })),
          });
        setProposal(null);
        setFeedback("");
      });
    } catch (error) {
      setProposalError(readableError(error));
    }
  }
  async function undoLastRevision() {
    if (!undo || locked || !editable) return;
    try {
      const result = undoRevision(trip, undo);
      const done = () => {
        setUndo(null);
        if (result.conflicts.length)
          setError("Undo conflict. Kept your newer edits to " + result.conflicts.join(", ") + ".");
        else {
          setError("");
          notify("LLM changes undone.");
        }
      };
      if (JSON.stringify(result.trip.days) === JSON.stringify(trip.days)) done();
      else await commit(result.trip, done);
    } catch (error) {
      setError(readableError(error));
    }
  }
  function reorder(from: number, to: number) {
    if (
      from < 0 ||
      to < 0 ||
      from === to ||
      from >= day.activities.length ||
      to >= day.activities.length ||
      locked
    )
      return;
    const next = {
      ...trip,
      days: trip.days.map((item) =>
        item.id === day.id
          ? {
              ...item,
              activities: reflowDay(
                arrayMove(item.activities, from, to),
                item.activities[0]?.startTime,
                currentRoute?.legs,
                item.transport ?? trip.input.transport,
                item.transferModes,
              ),
            }
          : item,
      ),
    };
    const nextCommutes = dayCommutes(
      next.days.find((item) => item.id === day.id)!,
      trip.input.transport,
    );
    const scheduleIssues = reorderWarnings(
      trip,
      next,
      day.id,
      nextCommutes.flatMap((leg) =>
        leg.minutes !== null && leg.meters !== null
          ? [{ ...leg, minutes: leg.minutes, meters: leg.meters }]
          : [],
      ),
    );
    if (!scheduleIssues.length) {
      void commit(next).catch((error) => setError(readableError(error)));
      return;
    }
    setProposal({
      kind: "proposal",
      proposal: next,
      dayIds: [day.id],
      baseRevision: trip.revision,
      summary:
        "This order has a scheduling conflict. Check the affected visits before applying it. Travel gaps include a 5-minute buffer, with at least 20 minutes reserved between stops.",
      manual: true,
      scheduleIssues,
    });
    setProposalError("");
  }
  function changeTransport(fromId: string, toId: string, mode: TransportMode) {
    if (!editable || locked) return;
    try {
      const index = day.activities.findIndex(
        (activity, index) => activity.id === fromId && day.activities[index + 1]?.id === toId,
      );
      if (index < 0) return;
      const selected = setTransferMode(day, fromId, toId, mode);
      const updated = rescheduleCommutes(
        selected,
        dayCommutes(selected, trip.input.transport),
        index,
      );
      void commit(
        { ...trip, days: trip.days.map((item) => (item.id === day.id ? updated : item)) },
        () => notify("Transport and following visit times updated."),
      ).catch((error) => setError(readableError(error)));
    } catch (error) {
      setError(readableError(error));
    }
  }
  function changeDayTransport(mode: TransportMode) {
    if (!editable || locked) return;
    try {
      const selected = { ...day, transport: mode, transferModes: [] };
      const updated = rescheduleCommutes(selected, dayCommutes(selected, trip.input.transport));
      void commit(
        { ...trip, days: trip.days.map((item) => (item.id === day.id ? updated : item)) },
        () => notify("Transport and following visit times updated."),
      ).catch((error) => setError(readableError(error)));
    } catch (error) {
      setError(readableError(error));
    }
  }
  function reviewTravelTimes() {
    if (!editable || locked || day.activities.length < 2) return;
    if (session.mode === "connected" && routeState.status !== "ready") {
      notify("Wait for Google Maps travel times before fitting the schedule.", "info");
      return;
    }
    try {
      const updated = fitCommuteSchedule(day, commutes);
      if (
        updated.activities.every(
          (activity, index) => activity.startTime === day.activities[index].startTime,
        )
      ) {
        notify("Your current times already allow for these transfers.");
        return;
      }
      const next = {
        ...trip,
        days: trip.days.map((item) => (item.id === day.id ? updated : item)),
      };
      setProposal({
        kind: "proposal",
        proposal: next,
        dayIds: [day.id],
        baseRevision: trip.revision,
        summary:
          "Review the later start times needed for your selected transport and a 5-minute buffer per transfer. Visits and locked times are kept.",
        manual: true,
        timing: true,
        scheduleIssues: warnings(next, currentRoute?.legs, true).filter(
          (issue) =>
            issue.dayId === day.id && ["closed", "hours", "overlap", "travel"].includes(issue.code),
        ),
      });
      setProposalError("");
    } catch (error) {
      setError(readableError(error));
    }
  }
  async function saveActivity(activity: Activity, targetDay: string) {
    if (
      trip.days.find((item) => item.id === targetDay)!.activities.length >= 12 &&
      !trip.days
        .find((item) => item.id === targetDay)!
        .activities.some((item) => item.id === activity.id)
    )
      throw new Error(
        "Each day supports up to 12 activities. Choose another day or remove one first.",
      );
    const existingDay = trip.days.find((item) =>
      item.activities.some((candidate) => candidate.id === activity.id),
    );
    const next = {
      ...trip,
      days: trip.days.map((item) => {
        let activities = item.activities;
        if (item.id === targetDay)
          activities =
            existingDay?.id === targetDay
              ? activities.map((candidate) => (candidate.id === activity.id ? activity : candidate))
              : [...activities, activity].sort((a, b) => a.startTime.localeCompare(b.startTime));
        else activities = activities.filter((candidate) => candidate.id !== activity.id);
        return { ...item, activities };
      }),
    };
    await commit(next);
  }
  function updatedAccess(value: Plan) {
    setPlan(value);
    setTrip(toItinerary(value));
  }
  async function loadRemote() {
    if (!remote) return;
    setPlan(remote);
    setTrip(toItinerary(remote));
    keepPending(null);
    setRemote(null);
    setError("");
    setConflictOpen(false);
    setProposal(null);
  }
  async function copyConflict() {
    createId.current = crypto.randomUUID();
    const draft = {
      ...trip,
      id: crypto.randomUUID(),
      title: `${trip.title} (my version)`,
      revision: 0,
    };
    await saveNew(false, draft);
    setConflictOpen(false);
  }

  const content = (
    <div className="page trip-page">
      <header className="trip-heading">
        <div>
          <div className="trip-title-row">
            <h1>{trip.title}</h1>
            {editable && !locked ? (
              <button
                className="icon-button rename-button"
                type="button"
                aria-label="Rename trip"
                onClick={() => {
                  setNewTitle(trip.title);
                  setRenameOpen(true);
                }}
              >
                <Pencil size={17} />
              </button>
            ) : null}
          </div>
          <div className="trip-meta">
            <span>
              <CalendarDays size={17} />
              {localDate(trip.input.startDate)}–
              {localDate(trip.input.endDate, { month: "short", day: "numeric", year: "numeric" })}
            </span>
            <span>
              <Users size={17} />
              {trip.input.travelers} {trip.input.travelers === 1 ? "traveler" : "travelers"}
            </span>
            <span className="save-status">
              {readOnly || (plan && !editable) ? (
                <>
                  <LockKeyhole size={14} />
                  View only
                </>
              ) : pending ? (
                <>
                  <WifiOff size={14} />
                  Unsaved changes
                </>
              ) : plan ? (
                <>
                  <Check size={14} />
                  Saved
                </>
              ) : (
                "Unsaved trip"
              )}
            </span>
          </div>
        </div>
        <div className="trip-actions">
          {!plan && !readOnly ? (
            <Button variant="secondary" onClick={() => void saveNew()} busy={busy}>
              <Bookmark size={17} />
              Save trip
            </Button>
          ) : null}
          {plan && role === "owner" ? (
            <Button variant="secondary" onClick={() => setShareOpen(true)} disabled={locked}>
              <Share2 size={17} />
              Share
            </Button>
          ) : null}
          {readOnly ? (
            <Button variant="secondary" onClick={() => router.push("/")}>
              Plan my own trip
              <ArrowRight size={16} />
            </Button>
          ) : null}
        </div>
      </header>
      {trip.generationMethod === "basic" ? (
        <ErrorNotice
          variant="basic-plan"
          message="AI planning was unavailable. This draft uses retrieved places. Review costs and your dietary, mobility, or other requests before traveling."
        />
      ) : null}
      {error ? (
        <div className="workspace-error">
          <ErrorNotice message={error} />
          {pending ? (
            <div className="recovery-actions">
              {remote ? (
                <Button variant="secondary" onClick={() => setConflictOpen(true)}>
                  Review versions
                </Button>
              ) : (
                <Button
                  variant="secondary"
                  busy={busy}
                  onClick={() => void sendPending(pending).catch(() => {})}
                >
                  Retry saving
                </Button>
              )}
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  if (plan) {
                    setTrip(toItinerary(remote ?? plan));
                    if (remote) setPlan(remote);
                    keepPending(null);
                    setRemote(null);
                    setError("");
                    setProposal(null);
                  }
                }}
              >
                Discard local edit
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="trip-navigation">
        <div className="day-tabs" aria-label="Travel days">
          {trip.days.map((item, index) => (
            <button
              type="button"
              key={item.id}
              className={`day-tab ${index === dayIndex ? "selected" : ""}`}
              aria-pressed={index === dayIndex}
              onClick={() => {
                if (index !== dayIndex) clearRevisionError();
                setDayIndex(index);
              }}
            >
              <strong>Day {index + 1}</strong>
              <span>
                {localDate(item.date, { weekday: "short", month: "short", day: "numeric" })}
              </span>
            </button>
          ))}
        </div>
        <div className="budget-overview">
          <div>
            <Wallet size={19} />
            <span>
              {cost.estimates[dayIndex]?.unknown ? "Known day costs" : "Day estimate"}
              <strong>
                {cost.estimates[dayIndex]?.known
                  ? moneyRange(
                      cost.days[dayIndex] ?? 0,
                      cost.daysMax[dayIndex] ?? null,
                      trip.input.currency,
                    )
                  : "Not available"}
              </strong>
            </span>
          </div>
          <div>
            <span>
              {cost.unknown ? "Known trip costs / group budget" : "Trip estimate / group budget"}
              <strong className={cost.total > cost.budget ? "danger-text" : ""}>
                {cost.known
                  ? moneyRange(cost.total, cost.totalMax, trip.input.currency)
                  : "Not available"}
                <small> / {money(cost.budget, trip.input.currency)}</small>
              </strong>
            </span>
          </div>
        </div>
      </div>
      <div className="workspace-grid">
        <Timeline
          trip={trip}
          day={day}
          dayIndex={dayIndex}
          editable={editable}
          busy={locked}
          selectedId={detail?.id ?? null}
          commutes={commutes}
          routeState={routeState}
          onTransportChange={changeTransport}
          onReviewTravelTimes={reviewTravelTimes}
          onSelect={setDetail}
          onEdit={(activity) => setEditor({ activity, dayId: day.id })}
          onAdd={() => setEditor({ dayId: day.id })}
          onRemove={setRemove}
          onReorder={reorder}
          onReplace={chooseAlternative}
          onToggleLock={(activity) =>
            void commit({
              ...trip,
              days: trip.days.map((d) =>
                d.id === day.id
                  ? {
                      ...d,
                      activities: d.activities.map((a) =>
                        a.id === activity.id ? { ...a, keepPlaceAndTime: !a.keepPlaceAndTime } : a,
                      ),
                    }
                  : d,
              ),
            }).catch((e) => setError(readableError(e)))
          }
        />
        <MapPanel
          activities={day.activities}
          initialMode={trip.input.transport}
          commutes={estimates}
          editable={editable}
          busy={locked}
          onTransportChange={changeDayTransport}
          selectedId={detail?.id ?? null}
          onSelect={setDetail}
          onRoute={routeChanged}
        />
      </div>
      {issues.length ? (
        <details className="trip-warnings">
          <summary>
            <AlertTriangle size={17} />
            <span>
              {issues.length} {issues.length === 1 ? "detail" : "details"} to check
            </span>
            <ChevronDown size={16} />
          </summary>
          <ul>
            {issues.map((issue, index) => (
              <li key={index}>{issue.message}</li>
            ))}
          </ul>
        </details>
      ) : null}
      {editable ? (
        <section className="revision-bar" aria-labelledby="revision-heading">
          <div className="revision-intro">
            <h2 id="revision-heading">Adjust your itinerary</h2>
            {undo?.tripId === trip.id && (
              <Button variant="secondary" disabled={locked} onClick={() => void undoLastRevision()}>
                Undo LLM changes
              </Button>
            )}
          </div>
          <form
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void requestRevision();
            }}
          >
            <div className="revision-input-row">
              <div className="revision-field">
                <Input
                  ref={feedbackInput}
                  aria-describedby={revisionError ? "revision-message" : undefined}
                  id="revision-feedback"
                  aria-label="What would you like to change?"
                  value={feedback}
                  onChange={(event) => updateFeedback(event.target.value)}
                  placeholder="Less walking, more local food…"
                  disabled={locked}
                  maxLength={1200}
                />
                {revisionError && (
                  <div id="revision-message">
                    <ErrorNotice message={revisionError} />
                  </div>
                )}
                <span className="revision-suggestion-label" id="revision-suggestions">
                  Quick suggestions
                </span>
                <div
                  className="interest-options"
                  role="group"
                  aria-labelledby="revision-suggestions"
                >
                  {quickSuggestions.map((label) => (
                    <button
                      key={label}
                      type="button"
                      className="interest-chip"
                      disabled={locked}
                      onClick={() => {
                        updateFeedback(label);
                        feedbackInput.current?.focus();
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <AppSelect
                label="Revision scope"
                value={scope}
                onChange={(value) => {
                  clearRevisionError();
                  setScope(value);
                }}
                disabled={locked}
                options={[
                  { value: "current", label: `Day ${dayIndex + 1}` },
                  { value: "all", label: "Whole trip" },
                  { value: "selected", label: "Selected days" },
                ]}
              />
              <Button type="submit" busy={revising} disabled={busy || Boolean(pending)}>
                Review changes
                <ArrowRight size={16} />
              </Button>
            </div>
            {scope === "selected" ? (
              <fieldset className="revision-day-options">
                <legend className="sr-only">Days to revise</legend>
                {trip.days.map((item, index) => (
                  <label key={item.id}>
                    <input
                      type="checkbox"
                      checked={selectedDays.includes(item.id)}
                      onChange={(event) => {
                        clearRevisionError();
                        const checked = event.target.checked;
                        setSelectedDays((previous) =>
                          checked
                            ? [...previous, item.id]
                            : previous.filter((id) => id !== item.id),
                        );
                      }}
                    />
                    Day {index + 1}
                  </label>
                ))}
              </fieldset>
            ) : null}
          </form>
        </section>
      ) : null}
      {trip.limitations.length ? (
        <details className="limitations">
          <summary>About these recommendations</summary>
          <ul>
            {trip.limitations.map((limitation, index) => (
              <li key={index}>{limitation}</li>
            ))}
          </ul>
        </details>
      ) : null}
      {detail ? (
        <ActivityDetails
          key={detail.id}
          activity={detail}
          trip={trip}
          visitDate={day.date}
          onClose={() => setDetail(null)}
          onEdit={
            editable && !locked
              ? () => {
                  setEditor({ activity: detail, dayId: day.id });
                  setDetail(null);
                }
              : undefined
          }
        />
      ) : null}
      {alternative ? (
        <AlternativePicker
          trip={alternative.baseTrip}
          dayId={alternative.dayId}
          activityId={alternative.activityId}
          busy={busy}
          error={alternativeError}
          onClose={() => setAlternative(null)}
          onAccept={acceptAlternative}
        />
      ) : null}
      {editor ? (
        <ActivityEditor
          trip={trip}
          {...editor}
          onSave={saveActivity}
          onClose={() => setEditor(null)}
          busy={busy}
        />
      ) : null}
      {remove ? (
        <ConfirmDialog
          title={`Remove ${remove.name}?`}
          description="This activity will be removed from your itinerary. Your other stops stay in place."
          action="Remove activity"
          onClose={() => setRemove(null)}
          busy={busy}
          error={error}
          onConfirm={() => {
            const next = {
              ...trip,
              days: trip.days.map((item) => ({
                ...item,
                activities: item.activities.filter((activity) => activity.id !== remove.id),
              })),
            };
            void commit(next)
              .then(() => setRemove(null))
              .catch(() => {});
          }}
        />
      ) : null}
      {proposal ? (
        <ProposalDialog
          current={proposal.previewBase ?? trip}
          proposed={proposal.proposal}
          dayIds={proposal.dayIds}
          summary={proposal.summary}
          review={proposal.review}
          manual={proposal.manual}
          timing={proposal.timing}
          scheduleIssues={proposal.scheduleIssues}
          error={proposalError}
          onClose={() => setProposal(null)}
          onAccept={() => void acceptProposal()}
          onRefine={proposal.manual ? undefined : refineProposal}
          busy={busy}
        />
      ) : null}
      {authOpen ? (
        <AuthDialog onClose={() => setAuthOpen(false)} onSuccess={() => void saveNew(true)} />
      ) : null}
      {shareOpen && plan ? (
        <SharingDialog plan={plan} onUpdated={updatedAccess} onClose={() => setShareOpen(false)} />
      ) : null}
      {renameOpen ? (
        <Modal title="Rename trip" onClose={() => setRenameOpen(false)} busy={busy}>
          <form
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (!newTitle.trim()) return;
              void commit({ ...trip, title: newTitle.trim() })
                .then(() => setRenameOpen(false))
                .catch(() => {});
            }}
          >
            <label htmlFor="trip-name" className="standalone-label">
              Trip name
            </label>
            <Input
              id="trip-name"
              value={newTitle}
              onChange={(event) => setNewTitle(event.target.value)}
              maxLength={160}
              autoFocus
            />
            <div className="dialog-actions">
              <Button variant="secondary" onClick={() => setRenameOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" busy={busy} disabled={!newTitle.trim()}>
                Save name
              </Button>
            </div>
          </form>
        </Modal>
      ) : null}
      {conflictOpen && remote ? (
        <Modal
          title="Two versions, one trip"
          description="Your edit and a newer saved version are both available. Choose what to keep."
          onClose={() => setConflictOpen(false)}
          busy={busy}
        >
          <div className="comparison-grid conflict-comparison">
            <div>
              <h3>Your local edit</h3>
              <p>{trip.title}</p>
              <p>{trip.days.reduce((sum, item) => sum + item.activities.length, 0)} activities</p>
            </div>
            <div>
              <h3>Latest saved version</h3>
              <p>{remote.title}</p>
              <p>{remote.days.reduce((sum, item) => sum + item.activities.length, 0)} activities</p>
            </div>
          </div>
          <div className="dialog-actions">
            <Button variant="secondary" onClick={() => void loadRemote()}>
              Use latest version
            </Button>
            <Button onClick={() => void copyConflict()} busy={busy}>
              <Copy size={16} />
              Save my edit separately
            </Button>
          </div>
        </Modal>
      ) : null}
    </div>
  );
  return (
    <PlacePhotosProvider
      key={`${trip.id}:${session.profile?.uid ?? "guest"}`}
      enabled={session.mode === "connected" && !session.loading}
    >
      {content}
    </PlacePhotosProvider>
  );
}
