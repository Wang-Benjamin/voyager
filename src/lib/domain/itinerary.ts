import { toZonedTime } from "date-fns-tz";
import {
  itinerarySchema,
  type Activity,
  type Itinerary,
  type Plan,
  type PlanSummary,
  type RouteLeg,
  type TripInput,
  type Warning,
  type TripDay,
  type PriceEstimate,
} from "./schema";
import { estimateCommute, transferModeFor, COMMUTE_HEURISTICS } from "./commute";
import { officialPriceLabel, type OfficialTicketQuote } from "./official-ticket-price";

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
export type ActivityPrice = Pick<
  Activity,
  | "cost"
  | "costRange"
  | "costBasis"
  | "costStatus"
  | "priceLevel"
  | "priceEstimate"
  | "officialTicket"
>;
export type ActivityPriceSource = "user" | "source" | "official" | "ai" | "estimated" | "unknown";

/** An official quote applies to its visit date; checkedAt records when it was obtained. */
export function usableOfficialTicket(
  activity: Pick<Activity, "officialTicket">,
  visitDate?: string,
): OfficialTicketQuote | null {
  const quote = activity.officialTicket;
  return quote && (visitDate === undefined || quote.visitDate === visitDate) ? quote : null;
}

export function estimateAmount(estimate: Pick<PriceEstimate, "min" | "max">): number {
  return Math.round((estimate.min + estimate.max) / 2);
}

export function activityPriceSource(
  activity: ActivityPrice,
  visitDate?: string,
): ActivityPriceSource {
  if (activity.costStatus === "user" && activity.cost != null) return "user";
  if (activity.costRange || activity.priceLevel === "PRICE_LEVEL_FREE") return "source";
  if (activity.costStatus === "source" && activity.cost != null) return "source";
  if (usableOfficialTicket(activity, visitDate)) return "official";
  if (activity.priceEstimate) return "ai";
  return activity.cost != null ? "estimated" : "unknown";
}

export function activityPriceBasis(
  activity: ActivityPrice,
  visitDate?: string,
): Activity["costBasis"] {
  const source = activityPriceSource(activity, visitDate);
  if (source === "official") return "person";
  return source === "ai" ? activity.priceEstimate!.basis : activity.costBasis;
}

