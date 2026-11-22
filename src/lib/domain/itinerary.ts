import { toZonedTime } from "date-fns-tz";
import {
  itinerarySchema,
  type Activity,
  type Itinerary,
  type Plan,
  type PlanSummary,
  type RouteLeg,
  type Warning,
} from "./schema";

export function minorDigits(currency: string) {
  return (
    new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  );
}
export function toMinor(amount: number, currency: string) {
  return Math.round(amount * 10 ** minorDigits(currency));
}
export function money(amount: number, currency: string) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    maximumFractionDigits: minorDigits(currency),
  }).format(amount / 10 ** minorDigits(currency));
}
export function minutes(time: string) {
  const [hours, mins] = time.split(":").map(Number);
  return hours * 60 + mins;
}
export function clock(value: number) {
  const safe = Math.max(0, Math.min(1439, value));
  return `${Math.floor(safe / 60)
    .toString()
    .padStart(2, "0")}:${(safe % 60).toString().padStart(2, "0")}`;
}
export function durationLabel(value: number) {
  const h = Math.floor(value / 60);
  const m = value % 60;
  return h ? `${h}h${m ? ` ${m}m` : ""}` : `${m} min`;
}
export function activityCost(activity: Activity, travelers: number) {
  return activity.cost === null
    ? null
    : activity.cost * (activity.costBasis === "person" ? travelers : 1);
}
export function totals(trip: Itinerary) {
  const days = trip.days.map((day) =>
    day.activities.reduce(
      (sum, activity) => sum + (activityCost(activity, trip.input.travelers) ?? 0),
      0,
    ),
  );
  const unknown = trip.days
    .flatMap((day) => day.activities)
    .filter((activity) => activity.cost === null).length;
  const budget =
    toMinor(trip.input.budget, trip.input.currency) *
    (trip.input.budgetBasis === "person" ? trip.input.travelers : 1);
  return { days, total: days.reduce((sum, cost) => sum + cost, 0), unknown, budget };
}
export function warnings(trip: Itinerary, routes: RouteLeg[] = []): Warning[] {
  const result: Warning[] = [];
  const costs = totals(trip);
  if (costs.total > costs.budget)
    result.push({
      code: "budget",
      message: `The known estimate is ${money(costs.total - costs.budget, trip.input.currency)} over your group budget.`,
    });
  if (costs.unknown)
    result.push({
      code: "unknown-cost",
      message: `${costs.unknown} ${costs.unknown === 1 ? "activity has" : "activities have"} no cost estimate. The total is incomplete.`,
    });
  for (const day of trip.days) {
    const weekday = new Date(`${day.date}T12:00:00Z`).getUTCDay();
    for (const [index, activity] of day.activities.entries()) {
      const start = minutes(activity.startTime);
      const end = start + activity.duration;
      const next = day.activities[index + 1];
      if (!activity.location)
        result.push({
          code: "location",
          dayId: day.id,
          activityId: activity.id,
          message: `Verify the location of ${activity.name}.`,
        });
      if (end > 1440)
        result.push({
          code: "overlap",
          dayId: day.id,
          activityId: activity.id,
          message: `${activity.name} continues past midnight.`,
        });
      if (next) {
        const leg = routes.find((route) => route.fromId === activity.id && route.toId === next.id);
        if (end > minutes(next.startTime))
          result.push({
            code: "overlap",
            dayId: day.id,
            activityId: activity.id,
            message: `${activity.name} overlaps with ${next.name}.`,
          });
        else if (leg && end + leg.minutes > minutes(next.startTime))
          result.push({
            code: "travel",
            dayId: day.id,
            activityId: activity.id,
            message: `Allow about ${leg.minutes} minutes to reach ${next.name}.`,
          });
      }
      if (activity.hours) {
        const intervals = activity.hours.filter((hours) => hours.weekday === weekday);
        if (
          !intervals.some((hours) => start >= minutes(hours.opens) && end <= minutes(hours.closes))
        )
          result.push({
            code: "closed",
            dayId: day.id,
            activityId: activity.id,
            message: `${activity.name} may be closed at the scheduled time. Check its current hours.`,
          });
      }
    }
  }
  return result;
}

