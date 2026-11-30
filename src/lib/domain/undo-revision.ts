import type { Activity, Itinerary, TripDay } from "./schema";

export type RevisionUndo = {
  tripId: string;
  days: { before: TripDay; applied: TripDay; confirmed: TripDay }[];
};

// Source timestamps can change whenever a saved plan's Google places are refreshed.
const equal = (a: unknown, b: unknown) => {
  const encode = (value: unknown) =>
    JSON.stringify(value, (key, item) => (key === "retrievedAt" ? undefined : item));
  return encode(a) === encode(b);
};

export function undoRevision(current: Itinerary, record: RevisionUndo) {
  if (current.id !== record.tripId) throw new Error("This adjustment belongs to another trip.");
  const conflicts = new Set<string>();
  const currentIds = new Set(current.days.flatMap((day) => day.activities.map((a) => a.id)));
  const days = current.days.map((day) => {
    const change = record.days.find((entry) => entry.before.id === day.id);
    let title = day.title;
    if (change && change.before.title !== change.applied.title && title !== change.before.title) {
      if (title === change.confirmed.title) title = change.before.title;
      else conflicts.add(day.date + " title");
    }
    const activities = day.activities.flatMap((activity) => {
      const source = record.days.find((entry) =>
        entry.applied.activities.some((a) => a.id === activity.id),
      );
      if (!source) return [activity];
      const old = source.before.activities.find((a) => a.id === activity.id);
      const next = source.applied.activities.find((a) => a.id === activity.id);
      const saved = source.confirmed.activities.find((a) => a.id === activity.id);
      if (!next || !saved) return [activity];
      if (!old) {
        if (source.applied.id === day.id && equal(activity, saved)) return [];
        conflicts.add(activity.name + " (edited after it was added)");
        return [activity];
      }
      const restored = { ...activity };
      function restore<K extends keyof Activity>(key: K) {
        if (key === "keepPlaceAndTime") return;
        if (equal(old![key], next![key]) || equal(activity[key], old![key])) return;
        if (!equal(activity[key], saved![key])) {
          conflicts.add(activity.name + " (" + key + ")");
        } else if (key in old!) restored[key] = old![key];
        else delete restored[key];
      }
      for (const key of new Set([...Object.keys(old), ...Object.keys(next)]))
        restore(key as keyof Activity);
      return [restored];
    });
    if (!change) return { ...day, activities };
    const { before, applied } = change;
    for (const next of applied.activities) {
      const old = before.activities.find((a) => a.id === next.id);
      if (old && !equal(old, next) && !currentIds.has(old.id))
        conflicts.add(old.name + " (removed after Apply)");
    }

    // Undo only pairwise order changes made by Apply. Keep later ordering constraints.
    const oldIds = before.activities.map((a) => a.id);
    const appliedIds = applied.activities.map((a) => a.id);
    const shared = activities.filter((a) => oldIds.includes(a.id) && appliedIds.includes(a.id));
    const predecessors = new Map(shared.map((a) => [a.id, new Set<string>()]));
    for (const [i, a] of shared.entries()) {
      for (const b of shared.slice(i + 1)) {
        const oldA = oldIds.indexOf(a.id),
          oldB = oldIds.indexOf(b.id);
        const newA = appliedIds.indexOf(a.id),
          newB = appliedIds.indexOf(b.id);
        if (oldA > oldB && newA < newB) predecessors.get(a.id)!.add(b.id);
        else predecessors.get(b.id)!.add(a.id);
      }
    }
    const ordered: Activity[] = [];
    while (predecessors.size) {
      const available = activities.find((a) => predecessors.get(a.id)?.size === 0);
      if (!available) {
        conflicts.add(day.date + " activity order");
        break;
      }
      ordered.push(available);
      predecessors.delete(available.id);
      for (const deps of predecessors.values()) deps.delete(available.id);
    }
    let position = 0;
    const result = predecessors.size
      ? activities
      : activities.map((a) => (shared.includes(a) ? ordered[position++] : a));
    for (const [i, old] of before.activities.entries()) {
      if (appliedIds.includes(old.id)) continue;
      const existing = result.find((a) => a.id === old.id);
      if (existing) {
        if (!equal(existing, old)) conflicts.add(existing.name);
        continue;
      }
      const following = oldIds.slice(i + 1).find((id) => result.some((a) => a.id === id));
      const previous = oldIds
        .slice(0, i)
        .reverse()
        .find((id) => result.some((a) => a.id === id));
      const index = following
        ? result.findIndex((a) => a.id === following)
        : previous
          ? result.findIndex((a) => a.id === previous) + 1
          : Math.min(i, result.length);
      result.splice(index, 0, old);
    }
    return { ...day, title, activities: result };
  });
  return { trip: { ...current, days }, conflicts: [...conflicts] };
}