export function activityCost(activity: ActivityPrice, travelers: number, visitDate?: string) {
  const range = activityCostRange(activity, travelers, "", visitDate);
  return range?.min ?? null;
}
export function activityCostRange(
  activity: ActivityPrice,
  travelers: number,
  currency: string,
  visitDate?: string,
) {
  const source = activityPriceSource(activity, visitDate);
  const factor = activityPriceBasis(activity, visitDate) === "person" ? travelers : 1;
  if (source === "user")
    return { min: activity.cost! * factor, max: activity.cost! * factor, currency };
  if (source === "source" && activity.costRange)
    return {
      min: activity.costRange.min * factor,
      max: activity.costRange.max === null ? null : activity.costRange.max * factor,
      currency: activity.costRange.currency,
    };
  if (source === "source" && activity.priceLevel === "PRICE_LEVEL_FREE")
    return { min: 0, max: 0, currency };
  if (source === "official") {
    const quote = activity.officialTicket!;
    if (quote.amount === 0 && quote.freeVisit)
      return { min: 0, max: 0, currency: currency || quote.currency };
    return { min: quote.amount * factor, max: quote.amount * factor, currency: quote.currency };
  }
  if (source === "ai") {
    const estimate = activity.priceEstimate!;
    const amount = estimateAmount(estimate) * factor;
    return { min: amount, max: amount, currency: estimate.currency };
  }
  if (activity.cost != null)
    return { min: activity.cost * factor, max: activity.cost * factor, currency };
  return null;
}
export function moneyRange(min: number, max: number | null, currency: string) {
  return max === null
    ? `${money(min, currency)}+`
    : min === max
      ? money(min, currency)
      : `${money(min, currency)}–${money(max, currency)}`;
}
const priceLevels = {
  PRICE_LEVEL_FREE: "Free",
  PRICE_LEVEL_INEXPENSIVE: "Inexpensive",
  PRICE_LEVEL_MODERATE: "Moderate",
  PRICE_LEVEL_EXPENSIVE: "Expensive",
  PRICE_LEVEL_VERY_EXPENSIVE: "Very expensive",
};
export function activityCostLabel(
  activity: ActivityPrice,
  travelers: number,
  currency: string,
  visitDate?: string,
) {
  const source = activityPriceSource(activity, visitDate);
  const range = activityCostRange(activity, travelers, currency, visitDate);
  if (!range)
    return activity.priceLevel
      ? `${priceLevels[activity.priceLevel]} · price unavailable`
      : "Price unavailable";
  if (
    source === "official" &&
    activity.officialTicket?.amount === 0 &&
    activity.officialTicket.freeVisit
  )
    return activity.officialTicket.freeVisit === "admission" ? "Free admission" : "Free to view";
  if (range.min === 0 && range.max === 0 && source !== "ai" && source !== "official") return "Free";
  const estimateLabel =
    source === "official"
      ? ` official ${officialPriceLabel(activity.officialTicket?.kind)}`
      : source === "ai"
        ? activity.priceEstimate?.scope === "official-menu"
          ? " menu estimate"
          : activity.priceEstimate?.scope === "official-website"
            ? " website estimate"
            : " estimate"
        : source === "estimated" || (source === "source" && activity.costRange)
          ? " est."
          : "";
  return `${moneyRange(range.min, range.max, range.currency)}${range.currency !== currency ? ` ${range.currency}` : ""}${estimateLabel} · ${travelers === 1 ? "1 traveler" : `group of ${travelers}`}`;
}
export function totals(trip: Itinerary) {
  const estimates = trip.days.map((day) => {
    let min = 0;
    let max: number | null = 0;
    let unknown = 0;
    for (const activity of day.activities) {
      const range = activityCostRange(
        activity,
        trip.input.travelers,
        trip.input.currency,
        day.date,
      );
      if (!range || range.currency !== trip.input.currency) {
        unknown++;
        continue;
      }
      min += range.min;
      max = max === null || range.max === null ? null : max + range.max;
    }
    return { min, max, unknown, known: day.activities.length - unknown };
  });
  const days = estimates.map((day) => day.min);
  const daysMax = estimates.map((day) => day.max);
  const unknown = estimates.reduce((sum, day) => sum + day.unknown, 0);
  const budget =
    toMinor(trip.input.budget, trip.input.currency) *
    (trip.input.budgetBasis === "person" ? trip.input.travelers : 1);
  return {
    days,
    daysMax,
    estimates,
    total: days.reduce((sum, cost) => sum + cost, 0),
    totalMax: daysMax.reduce<number | null>(
      (sum, cost) => (sum === null || cost === null ? null : sum + cost),
      0,
    ),
    known: estimates.reduce((sum, day) => sum + day.known, 0),
    unknown,
    budget,
  };
}
export function warnings(
  trip: Itinerary,
  routes: RouteLeg[] = [],
  includeEstimates = false,
): Warning[] {
  const result: Warning[] = [];
  const costs = totals(trip);
  if (costs.total > costs.budget)
    result.push({
      code: "budget",
      message: `The known estimate is ${money(costs.total - costs.budget, trip.input.currency)} over your group budget.`,
    });
  else if (costs.totalMax === null || costs.totalMax > costs.budget)
    result.push({
      code: "budget",
      message: "The upper end of the price estimate may exceed your group budget.",
    });
  if (costs.unknown)
    result.push({
      code: "unknown-cost",
      message: `${costs.unknown} ${costs.unknown === 1 ? "activity has" : "activities have"} no cost estimate in ${trip.input.currency}. The total is incomplete; prices in other currencies are excluded.`,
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
        const estimate = estimateCommute(
          activity,
          next,
          transferModeFor(day, activity.id, next.id, trip.input.transport),
        );
        const useEstimates =
          includeEstimates || Boolean(day.transferModes?.length || day.transport);
        const travel = leg?.minutes ?? (useEstimates ? estimate.minutes : null);
        const buffer = useEstimates ? estimate.bufferMinutes : 0;
        if (end > minutes(next.startTime))
          result.push({
            code: "overlap",
            dayId: day.id,
            activityId: activity.id,
            message: `${activity.name} overlaps with ${next.name}.`,
          });
        else if (travel !== null && end + travel + buffer > minutes(next.startTime))
          result.push({
            code: "travel",
            dayId: day.id,
            activityId: activity.id,
            message: `Allow about ${travel} minutes to reach ${next.name}${buffer ? `, plus a ${buffer}-minute buffer` : ""}.`,
          });
      }
      if (activity.hours) {
        const intervals = activity.hours.filter((hours) => hours.weekday === weekday);
        const window = intervals.find(
          (hours) => start >= minutes(hours.opens) && start < minutes(hours.closes),
        );
        if (!window)
          result.push({
            code: "closed",
            dayId: day.id,
            activityId: activity.id,
            message: `${activity.name} is closed at ${activity.startTime} according to the available hours.${intervals.length ? ` Opens ${intervals.map((hours) => `${hours.opens}–${hours.closes}`).join(", ")}.` : " No opening hours are listed for this day."}`,
          });
        else if (end > minutes(window.closes))
          result.push({
            code: "hours",
            dayId: day.id,
            activityId: activity.id,
            message: `${activity.name} closes at ${window.closes}, leaving ${durationLabel(minutes(window.closes) - start)} for your ${durationLabel(activity.duration)} visit.`,
          });
      }
    }
  }
  return result;
}

