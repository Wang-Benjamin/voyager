"use client";

import Link from "next/link";
import * as Dropdown from "@radix-ui/react-dropdown-menu";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ArrowDown,
  ArrowUp,
  CalendarDays,
  Copy,
  GripVertical,
  MapPin,
  MoreHorizontal,
  Trash2,
  Users,
} from "lucide-react";
import { localDate } from "@/lib/domain/itinerary";
import type { PlanSummary } from "@/lib/domain/schema";
import { Spinner } from "./ui";

function cardTitle(trip: PlanSummary) {
  const city = trip.input.destination.split(",")[0].trim();
  const oldDefault = `${city}, at your pace`;
  if (trip.title === oldDefault) return city;
  if (trip.title === `${oldDefault} (copy)`) return `${city} (copy)`;
  return trip.title;
}

export function SavedTripCard({
  trip,
  compact,
  index,
  count,
  busy,
  copying,
  onMove,
  onDuplicate,
  onDelete,
}: {
  trip: PlanSummary;
  compact: boolean;
  index: number;
  count: number;
  busy: boolean;
  copying: boolean;
  onMove: (offset: number) => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const sortable = useSortable({ id: trip.id, disabled: busy || count < 2 });
  const title = cardTitle(trip);
  const Title = compact ? "h3" : "h2";
  return (
    <li
      ref={sortable.setNodeRef}
      style={{
        transform: CSS.Translate.toString(sortable.transform),
        transition: sortable.transition,
      }}
      className={`saved-trip${sortable.isDragging ? " saved-trip-dragging" : ""}`}
    >
      {count > 1 ? (
        <button
          ref={sortable.setActivatorNodeRef}
          type="button"
          className="icon-button drag-handle saved-trip-grip"
          disabled={busy}
          {...sortable.attributes}
          {...sortable.listeners}
          aria-label={`Reorder ${title}`}
        >
          <GripVertical size={19} aria-hidden="true" />
        </button>
      ) : null}
      <div className="destination-tile" aria-hidden="true">
        <MapPin size={25} />
      </div>
      <div className="saved-trip-info">
        <Title className="saved-trip-title">
          <Link href={`/trips/${trip.id}`}>{title}</Link>
        </Title>
        {trip.input.destination !== title ? (
          <p className="saved-trip-destination">{trip.input.destination}</p>
        ) : null}
        <div className="saved-trip-meta">
          <span>
            <CalendarDays size={15} aria-hidden="true" />
            {localDate(trip.input.startDate)}–
            {localDate(trip.input.endDate, { month: "short", day: "numeric", year: "numeric" })}
          </span>
          <span>
            <Users size={15} aria-hidden="true" />
            {trip.input.travelers} {trip.input.travelers === 1 ? "traveler" : "travelers"}
          </span>
          <span>
            {trip.activityCount} {trip.activityCount === 1 ? "activity" : "activities"}
          </span>
          {trip.role !== "owner" ? <span>Shared · {trip.role}</span> : null}
        </div>
      </div>
      <Dropdown.Root>
        <Dropdown.Trigger
          className="icon-button"
          aria-label={`Options for ${title}`}
          disabled={busy}
        >
          {copying ? <Spinner /> : <MoreHorizontal size={20} aria-hidden="true" />}
        </Dropdown.Trigger>
        <Dropdown.Portal>
          <Dropdown.Content className="dropdown-content" align="end" sideOffset={5}>
            {count > 1 ? (
              <>
                <Dropdown.Item
                  className="dropdown-item"
                  disabled={index === 0}
                  onSelect={() => onMove(-1)}
                >
                  <ArrowUp size={16} aria-hidden="true" /> Move up
                </Dropdown.Item>
                <Dropdown.Item
                  className="dropdown-item"
                  disabled={index === count - 1}
                  onSelect={() => onMove(1)}
                >
                  <ArrowDown size={16} aria-hidden="true" /> Move down
                </Dropdown.Item>
                <Dropdown.Separator className="dropdown-separator" />
              </>
            ) : null}
            <Dropdown.Item className="dropdown-item" onSelect={onDuplicate}>
              <Copy size={16} aria-hidden="true" /> Duplicate
            </Dropdown.Item>
            {trip.role === "owner" ? (
              <Dropdown.Item className="dropdown-item danger-text" onSelect={onDelete}>
                <Trash2 size={16} aria-hidden="true" /> Delete trip
              </Dropdown.Item>
            ) : null}
          </Dropdown.Content>
        </Dropdown.Portal>
      </Dropdown.Root>
    </li>
  );
}
