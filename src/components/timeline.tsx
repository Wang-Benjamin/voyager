"use client";
import { useMemo } from "react";
import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  closestCenter,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import * as Dropdown from "@radix-ui/react-dropdown-menu";
import {
  Plus,
  GripVertical,
  Clock3,
  Pencil,
  MoreHorizontal,
  ArrowUp,
  ArrowDown,
  Trash2,
  RefreshCw,
  MapPin,
  Utensils,
  Landmark,
  Trees,
  ShoppingBag,
  Camera,
  Footprints,
  LockKeyhole,
} from "lucide-react";
import { type Activity, type Itinerary, type RouteLeg, type TripDay } from "@/lib/domain/schema";
import { activityCostLabel, durationLabel, localDate } from "@/lib/domain/itinerary";
import { Button } from "./ui";

const categoryIcons = {
  food: Utensils,
  museum: Landmark,
  culture: Landmark,
  nature: Trees,
  shopping: ShoppingBag,
  sightseeing: Camera,
  other: MapPin,
};
const categoryLabels: Record<Activity["category"], string> = {
  food: "Food & drink",
  museum: "Museum",
  culture: "Culture",
  nature: "Nature",
  shopping: "Shopping",
  sightseeing: "Sightseeing",
  other: "Other",
};
type Props = {
  trip: Itinerary;
  day: TripDay;
  dayIndex: number;
  editable: boolean;
  busy: boolean;
  selectedId: string | null;
  routes: RouteLeg[];
  onSelect: (activity: Activity) => void;
  onEdit: (activity: Activity) => void;
  onAdd: () => void;
  onRemove: (activity: Activity) => void;
  onReorder: (from: number, to: number) => void;
  onReplace: (activity: Activity) => void;
  onToggleLock: (activity: Activity) => void;
};
function ActivityRow({ activity, index, ...props }: Props & { activity: Activity; index: number }) {
  const sortable = useSortable({ id: activity.id, disabled: !props.editable || props.busy });
  const Icon = categoryIcons[activity.category];
  return (
    <li
      ref={sortable.setNodeRef}
      style={{
        transform: CSS.Transform.toString(sortable.transform),
        transition: sortable.transition,
        zIndex: sortable.isDragging ? 10 : undefined,
      }}
      className={`timeline-item ${props.selectedId === activity.id ? "selected" : ""} ${sortable.isDragging ? "dragging" : ""}`}
    >
      <time className="activity-time">{activity.startTime}</time>
      <span className="timeline-stop">{index + 1}</span>
      <div className="activity-content">
        <div className="activity-topline">
          <span className="category-label">
            <Icon size={16} />
            {categoryLabels[activity.category]}
          </span>
          {props.editable ? (
            <div className="activity-controls">
              <button
                type="button"
                className="icon-button drag-handle"
                aria-label={`Drag ${activity.name}`}
                disabled={props.busy}
                {...sortable.attributes}
                {...sortable.listeners}
              >
                <GripVertical size={16} />
              </button>
              <Dropdown.Root>
                <Dropdown.Trigger
                  className="icon-button"
                  aria-label={`Options for ${activity.name}`}
                  disabled={props.busy}
                >
                  <MoreHorizontal size={19} />
                </Dropdown.Trigger>
                <Dropdown.Portal>
                  <Dropdown.Content className="dropdown-content" align="end" sideOffset={4}>
                    <Dropdown.Item
                      className="dropdown-item"
                      onSelect={() => props.onEdit(activity)}
                    >
                      <Pencil size={15} />
                      Edit or move
                    </Dropdown.Item>
                    <Dropdown.Item
                      className="dropdown-item"
                      disabled={index === 0}
                      onSelect={() => props.onReorder(index, index - 1)}
                    >
                      <ArrowUp size={15} />
                      Move up
                    </Dropdown.Item>
                    <Dropdown.Item
                      className="dropdown-item"
                      disabled={index === props.day.activities.length - 1}
                      onSelect={() => props.onReorder(index, index + 1)}
                    >
                      <ArrowDown size={15} />
                      Move down
                    </Dropdown.Item>
                    <Dropdown.Item
                      className="dropdown-item"
                      onSelect={() => props.onToggleLock(activity)}
                    >
                      <LockKeyhole size={15} />
                      {activity.keepPlaceAndTime ? "Unlock place and time" : "Keep place and time"}
                    </Dropdown.Item>
                    <Dropdown.Item
                      className="dropdown-item"
                      disabled={activity.keepPlaceAndTime}
                      onSelect={() => props.onReplace(activity)}
                    >
                      <RefreshCw size={16} />
                      Find an alternative
                    </Dropdown.Item>
                    <Dropdown.Separator className="dropdown-separator" />
                    <Dropdown.Item
                      className="dropdown-item danger-text"
                      onSelect={() => props.onRemove(activity)}
                    >
                      <Trash2 size={15} />
                      Remove activity
                    </Dropdown.Item>
                  </Dropdown.Content>
                </Dropdown.Portal>
              </Dropdown.Root>
            </div>
          ) : null}
        </div>
        <button className="activity-name" type="button" onClick={() => props.onSelect(activity)}>
          {activity.name}
        </button>
        {activity.description ? (
          <p className="activity-description">{activity.description}</p>
        ) : null}
        <div className="activity-metadata">
          {activity.keepPlaceAndTime && (
            <span>
              <LockKeyhole size={14} />
              Place and time locked
            </span>
          )}
          <span>
            <Clock3 size={14} />
            {durationLabel(activity.duration)} planned
          </span>
          <span>
            {activityCostLabel(activity, props.trip.input.travelers, props.trip.input.currency)}
          </span>
          {!activity.location ? (
            <span className="location-unverified">
              <MapPin size={13} />
              Verify location
            </span>
          ) : null}
        </div>
      </div>
    </li>
  );
}
export function Timeline(props: Props) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const ids = useMemo(
    () => props.day.activities.map((activity) => activity.id),
    [props.day.activities],
  );
  function dragEnd(event: DragEndEvent) {
    if (!event.over || event.active.id === event.over.id) return;
    props.onReorder(ids.indexOf(String(event.active.id)), ids.indexOf(String(event.over.id)));
  }
  return (
    <section className="timeline-panel" aria-labelledby="day-title">
      <header className="panel-heading">
        <div>
          <p className="day-date">
            {localDate(props.day.date, { weekday: "long", month: "short", day: "numeric" })}
          </p>
          <h2 id="day-title">{props.day.title}</h2>
        </div>
        {props.editable ? (
          <Button
            variant="ghost"
            className="small-button"
            onClick={props.onAdd}
            disabled={props.busy || props.day.activities.length >= 12}
          >
            <Plus size={17} />
            Add activity
          </Button>
        ) : null}
      </header>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={dragEnd}>
        <SortableContext items={ids} strategy={verticalListSortingStrategy}>
          <ol className="timeline-list">
            {props.day.activities.map((activity, index) => (
              <ActivityRow key={activity.id} {...props} activity={activity} index={index} />
            ))}
          </ol>
        </SortableContext>
      </DndContext>
      {!props.day.activities.length ? (
        <div className="day-empty">
          <MapPin size={30} />
          <h3>No activities yet</h3>
          <p>
            {props.editable
              ? "Add the first stop for this day."
              : "No activities are planned for this day."}
          </p>
        </div>
      ) : null}
      <div className="timeline-bottom">
        <span>
          <Footprints size={15} />
          {props.day.activities.length} stops
        </span>
        <span>Times are local to {props.trip.input.destination.split(",")[0]}</span>
      </div>
    </section>
  );
}
