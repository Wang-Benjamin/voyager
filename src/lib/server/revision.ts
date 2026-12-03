import { placePricing } from "./place-pricing";
import {
  activityCostRange,
  appointmentConflict,
  clock,
  minutes,
  totals,
  warnings,
} from "../domain/itinerary";
import type { Activity, Itinerary, PlaceCandidate, TripDay } from "../domain/schema";
import { googleRoute, haversine } from "./google";
import { revisionConditions, type ModelOutput } from "./model-input";

export class RevisionConflict extends Error {}
const fail = (reason: string): never => {
  throw new RevisionConflict(reason);
};
const timeText = String.raw`\d{1,2}(?::\d{2})?(?:\s*[ap]\.?m\.?)?`;

function readTime(value: string) {
  const match = /^(\d{1,2})(?::(\d\d))?\s*([ap])?\.?m?\.?$/i.exec(value.trim());
  if (!match) return fail("Specify a valid local time.");
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? 0);
  if (hour > 23 || minute > 59 || (match[3] && (hour < 1 || hour > 12)))
    return fail("Specify a valid local time.");
  if (match[3]) hour = (hour % 12) + (match[3].toLowerCase() === "p" ? 12 : 0);
  return hour * 60 + minute;
}

const dayReferences =
  /\bdays?\s+(\d+(?:(?:\s*(?:[-–,\/&]|\band\b|\bthrough\b|\bto\b)\s*)(?:day\s+)?\d+)*)/gi;
function revisionScope(trip: Itinerary, ids: string[], feedback: string) {
  const references = [...feedback.matchAll(dayReferences)];
  const mentioned = new Set<number>();
  for (const match of references) {
    const numbers = [...match[1].matchAll(/\d+/g)].map((m) => Number(m[0]));
    for (const number of numbers) mentioned.add(number);
    if (/[-–]|\bthrough\b|\bto\b/i.test(match[1])) {
      if (numbers.length !== 2 || numbers[0] > numbers[1] || numbers[1] > trip.days.length)
        return fail("Specify a valid day range within this trip.");
      for (let n = numbers[0]; n <= numbers[1]; n++) mentioned.add(n);
    }
  }
  for (const number of mentioned) {
    if (!ids.includes(trip.days[number - 1]?.id))
      return fail("Day " + number + " is outside the selected dates. Update the day selection.");
  }
  if (references.length > 1 && mentioned.size > 1)
    return fail(
      "The request assigns conditions to different days. Review each date separately so its conditions can be checked.",
    );
  return mentioned.size ? [...mentioned].map((n) => trip.days[n - 1].id) : ids;
}

