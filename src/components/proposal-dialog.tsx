"use client";
import { ArrowRight, Check } from "lucide-react";
import { type Itinerary } from "@/lib/domain/schema";
import { totals, money, warnings } from "@/lib/domain/itinerary";
import { Modal, Button, ErrorNotice } from "./ui";

export function ProposalDialog({
  current,
  proposed,
  dayIds,
  summary,
  onAccept,
  onClose,
  busy,
  error,
  manual,
}: {
  current: Itinerary;
  proposed: Itinerary;
  dayIds: string[];
  summary: string;
  onAccept: () => void;
  onClose: () => void;
  busy: boolean;
  error?: string;
  manual?: boolean;
}) {
  const before = totals(current);
  const after = totals(proposed);
  const issues = warnings(proposed).filter(
    (warning) => !warning.dayId || dayIds.includes(warning.dayId),
  );
  return (
    <Modal
      title={manual ? "Review the new order" : "A fresh take on your trip"}
      description={summary}
      onClose={onClose}
      busy={busy}
      wide
    >
      {error ? <ErrorNotice message={error} /> : null}
      <div className="proposal-cost">
        <span>Trip estimate</span>
        <span>
          {money(before.total, current.input.currency)}
          <ArrowRight size={16} />
          <strong>{money(after.total, current.input.currency)}</strong>
        </span>
      </div>
      <div className="proposal-days">
        {proposed.days
          .filter((day) => dayIds.includes(day.id))
          .map((day) => (
            <section key={day.id}>
              <h3>
                Day {proposed.days.findIndex((item) => item.id === day.id) + 1} · {day.title}
              </h3>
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
            </section>
          ))}
      </div>
      {issues.length ? (
        <div className="warning-summary">
          <h4>Keep in mind</h4>
          <ul>
            {issues.slice(0, 5).map((issue, index) => (
              <li key={index}>{issue.message}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="dialog-actions">
        <Button variant="secondary" onClick={onClose} disabled={busy}>
          Discard changes
        </Button>
        <Button onClick={onAccept} busy={busy}>
          <Check size={17} />
          Apply changes
        </Button>
      </div>
    </Modal>
  );
}