export function reflowDay(
  activities: Activity[],
  start = activities[0]?.startTime ?? "09:00",
): Activity[] {
  let cursor = minutes(start);
  return activities.map((activity) => {
    const changed = { ...activity, startTime: clock(cursor) };
    cursor += activity.duration + 20;
    return changed;
  });
}

export function mergeProposal(
  current: Itinerary,
  proposed: Itinerary,
  dayIds: string[],
  baseRevision: number,
): Itinerary {
  if (current.revision !== baseRevision)
    throw new Error(
      "This trip changed while your proposal was being prepared. Review the latest trip and try again.",
    );
  const selected = new Set(dayIds);
  if (!selected.size || dayIds.some((id) => !current.days.some((day) => day.id === id)))
    throw new Error("Select valid days to update.");
  const days = current.days.map((day) =>
    selected.has(day.id)
      ? (proposed.days.find((candidate) => candidate.id === day.id) ?? day)
      : day,
  );
  return itinerarySchema.parse({ ...current, days });
}

export function publicItinerary(plan: Plan): Itinerary {
  return itinerarySchema.parse({
    id: plan.id,
    title: plan.title,
    input: { ...plan.input, dietary: "", accessibility: "", notes: "" },
    timezone: plan.timezone,
    days: plan.days,
    limitations: plan.limitations,
    ...(plan.generationMethod ? { generationMethod: plan.generationMethod } : {}),
    schemaVersion: 1,
    revision: plan.revision,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  });
}
export function toItinerary(trip: Itinerary): Itinerary {
  return itinerarySchema.parse({
    id: trip.id,
    title: trip.title,
    input: trip.input,
    timezone: trip.timezone,
    days: trip.days,
    limitations: trip.limitations,
    ...(trip.generationMethod ? { generationMethod: trip.generationMethod } : {}),
    schemaVersion: trip.schemaVersion,
    revision: trip.revision,
    createdAt: trip.createdAt,
    updatedAt: trip.updatedAt,
  });
}
export function summary(plan: Plan, uid: string): PlanSummary {
  return {
    id: plan.id,
    title: plan.title,
    input: plan.input,
    updatedAt: plan.updatedAt,
    revision: plan.revision,
    role: plan.members[uid].role,
    activityCount: plan.days.reduce((sum, day) => sum + day.activities.length, 0),
  };
}
export function localDate(
  date: string,
  options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" },
) {
  return new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(
    new Date(`${date}T12:00:00Z`),
  );
}
export function todayAt(timezone: string) {
  const now = toZonedTime(new Date(), timezone);
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export function parseWeeklyHours(raw: string | null): Activity["hours"] {
  if (!raw) return null;
  if (raw === "24/7")
    return Array.from({ length: 7 }, (_, weekday) => ({
      weekday,
      opens: "00:00",
      closes: "23:59",
    }));
  const names = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
  const result: NonNullable<Activity["hours"]> = [];
  for (const part of raw.split(";")) {
    const match =
      /^\s*(Mo|Tu|We|Th|Fr|Sa|Su)(?:-(Mo|Tu|We|Th|Fr|Sa|Su))?\s+(\d{2}:\d{2})-(\d{2}:\d{2})\s*$/.exec(
        part,
      );
    if (!match || minutes(match[3]) >= minutes(match[4])) return null;
    let day = names.indexOf(match[1]);
    const end = names.indexOf(match[2] || match[1]);
    for (let count = 0; count < 7; count++, day = (day + 1) % 7) {
      result.push({ weekday: day, opens: match[3], closes: match[4] });
      if (day === end) break;
    }
  }
  return result;
}
