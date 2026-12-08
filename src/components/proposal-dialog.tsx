"use client";
import { Check } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { RevisionComparison } from "./revision-comparison";
import { type Itinerary, type DayReview } from "@/lib/domain/schema";
import { warnings, reorderWarnings } from "@/lib/domain/itinerary";
import { type Warning } from "@/lib/domain/schema";
import { Modal, Button, ErrorNotice, Input } from "./ui";

export function ProposalDialog({
  current,
  proposed,
  dayIds,
  summary,
  review,
  onAccept,
  onClose,
  busy,
  error,
  manual,
  timing,
  scheduleIssues,
  onRefine,
}: {
  current: Itinerary;
  proposed: Itinerary;
  dayIds: string[];
  summary: string;
  review?: Record<string, DayReview>;
  onAccept: () => void;
  onClose: () => void;
  busy: boolean;
  error?: string;
  manual?: boolean;
  timing?: boolean;
  scheduleIssues?: Warning[];
  onRefine?: (text: string, signal: AbortSignal) => Promise<boolean | string>;
}) {
  const [note, setNote] = useState("");
  const [refineError, setRefineError] = useState("");
  const [refining, setRefining] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  function close() {
    active.current?.abort();
    onClose();
  }
  async function refine() {
    if (!onRefine || busy || active.current || !note.trim()) return;
    const controller = new AbortController();
    active.current = controller;
    setRefineError("");
    setRefining(true);
    try {
      const result = await onRefine(note.trim(), controller.signal);
      if (controller.signal.aborted) return;
      if (typeof result === "string") setRefineError(result);
      else if (result) setNote("");
    } finally {
      if (!controller.signal.aborted) setRefining(false);
      active.current = null;
    }
  }
  const issues = manual
    ? (scheduleIssues ?? dayIds.flatMap((id) => reorderWarnings(current, proposed, id)))
    : warnings(proposed).filter((warning) => !warning.dayId || dayIds.includes(warning.dayId));
  return (
    <Modal
      title={
        timing
          ? "Review travel times"
          : manual
            ? "Review the new order"
            : "Review itinerary changes"
      }
      description={review && Object.values(review).some((d) => d.walking) ? undefined : summary}
      onClose={close}
      busy={busy}
      wide
    >
      {error ? <ErrorNotice message={error} /> : null}
      <div className="proposal-days">
        {proposed.days
          .filter((day) => dayIds.includes(day.id))
          .map((day) => (
            <section key={day.id}>
              <h3>
                Day {proposed.days.findIndex((item) => item.id === day.id) + 1} · {day.title}
              </h3>
              {!manual ? (
                <RevisionComparison
                  before={current.days.find((d) => d.id === day.id)!}
                  after={day}
                  review={review?.[day.id]}
                  currency={current.input.currency}
                />
              ) : (
                <div className="comparison-grid">
                  <div>
                    <h4>Current</h4>
                    {current.days
                      .find((item) => item.id === day.id)
                      ?.activities.map((activity) => (
                        <p key={activity.id}>
                          <time>{activity.startTime}</time>
                          <span>{activity.name}</span>
                        </p>
                      ))}
                  </div>
                  <div>
                    <h4>Proposed</h4>
                    {day.activities.map((activity) => (
                      <p key={activity.id}>
                        <time>{activity.startTime}</time>
                        <span>{activity.name}</span>
                      </p>
                    ))}
                  </div>
                </div>
              )}
            </section>
          ))}
      </div>
      {issues.length ? (
        <div className="warning-summary">
          <h4>Keep in mind</h4>
          <ul>
            {issues.map((issue, index) => (
              <li key={index}>{issue.message}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {onRefine && (
        <form
          className="revision-input-row"
          onSubmit={(e) => {
            e.preventDefault();
            void refine();
          }}
        >
          <div className="revision-field">
            <Input
              aria-describedby={refineError ? "refine-message" : undefined}
              aria-label="Refinement request"
              placeholder="What would you change about this suggestion?"
              value={note}
              onChange={(e) => {
                setRefineError("");
                setNote(e.target.value);
              }}
              maxLength={1200}
              disabled={busy || refining}
            />
            {refineError && (
              <div id="refine-message">
                <ErrorNotice message={refineError} />
              </div>
            )}
          </div>
          <Button variant="secondary" type="submit" disabled={busy || !note.trim()} busy={refining}>
            Refine suggestion
          </Button>
        </form>
      )}
      <div className="dialog-actions">
        <Button variant="secondary" onClick={close} disabled={busy}>
          Discard changes
        </Button>
        <Button onClick={onAccept} busy={busy} disabled={refining}>
          <Check size={17} />
          Apply changes
        </Button>
      </div>
    </Modal>
  );
}