type FirstStart = { time: number; exact: boolean };
function combineTimes(previous: FirstStart | undefined, next: FirstStart) {
  if (!previous) return next;
  if ((previous.exact && previous.time < next.time) || (next.exact && next.time < previous.time))
    return fail("The requested first-stop times conflict.");
  return { time: Math.max(previous.time, next.time), exact: previous.exact || next.exact };
}
function dayRequest(day: TripDay, feedback: string) {
  const locked = new Set(day.activities.filter((a) => a.keepPlaceAndTime).map((a) => a.id));
  let first: { time: number; exact: boolean } | undefined;
  let walking = false;
  let keepPlaces = false;
  const keptPlaces = new Set<string>();
  const remaining: string[] = [];
  const clauses = feedback
    .replace(/\bon\s+(?=days?\s+\d)/gi, "")
    .replace(dayReferences, "")
    .replace(/^[\s:,-]+|[.!?]+$/g, "")
    .split(
      /\s*(?:[,;]|\bbut\b|\band\s+(?=keep|preserve|start|delay|move|reduce|add|replace|make|try|use))\s*/i,
    );
  for (const raw of clauses) {
    const clause = raw.trim().replace(/^(?:please\s+|only\s+|just\s+)+/i, "");
    if (!clause) continue;
    const allAfter = new RegExp(
      "^(?:(?:move|shift|start|schedule|push)\\s+)?(?:all(?: the)? (?:activities|stops|visits)|everything)(?:\\s+to)?\\s+after\\s+(" +
        timeText +
        ")$",
      "i",
    ).exec(clause);
    const chineseAfter = /^(?:把|将)?所有活动(?:移|推迟|安排)到下午(\d{1,2})点(?:以后|之后)$/.exec(
      clause,
    );
    if (allAfter || chineseAfter) {
      const time = readTime(allAfter?.[1] ?? chineseAfter![1] + " PM") + 1;
      const blocked = day.activities.find((a) => a.keepPlaceAndTime && minutes(a.startTime) < time);
      if (blocked) return fail(appointmentConflict(blocked));
      first = combineTimes(first, { time, exact: false });
      continue;
    }
    if (
      /^(?:(?:keep|preserve|retain|visit) (?:all (?:of )?(?:the )?|the same |(?:all )?(?:current|original|existing) )(?:places|stops|sights|attractions)|(?:do not|don't) replace (?:any )?(?:stops|places))$/i.test(
        clause,
      )
    ) {
      keepPlaces = true;
      continue;
    }
    const pin = /^(?:keep|preserve|retain|leave)\s+(.+)$/i.exec(clause);
    if (pin && !/^(?:all |the )?(?:other|rest|everything)/i.test(pin[1])) {
      const text = pin[1].replace(/\s+(?:unchanged|as is)$/i, "");
      const time = new RegExp("\\s+at\\s+(" + timeText + ")$", "i").exec(text);
      const label = (time ? text.slice(0, time.index) : text).trim().toLowerCase();
      const named = day.activities.filter(
        (a) => label === a.name.toLowerCase() || label.endsWith(" at " + a.name.toLowerCase()),
      );
      const matches = named.length
        ? named
        : /^(?:the )?(?:lunch|dinner|breakfast)$/.test(label)
          ? day.activities.filter((a) => a.category === "food")
          : [];
      if (!matches.length && !time && !/\bat\b|unchanged|as is/i.test(pin[1])) {
        remaining.push(clause);
        continue;
      }
      const found = matches.filter((a) => !time || minutes(a.startTime) === readTime(time[1]));
      if (found.length !== 1)
        return fail(
          "Could not identify one existing stop matching “" + text + "” on " + day.date + ".",
        );
      if (!time && label === found[0].name.toLowerCase()) keptPlaces.add(found[0].id);
      else locked.add(found[0].id);
      continue;
    }
    if (
      /^(?:keep|leave) (?:the rest|everything else|(?:all )?other (?:activities|stops|arrangements))(?: unchanged| as is)?$/i.test(
        clause,
      )
    )
      continue;
    if (
      /^(?:(?:delay|postpone|push back|move) (?:only )?(?:the )?first (?:stop|activity|visit)(?: (?:later|back))?|start (?:a little )?later)$/i.test(
        clause,
      ) &&
      day.activities.length
    ) {
      first = combineTimes(first, {
        time: minutes(day.activities[0].startTime) + 15,
        exact: false,
      });
      continue;
    }
    const relative =
      /^(?:delay|postpone|move|push back)\s+(?:only\s+)?(?:the\s+)?first (?:stop|activity|visit)(?:\s+(?:by|back))?\s+(\d+)\s*(minutes?|mins?|hours?|hrs?)(?:\s+later)?$/i.exec(
        clause,
      );
    if (relative && day.activities.length) {
      const time =
        minutes(day.activities[0].startTime) +
        Number(relative[1]) * (/^h/i.test(relative[2]) ? 60 : 1);
      first = combineTimes(first, { time, exact: true });
      continue;
    }
    const timing = new RegExp(
      "^(?:start(?: the day)?|(?:start|delay|move|push back) (?:only )?(?:the |my )?first (?:stop|activity|visit))(?:\\s+(?:to|until|at|after|later than))?\\s+(" +
        timeText +
        ")$",
      "i",
    ).exec(clause);
    if (timing) {
      const exact = !/\bafter\b|later than/i.test(clause);
      const time = readTime(timing[1]) + (exact ? 0 : 1);
      first = combineTimes(first, { time, exact });
      continue;
    }
    if (
      /\b(?:less walking|walk less|(?:reduce|shorten|minimize) (?:the )?walking(?: distance)?)\b/i.test(
        clause,
      )
    ) {
      walking = true;
      const rest = clause
        .replace(
          /\b(?:less walking|walk less|(?:reduce|shorten|minimize) (?:the )?walking(?: distance)?)\b/i,
          "",
        )
        .trim();
      if (rest && !/^(?:i(?:'d)? (?:want|prefer|like)|please)$/i.test(rest))
        remaining.push(rest.replace(/\s+(?:with|and)$/i, ""));
    } else remaining.push(clause);
  }
  if (
    first &&
    /\b(?:only|just)\b|(?:everything else|the rest|other (?:activities|stops)) unchanged/i.test(
      feedback,
    )
  ) {
    for (const activity of day.activities.slice(1)) locked.add(activity.id);
  }
  return { locked, keptPlaces, first, walking, remaining, keepPlaces, differentOrder: false };
}
type Request = ReturnType<typeof dayRequest>;

export function revisionRequests(trip: Itinerary, ids: string[], feedback: string) {
  const fixedDays = new Set<string>();
  const keepDays = new RegExp(
    "\\b(?:keep|leave|preserve)\\s+(" + dayReferences.source + ")\\s+(?:unchanged|as is)\\b",
    "gi",
  );
  const changes = feedback
    .replace(keepDays, (_match, days: string) => {
      for (const id of revisionScope(
        trip,
        trip.days.map((d) => d.id),
        days,
      ))
        fixedDays.add(id);
      return "";
    })
    .trim()
    .replace(/(?:\band|\bbut|[,;])\s*$/i, "");
  const editable = ids.filter((id) => !fixedDays.has(id));
  if (!editable.length) return fail("All selected days are marked to stay unchanged.");
  const parts = changes.split(
    /(?:[.;]\s*|\s+and\s+(?=on\b)|,\s+and\s+)(?=(?:on\s+)?days?\s+\d+\b)/i,
  );
  const text = new Map<string, string[]>();
  for (const part of parts) {
    for (const id of revisionScope(trip, editable, part)) {
      text.set(id, [...(text.get(id) ?? []), part]);
    }
  }
  return new Map(
    trip.days
      .filter((day) => text.has(day.id))
      .map((day) => [day.id, dayRequest(day, text.get(day.id)!.join("; "))]),
  );
}

type Edit = ModelOutput["days"][number]["activities"][number];

export function applyRevisionEdits(
  original: TripDay,
  patch: ModelOutput["days"][number],
  candidates: PlaceCandidate[],
  request: Request,
  create: (place: PlaceCandidate, edit: Edit) => Activity,
  replacements: { from: string; to: string }[] = [],
) {
  const conditions = revisionConditions.parse(patch.conditions);
  for (const ref of conditions.fixedStops) {
    const stop = original.activities[Number(ref.slice(1)) - 1];
    if (!stop)
      return fail("The requested fixed stop could not be identified on " + original.date + ".");
    request.locked.add(stop.id);
  }
  request.walking ||= conditions.lessWalking;
  if (conditions.firstStart) {
    const { time, relation } = conditions.firstStart;
    const first = {
      time: minutes(time) + (relation === "after" ? 1 : 0),
      exact: relation === "at",
    };
    request.first = combineTimes(request.first, first);
  }
  const activities = [...original.activities];
  const touched = new Set<string>();
  for (const edit of patch.activities) {
    const target =
      typeof edit.target === "string" && /^s[1-9]\d*$/.test(edit.target)
        ? original.activities[Number(edit.target.slice(1)) - 1]
        : undefined;
    if (target?.keepPlaceAndTime) return fail(appointmentConflict(target));
    if (
      (edit.target !== null && !target) ||
      (target && (request.locked.has(target.id) || touched.has(target.id)))
    )
      throw new RevisionConflict(
        "The proposal refers to a missing, repeated or protected stop on " + original.date + ".",
      );
    const index = target ? activities.indexOf(target) : -1;
    if (target) touched.add(target.id);
    if (
      request.keepPlaces &&
      (edit.candidateId === "remove" || (target && edit.candidateId !== "existing"))
    )
      throw new RevisionConflict(
        "The proposal would replace or remove an original stop on " + original.date + ".",
      );
    if (edit.candidateId === "existing" || edit.candidateId === "remove") {
      if (!target)
        throw new RevisionConflict(
          "An edit is missing its original stop on " + original.date + ".",
        );
      if (edit.candidateId === "remove") activities.splice(index, 1);
      else activities[index] = { ...target, startTime: edit.startTime, duration: edit.duration };
    } else {
      const place = candidates.find((p) => p.id === edit.candidateId)!;
      const samePlace =
        target &&
        (target.placeId === place.id ||
          (place.googlePlaceId && target.googlePlaceId === place.googlePlaceId));
      const activity = samePlace
        ? { ...target, startTime: edit.startTime, duration: edit.duration }
        : create(place, edit);
      if (target && activity.id !== target.id)
        replacements.push({ from: target.id, to: activity.id });
      if (target) activities[index] = activity;
      else activities.push(activity);
    }
  }
  if (!activities.length || activities.length > 12)
    throw new RevisionConflict(
      "The requested edits would leave an invalid number of stops on " + original.date + ".",
    );
  return {
    ...original,
    activities: activities.sort((a, b) => a.startTime.localeCompare(b.startTime)),
  };
}

export function setFirstTime(day: TripDay, request: Request) {
  if (!request.first) return day;
  const activities = [...day.activities];
  if (!activities.length) return fail("There is no first stop on " + day.date + ".");
  let time = request.first.time;
  for (const [index, activity] of activities.entries()) {
    const start =
      index === 0 && request.first.exact ? time : Math.max(time, minutes(activity.startTime));
    if (start + activity.duration > 1440)
      return fail("The delayed activities would extend past midnight.");
    if (start !== minutes(activity.startTime)) {
      if (activity.keepPlaceAndTime) return fail(appointmentConflict(activity));
      if (request.locked.has(activity.id))
        return fail("The requested start conflicts with the fixed time for " + activity.name + ".");
      activities[index] = { ...activity, startTime: clock(start) };
    }
    time = start + activity.duration;
  }
  return { ...day, activities };
}

export const costGoal =
  /^(?:find cheaper options|reduce (?:the )?costs?|spend less|make (?:it|the day|this day) cheaper)(?: (?:while )?(?:keeping|retaining|preserving) the (?:current|same) schedule)?$/i;
export const coffeeGoal = /^add (?:a |an? extra )?coffee break$/i;

export function addCoffeeBreak(day: TripDay) {
  // Leave existing visits in place and reserve an unbooked 20-minute break.
  const duration = 20;
  const times = day.activities.map((activity) => minutes(activity.startTime) + activity.duration);
  const index = times.findIndex(
    (time, i) =>
      time + duration <= (day.activities[i + 1] ? minutes(day.activities[i + 1].startTime) : 1440),
  );
  const start = day.activities.length ? times[index] : 600;
  if (start === undefined || day.activities.length >= 12)
    return fail(
      "There is no room for a coffee break on " + day.date + " without moving an existing visit.",
    );
  const activity: Activity = {
    id: crypto.randomUUID(),
    name: "Coffee break",
    category: "food",
    description: "Time for coffee. Choose a café nearby.",
    startTime: clock(start),
    duration,
    cost: null,
    costBasis: "person",
    costStatus: "unknown",
    address: "",
    location: null,
    placeId: null,
    googlePlaceId: null,
    hours: null,
    openingHours: null,
    sources: [],
  };
  return {
    ...day,
    activities: [...day.activities, activity].sort((a, b) =>
      a.startTime.localeCompare(b.startTime),
    ),
  };
}

export function lowerCostSwap(
  trip: Itinerary,
  day: TripDay,
  request: Request,
  candidates: PlaceCandidate[],
  create: (old: Activity, place: PlaceCandidate) => Activity,
  replacements: { from: string; to: string }[],
) {
  const { travelers, currency } = trip.input;
  const eligible = day.activities.filter(
    (a) =>
      !request.keepPlaces &&
      !request.locked.has(a.id) &&
      !request.keptPlaces.has(a.id) &&
      (!request.first || a !== day.activities[0]),
  );
  if (!eligible.length)
    return (
      "No eligible stop on " +
      day.date +
      " can be replaced while preserving the requested places and times."
    );
  const unused = candidates.filter(
    (p) =>
      !day.activities.some(
        (a) =>
          a.placeId === p.id ||
          (p.googlePlaceId && a.googlePlaceId === p.googlePlaceId) ||
          a.name === p.name,
      ),
  );
  let best: { old: Activity; next: Activity; saving: number; sameCategory: boolean } | undefined;
  for (const old of eligible) {
    const before = activityCostRange(old, travelers, currency);
    if (!before || before.currency !== currency) continue;
    for (const place of unused) {
      if ((place.category === "food") !== (old.category === "food")) continue;
      const after = activityCostRange(placePricing(place), travelers, currency);
      if (!after || after.currency !== currency || after.max === null || after.max >= before.min)
        continue;
      const saving = before.min - after.max;
      const sameCategory = place.category === old.category;
      if (
        best &&
        (Number(best.sameCategory) > Number(sameCategory) ||
          (best.sameCategory === sameCategory && best.saving >= saving))
      )
        continue;
      const next = create(old, place);
      if (
        scheduleIssue(trip, {
          ...day,
          activities: day.activities.map((a) => (a === old ? next : a)),
        })
      )
        continue;
      best = { old, next, saving, sameCategory };
    }
  }
  if (!best)
    return (
      "No available alternative that fits the schedule has a confirmed price below an eligible stop’s estimate in " +
      currency +
      " on " +
      day.date +
      "."
    );
  replacements.push({ from: best.old.id, to: best.next.id });
  return { ...day, activities: day.activities.map((a) => (a === best.old ? best.next : a)) };
}

export function checkRequestedGoals(
  trip: Itinerary,
  original: TripDay,
  proposed: TripDay,
  clauses: string[],
  verifiedGoals: string[] = [],
  replacements: { from: string; to: string }[] = [],
) {
  const text = clauses.join(" ");
  const categories = [
    ["museum", "museum", /\b(?:more|add(?: an?| another)?) museums?\b/i],
    [
      "food",
      "food stop",
      /\b(?:more|add(?: an?| another)?) (?:local food|restaurants?|food stops?)\b/i,
    ],
    [
      "nature",
      "nature stop",
      /\b(?:more|add(?: an?| another)?) (?:parks?|gardens?|nature stops?)\b/i,
    ],
  ] as const;
  for (const [category, label, requested] of categories) {
    if (!requested.test(text)) continue;
    const count = (day: TripDay) => day.activities.filter((a) => a.category === category).length;
    if (count(proposed) <= count(original))
      return fail("The proposal did not add a " + label + " on " + original.date + ".");
    verifiedGoals.push("More " + label + "s · " + count(original) + " → " + count(proposed));
  }
  const cheaper =
    clauses.some((clause) => costGoal.test(clause)) ||
    /\b(?:make (?:it|the day|this day) cheaper|reduce (?:the )?costs?|spend less)\b/i.test(text);
  if (
    cheaper ||
    /\b(?:budget|costs?|prices?|cheap(?:er)?|affordable|expensive|spending)\b/i.test(text)
  ) {
    const before = totals({ ...trip, days: [original] });
    const after = totals({ ...trip, days: [proposed] });
    if (cheaper) {
      // Cancel retained stops by identity before comparing bounds. Their unknown or
      // open-ended prices cannot establish savings or invalidate a proven swap.
      const removed = original.activities.filter(
        (a) => !proposed.activities.some((b) => a.id === b.id),
      );
      const added = proposed.activities.filter(
        (a) => !original.activities.some((b) => a.id === b.id),
      );
      const oldPrices = totals({ ...trip, days: [{ ...original, activities: removed }] });
      const newPrices = totals({ ...trip, days: [{ ...proposed, activities: added }] });
      const pair = replacements.flatMap(({ from, to }) => {
        const old = removed.find((a) => a.id === from);
        const next = added.find((a) => a.id === to);
        if (!old || !next) return [];
        const low = activityCostRange(old, trip.input.travelers, trip.input.currency);
        const high = activityCostRange(next, trip.input.travelers, trip.input.currency);
        return low?.currency === trip.input.currency &&
          high?.currency === low.currency &&
          high.max !== null &&
          high.max < low.min
          ? [{ old, next }]
          : [];
      })[0];
      const incomplete =
        oldPrices.unknown > 0 || newPrices.unknown > 0 || newPrices.totalMax === null;
      if (
        !added.length ||
        !removed.length ||
        (incomplete ? !pair : newPrices.totalMax! >= oldPrices.total)
      )
        return fail(
          "The available prices do not establish a lower-cost alternative on " +
            original.date +
            ".",
        );
      verifiedGoals.push(
        pair
          ? pair.next.name + " has a lower estimated price than " + pair.old.name + "."
          : "Lower estimated cost verified for the priced changes.",
      );
    }
    return { before: before.estimates[0], after: after.estimates[0] };
  }
}

export function scheduleIssue(
  trip: Itinerary,
  day: TripDay,
  legs: Awaited<ReturnType<typeof googleRoute>>["legs"] = [],
) {
  return warnings({ ...trip, days: [day] }, legs).find((w) =>
    ["overlap", "closed", "hours", "travel"].includes(w.code),
  )?.message;
}

function approximate(activities: Activity[]) {
  return activities
    .slice(1)
    .reduce(
      (sum, a, i) =>
        sum +
        (activities[i].location && a.location
          ? haversine(activities[i].location!, a.location)
          : Infinity),
      0,
    );
}

export async function shorterWalk(
  trip: Itinerary,
  original: TripDay,
  day: TripDay,
  request: Request,
  alternatives: () => Promise<PlaceCandidate[]>,
  replace: (old: Activity, place: PlaceCandidate) => Activity,
  signal?: AbortSignal,
) {
  const unavailable =
    "Walking distance could not be verified for " +
    day.date +
    ". A complete route is needed to compare walking distance and time.";
  async function measure(activities: Activity[]) {
    signal?.throwIfAborted();
    try {
      const route = await googleRoute(activities, "walk", true, signal);
      if (
        route.status === "live" &&
        route.legs.length === activities.length - 1 &&
        route.legs.every((l) => Number.isFinite(l.meters) && l.meters >= 0)
      )
        return route;
    } catch {
      signal?.throwIfAborted();
      /* A route outage cannot establish a distance improvement. */
    }
    return null;
  }
  if (day.activities.length < 2 || original.activities.length < 2)
    return fail("At least two stops are needed to compare walking distance.");
  const baseline = await measure(original.activities);
  if (!baseline) return fail(unavailable);
  const total = (legs: typeof baseline.legs) => legs.reduce((sum, l) => sum + l.meters, 0);
  const before = total(baseline.legs);
  const options: Activity[][] = [];
  let missingRoute = false;
  const movable = (a: Activity) =>
    !request.locked.has(a.id) && !(request.first && a.id === day.activities[0].id);
  async function compare() {
    const ranked = options
      .filter((activities) => !scheduleIssue(trip, { ...day, activities }))
      .sort((a, b) => approximate(a) - approximate(b));
    // Bound billed Routes requests. Straight-line distance ranks trials only.
    for (const activities of ranked.slice(0, 3)) {
      const route = await measure(activities);
      if (!route) {
        missingRoute = true;
        continue;
      }
      const after = total(route.legs);
      if (after < before && !scheduleIssue(trip, { ...day, activities }, route.legs))
        return {
          day: { ...day, activities },
          walking: {
            beforeMeters: before,
            afterMeters: after,
            beforeMinutes: baseline!.legs.reduce((n, l) => n + l.minutes, 0),
            afterMinutes: route.legs.reduce((n, l) => n + l.minutes, 0),
          },
          summary: day.date + " walking route: " + before + " m → " + after + " m.",
        };
    }
  }
  if (
    !request.differentOrder &&
    day.activities.some(
      (a, i) =>
        a.placeId !== original.activities[i]?.placeId || a.id !== original.activities[i]?.id,
    )
  )
    options.push(day.activities);
  for (const [i, a] of day.activities.entries()) {
    if (!movable(a)) continue;
    for (let j = i + 1; j < day.activities.length; j++) {
      const b = day.activities[j];
      if (!movable(b)) continue;
      const order = [...day.activities];
      order[i] = { ...b, startTime: a.startTime };
      order[j] = { ...a, startTime: b.startTime };
      options.push(order);
    }
  }
  const reordered = await compare();
  if (reordered) return { ...reordered, replacement: undefined };
  // Restoring a rejected replacement can bring us back to the original stops.
  // Try moving a visit across two or more movable slots, leaving appointments in place.
  if (request.keptPlaces.size || request.differentOrder) {
    options.length = 0;
    const slots = day.activities
      .map((a, index) => (movable(a) ? index : -1))
      .filter((index) => index >= 0);
    for (const [from] of slots.entries()) {
      for (const [to] of slots.entries()) {
        if (Math.abs(to - from) < 2) continue;
        const visits = slots.map((i) => day.activities[i]);
        visits.splice(to, 0, visits.splice(from, 1)[0]);
        const order = [...day.activities];
        slots.forEach((slot, i) => {
          order[slot] = { ...visits[i], startTime: day.activities[slot].startTime };
        });
        options.push(order);
      }
    }
    const moved = await compare();
    if (moved) return { ...moved, replacement: undefined };
  }
  if (request.keepPlaces)
    return fail(
      missingRoute
        ? unavailable
        : "No shorter feasible walking order was found using the original stops on " +
            day.date +
            ".",
    );
  options.length = 0;
  signal?.throwIfAborted();
  const places = await alternatives();
  for (const [i, a] of day.activities.entries()) {
    if (!movable(a) || request.keptPlaces.has(a.id)) continue;
    for (const p of places) {
      if (
        !p.location ||
        p.category !== a.category ||
        day.activities.some(
          (x) => x.placeId === p.id || (p.googlePlaceId && x.googlePlaceId === p.googlePlaceId),
        )
      )
        continue;
      const order = [...day.activities];
      order[i] = replace(a, p);
      options.push(order);
    }
  }
  const replaced = await compare();
  if (replaced) {
    const index = replaced.day.activities.findIndex((a, i) => a.id !== day.activities[i].id);
    return {
      ...replaced,
      replacement: { from: day.activities[index].id, to: replaced.day.activities[index].id },
    };
  }
  if (missingRoute) return fail(unavailable);
  return fail(
    "No feasible shorter walking route was found for " +
      day.date +
      " while preserving the fixed stops and times.",
  );
}