export function reflowDay(
  activities: Activity[],
  start = activities[0]?.startTime ?? "09:00",
  routes: RouteLeg[] = [],
  transport?: TripInput["transport"],
  transferModes?: TripDay["transferModes"],
): Activity[] {
  let cursor = minutes(start);
  return activities.map((activity, index) => {
    const changed = { ...activity, startTime: clock(cursor) };
    const next = activities[index + 1];
    const leg =
      next && routes.find((route) => route.fromId === activity.id && route.toId === next.id);
    const estimate =
      next && transport
        ? estimateCommute(
            activity,
            next,
            transferModeFor({ activities, transferModes }, activity.id, next.id, transport),
          )
        : null;
    const travel = leg?.minutes ?? estimate?.minutes ?? 0;
    cursor += activity.duration + Math.max(20, travel + COMMUTE_HEURISTICS.bufferMinutes);
    return changed;
  });
}

export function reorderWarnings(
  current: Itinerary,
  proposed: Itinerary,
  dayId: string,
  routes: RouteLeg[] = [],
) {
  const before = current.days.find((day) => day.id === dayId)!;
  const after = proposed.days.find((day) => day.id === dayId)!;
  const affected = new Set(
    after.activities
      .filter((activity, index) => {
        const oldIndex = before.activities.findIndex((old) => old.id === activity.id);
        const old = before.activities[oldIndex];
        return (
          !old ||
          old.startTime !== activity.startTime ||
          old.duration !== activity.duration ||
          before.activities[oldIndex + 1]?.id !== after.activities[index + 1]?.id
        );
      })
      .map((activity) => activity.id),
  );
  return warnings(proposed, routes).filter(
    (issue) =>
      issue.dayId === dayId &&
      issue.activityId &&
      affected.has(issue.activityId) &&
      ["closed", "hours", "overlap", "travel"].includes(issue.code),
  );
}

export function appointmentConflict(activity: Activity) {
  return `${activity.name} is locked at ${activity.startTime}. Unlock it in the activity menu or change your request.`;
}

export function checkAppointments(before: Itinerary, proposed: Itinerary) {
  for (const day of before.days) {
    const nextDay = proposed.days.find((d) => d.id === day.id && d.date === day.date);
    for (const activity of day.activities.filter((a) => a.keepPlaceAndTime)) {
      const next = nextDay?.activities.find((a) => a.id === activity.id);
      if (
        !next?.keepPlaceAndTime ||
        next.startTime !== activity.startTime ||
        next.placeId !== activity.placeId ||
        next.googlePlaceId !== activity.googlePlaceId ||
        next.name !== activity.name ||
        next.address !== activity.address ||
        next.location?.lat !== activity.location?.lat ||
        next.location?.lng !== activity.location?.lng
      )
        return appointmentConflict(activity);
    }
  }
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
