import {
  activityCostRange,
  appointmentConflict,
  clock,
  reflowDay,
  minutes,
  moneyRange,
  totals,
  warnings,
} from "../domain/itinerary";
import type { Activity, Itinerary, PlaceCandidate, TripDay } from "../domain/schema";
import { compareAlternative } from "./place-pricing";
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
    if (target && request.keptPlaces.has(target.id) && edit.candidateId !== "existing")
      return fail("The proposal must retain " + target.name + ".");
    if (target?.keepPlaceAndTime) return fail(appointmentConflict(target));
    if (edit.target !== null && !target)
      return fail(
        "The proposal refers to a stop that could not be identified on " + original.date + ".",
      );
    if (target && request.locked.has(target.id))
      return fail("The proposal would change the protected stop " + target.name + ".");
    if (target && touched.has(target.id))
      return fail("The proposal contains more than one edit for " + target.name + ".");
    const index = target ? activities.indexOf(target) : -1;
    if (target) touched.add(target.id);
    if (
      request.keepPlaces &&
      (edit.candidateId === "remove" || (target && edit.candidateId !== "existing"))
    )
      throw new RevisionConflict(
        "The proposal would replace or remove an original stop on " + original.date + ".",
      );
    if (edit.candidateId === "coffeeBreak") {
      if (target) return fail("A coffee break must be added in an open slot.");
      activities.push(coffeeBreak(edit));
      continue;
    }
    if (
      target &&
      request.remaining.some((c) => costGoal.test(c)) &&
      (hasReservation(target) || (edit.candidateId === "remove" && !optionalUnpaid(target)))
    )
      return fail("The proposed cost change would affect a protected stop: " + target.name + ".");
    if (edit.candidateId === "remove" && request.walking)
      return fail("A walking adjustment must retain the number of visits.");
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

export const costGoal =
  /^(?:find cheaper options|reduce (?:the )?costs?|spend less|make (?:it|the day|this day) cheaper)(?: (?:while )?(?:keeping|retaining|preserving) the (?:current|same) schedule)?$/i;
export const coffeeGoal =
  /^add (?:a |an? extra |another )?(?:(?:fancy |upscale |specialty )?coffee (?:bar|shop|break)|(?:fancy |upscale |specialty )?caf[eé])$/i;
export const replaceCoffeeGoal = /^replace (?:the )?(?:existing |current )?coffee break$/i;
export const specificCoffeeVenue =
  /(?:coffee (?:bar|shop)|caf[eé]|(?:fancy|upscale|specialty) coffee break)$/i;

// Take coffee at the preceding stop, reserving the transfer to the next visit.
export function coffeeWindows(
  day: TripDay,
  transport: Itinerary["input"]["transport"],
  legs: Awaited<ReturnType<typeof googleRoute>>["legs"] = [],
) {
  const stops = [...day.activities].sort((a, b) => a.startTime.localeCompare(b.startTime));
  return stops.slice(1).flatMap((next, i) => {
    const prev = stops[i];
    const arrival = reflowDay([prev, next], "00:00", [], transport)[1];
    const transfer =
      legs.find((l) => l.fromId === prev.id && l.toId === next.id)?.minutes ??
      minutes(arrival.startTime) - prev.duration;
    const start = minutes(prev.startTime) + prev.duration;
    const end = minutes(next.startTime) - transfer;
    return end - start >= 5 ? [{ start: clock(start), end: clock(end) }] : [];
  });
}

export function fitCoffee(day: TripDay, windows: ReturnType<typeof coffeeWindows>, edit: Edit) {
  const usable = windows.filter((w) => minutes(w.end) - minutes(w.start) >= edit.duration);
  if (
    usable.some(
      (w) => edit.startTime >= w.start && minutes(edit.startTime) + edit.duration <= minutes(w.end),
    )
  )
    return edit;
  const slot = usable[0] ?? windows[0];
  if (!slot)
    return fail(
      "There is no gap between scheduled stops on " +
        day.date +
        " long enough for this coffee break and travel.",
    );
  return {
    ...edit,
    startTime: slot.start,
    duration: Math.min(edit.duration, minutes(slot.end) - minutes(slot.start)),
  };
}

export function isCoffeePlace(place: PlaceCandidate) {
  return (
    place.category === "food" &&
    (place.isCafe || /(?:\bcaf[eé]s?(?!\p{L})|\bcoffee\b|\bespresso\b)/iu.test(place.name))
  );
}

export function coffeeEdit(
  trip: Itinerary,
  day: TripDay,
  windows: ReturnType<typeof coffeeWindows>,
  candidates: PlaceCandidate[],
  suggested: Edit[],
  preferSpecialty = false,
) {
  if (day.activities.length >= 12)
    return fail("The schedule on " + day.date + " already has the maximum of 12 stops.");
  const cafes = candidates.filter((p) => isCoffeePlace(p) && availablePlace(day, p) && p.location);
  const preferred = suggested.find(
    (e) =>
      (e.target === null && e.candidateId === "coffeeBreak") ||
      cafes.some((p) => p.id === e.candidateId),
  );
  const edit = fitCoffee(day, windows, {
    target: null,
    candidateId: "coffeeBreak",
    startTime: preferred?.startTime ?? windows[0]?.start ?? "00:00",
    duration: preferred?.duration ?? 20,
    description: "Coffee break.",
    cost: null,
    costBasis: "person",
  });
  let best: { edit: Edit; detour: number; preference: number } | undefined;
  for (const place of cafes) {
    const preference = preferSpecialty
      ? Number(place.id === preferred?.candidateId) * 2 +
        Number(/\b(?:roastery|specialty|espresso)\b/i.test(place.name))
      : 0;
    const visit = {
      ...coffeeBreak(edit),
      name: place.name,
      location: place.location,
      hours: place.hours,
    };
    for (const w of windows) {
      const index = day.activities.findIndex(
        (a) => minutes(a.startTime) + a.duration === minutes(w.start),
      );
      const prev = day.activities[index],
        next = day.activities[index + 1];
      if (!prev?.location || !next?.location) continue;
      const transfer = (from: Activity, to: Activity) =>
        Math.ceil(
          (1.3 * haversine(from.location!, to.location!)) /
            { walk: 75, bicycle: 200, drive: 500, transit: 300 }[trip.input.transport],
        );
      const start = minutes(w.start) + transfer(prev, visit);
      const end = Math.min(
        minutes(next.startTime) - transfer(visit, next),
        minutes(w.end) + transfer(prev, visit),
      );
      const weekday = new Date(day.date + "T12:00:00Z").getUTCDay();
      const openings = place.hours
        ?.filter((h) => h.weekday === weekday)
        .map((h) => ({ opens: minutes(h.opens), closes: minutes(h.closes) })) ?? [
        { opens: start, closes: end },
      ];
      const slot = openings
        .map((h) => {
          const at = Math.max(start, h.opens);
          return {
            startTime: clock(at),
            duration: Math.min(edit.duration, Math.min(end, h.closes) - at),
          };
        })
        .filter((s) => s.duration >= 5)
        .sort((a, b) => b.duration - a.duration)[0];
      if (!slot) continue;
      const activities = day.activities.toSpliced(index + 1, 0, { ...visit, ...slot });
      const detour =
        haversine(prev.location, place.location!) +
        haversine(place.location!, next.location) -
        haversine(prev.location, next.location);
      if (
        (!best ||
          preference > best.preference ||
          (preference === best.preference && detour < best.detour)) &&
        !scheduleIssue(trip, { ...day, activities })
      )
        best = { edit: { ...edit, candidateId: place.id, ...slot }, detour, preference };
    }
  }
  return best?.edit ?? edit;
}

function coffeeBreak(edit: Edit): Activity {
  return {
    id: crypto.randomUUID(),
    name: "Coffee break",
    category: "food",
    description: "Time for coffee. Choose a café nearby.",
    startTime: edit.startTime,
    duration: edit.duration,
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
}

function hasReservation(activity: Activity) {
  return /\b(?:booked|reserved|reservation confirmed|prepaid|already paid|paid in advance|ticket purchased|non[- ]refundable)\b/i.test(
    activity.name + " " + activity.description,
  );
}

// The activity model has no payment ledger. Require an explicit note for removal.
function optionalUnpaid(activity: Activity) {
  const notes = activity.description
    .toLowerCase()
    .split(/[,;.!:\n]+/)
    .map((note) => note.trim());
  return (
    !hasReservation(activity) &&
    !notes.some((note) => /^(?:paid|ticket paid|paid in full)$/.test(note)) &&
    !/\b(?:required|must keep|not optional|mandatory|deposit|booking|reservation)\b/i.test(
      activity.description,
    ) &&
    notes.some((note) => /^(?:optional|optional (?:stop|visit|activity))$/.test(note)) &&
    notes.some((note) => /^(?:unpaid|not yet paid|pay on arrival)$/.test(note))
  );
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
      if (removed.length === 1) {
        const old = removed[0];
        const price = activityCostRange(
          old,
          trip.input.travelers,
          trip.input.currency,
          original.date,
        );
        if (
          !added.length &&
          optionalUnpaid(old) &&
          price &&
          price.min > 0 &&
          !old.keepPlaceAndTime
        ) {
          verifiedGoals.push(
            "One fewer stop: remove " +
              old.name +
              ". Estimated group cost reduction: " +
              moneyRange(price.min, price.max, price.currency) +
              " " +
              price.currency +
              ".",
          );
          return { before: before.estimates[0], after: after.estimates[0] };
        }
        if (
          !price &&
          added.length === 1 &&
          added[0].costStatus === "source" &&
          activityCostRange(added[0], trip.input.travelers, trip.input.currency, proposed.date)
            ?.max === 0 &&
          replacements.some((p) => p.from === old.id && p.to === added[0].id)
        ) {
          verifiedGoals.push(
            added[0].name +
              " is free. The price of " +
              old.name +
              " is unknown, so net savings cannot be confirmed.",
          );
          return { before: before.estimates[0], after: after.estimates[0] };
        }
      }
      const oldPrices = totals({ ...trip, days: [{ ...original, activities: removed }] });
      const newPrices = totals({ ...trip, days: [{ ...proposed, activities: added }] });
      const pair = replacements.flatMap(({ from, to }) => {
        const old = removed.find((a) => a.id === from);
        const next = added.find((a) => a.id === to);
        if (!old || !next) return [];
        const low = activityCostRange(
          old,
          trip.input.travelers,
          trip.input.currency,
          original.date,
        );
        const high = activityCostRange(
          next,
          trip.input.travelers,
          trip.input.currency,
          proposed.date,
        );
        return low && high?.currency === low.currency && high.max !== null && high.max < low.min
          ? [
              {
                old,
                next,
                saving:
                  moneyRange(
                    low.min - high.max,
                    low.max === null ? null : low.max - high.min,
                    low.currency,
                  ) +
                  " " +
                  low.currency,
              },
            ]
          : [];
      })[0];
      if (pair) {
        const rangeLabel = (a: Activity, date: string) => {
          const r = activityCostRange(a, trip.input.travelers, trip.input.currency, date)!;
          return moneyRange(r.min, r.max, r.currency) + " " + r.currency;
        };
        verifiedGoals.push(
          "Group estimate: " +
            pair.old.name +
            " " +
            rangeLabel(pair.old, original.date) +
            " → " +
            pair.next.name +
            " " +
            rangeLabel(pair.next, proposed.date) +
            ". Estimated saving for this stop: " +
            pair.saving +
            ".",
        );
      }
      const incomplete =
        oldPrices.unknown > 0 || newPrices.unknown > 0 || newPrices.totalMax === null;
      if (
        !added.length ||
        !removed.length ||
        (incomplete
          ? !pair || added.length !== 1 || removed.length !== 1
          : newPrices.totalMax! >= oldPrices.total)
      )
        return fail(
          incomplete
            ? "Some prices are unavailable on " +
                original.date +
                ", so we cannot confirm a cheaper alternative."
            : "The available prices show no cheaper option among the proposed changes on " +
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

type CandidateActivity = (place: PlaceCandidate, original: Activity) => Activity;
function availablePlace(day: TripDay, place: PlaceCandidate) {
  return !day.activities.some(
    (a) =>
      a.placeId === place.id ||
      (place.googlePlaceId && a.googlePlaceId === place.googlePlaceId) ||
      (a.name.toLowerCase() === place.name.toLowerCase() &&
        a.location &&
        place.location &&
        haversine(a.location, place.location) < 150),
  );
}

type ScheduledPlace = Pick<Activity, "name" | "address" | "location" | "placeId" | "googlePlaceId">;

function sameScheduledPlace(a: ScheduledPlace, b: ScheduledPlace) {
  if (a.googlePlaceId && b.googlePlaceId) return a.googlePlaceId === b.googlePlaceId;
  if (a.placeId && a.placeId === b.placeId) return true;
  const normalize = (value: string) =>
    value
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  if (normalize(a.name) !== normalize(b.name)) return false;
  if (a.address.trim() && b.address.trim() && normalize(a.address) !== normalize(b.address))
    return false;
  if (a.location && b.location) return haversine(a.location, b.location) <= 75;
  return Boolean(a.address.trim() && normalize(a.address) === normalize(b.address));
}

export function alreadyScheduled(place: ScheduledPlace, otherDays: TripDay[], feedback: string) {
  const name = place.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const repeat = new RegExp(
    "^(?:please\\s+)?(?:(?:revisit|visit again)\\s+" +
      name +
      "(?![\\p{L}\\p{N}])|visit\\s+" +
      name +
      "\\s+again\\b)",
    "iu",
  );
  const requested = feedback
    .split(/[,;.!?]|\band\b|\bbut\b/i)
    .some((clause) => repeat.test(clause.trim()));
  return (
    !requested &&
    otherDays.some((day) => day.activities.some((stop) => sameScheduledPlace(stop, place)))
  );
}

export function addedRepeat(
  before: TripDay,
  after: TripDay,
  otherDays: TripDay[],
  feedback: string,
) {
  return after.activities.find(
    (stop) =>
      !before.activities.some((existing) => existing.id === stop.id) &&
      after.activities.filter((a) => sameScheduledPlace(a, stop)).length >
        before.activities.filter((a) => sameScheduledPlace(a, stop)).length &&
      alreadyScheduled(stop, otherDays, feedback),
  );
}

// Only for a single walking objective. Rank trials cheaply, then measure actual routes.
export function walkingTrials(
  trip: Itinerary,
  original: TripDay,
  modelDay: TripDay,
  request: Request,
  places: PlaceCandidate[],
  create: CandidateActivity,
) {
  const swaps: TripDay[] = [];
  const substitutes: TripDay[] = [];
  for (const [i, a] of original.activities.entries()) {
    if (request.locked.has(a.id)) continue;
    for (let j = i + 1; j < original.activities.length; j++) {
      const b = original.activities[j];
      if (request.locked.has(b.id)) continue;
      const activities = [...original.activities];
      activities[i] = { ...b, startTime: a.startTime };
      activities[j] = { ...a, startTime: b.startTime };
      swaps.push({ ...original, activities });
    }
    if (request.keepPlaces || request.keptPlaces.has(a.id)) continue;
    for (const place of places) {
      if (!place.location || place.category !== a.category || !availablePlace(original, place))
        continue;
      const activities = [...original.activities];
      activities[i] = create(place, a);
      substitutes.push({ ...original, activities });
    }
  }
  const score = (day: TripDay) =>
    day.activities.slice(1).reduce((n, a, i) => {
      const previous = day.activities[i].location;
      return previous && a.location ? n + haversine(previous, a.location) : Infinity;
    }, 0);
  const rank = (days: TripDay[]) =>
    days
      .filter((d) => !scheduleIssue(trip, d))
      .sort((a, b) => score(a) - score(b))
      .slice(0, 2);
  const replaces = modelDay.activities.some((a) => !original.activities.some((x) => x.id === a.id));
  return [
    ...(replaces ? [] : [modelDay]),
    ...rank(swaps),
    ...(replaces ? [modelDay] : []),
    ...rank(substitutes),
  ];
}

// Verify one local improvement, preferring a model-selected edit among comparable options.
export function costEdit(
  trip: Itinerary,
  day: TripDay,
  request: Request,
  places: PlaceCandidate[],
  suggestions: Edit[] = [],
): { edit: Edit; reason?: undefined } | { edit?: undefined; reason: string; eligible: boolean } {
  const options: { rank: number; edit: Edit }[] = [];
  let comparable = false;
  let eligible = false;
  for (const [i, a] of day.activities.entries()) {
    if (
      request.locked.has(a.id) ||
      request.keptPlaces.has(a.id) ||
      request.keepPlaces ||
      hasReservation(a)
    )
      continue;
    eligible = true;
    const before = activityCostRange(a, trip.input.travelers, trip.input.currency, day.date);
    const edit = {
      target: "s" + (i + 1),
      startTime: a.startTime,
      duration: a.duration,
      cost: null,
      costBasis: "person" as const,
      description: "",
    };
    if (day.activities.length > 1 && before && before.min > 0 && optionalUnpaid(a))
      options.push({ rank: 1, edit: { ...edit, candidateId: "remove" } });
    for (const p of places) {
      if (!availablePlace(day, p) || (a.category === "food") !== (p.category === "food")) continue;
      const reason = compareAlternative(a, p, trip.input, day.date);
      comparable ||= reason === "lower estimate" || reason === "not cheaper";
      if (reason === "unknown" || reason === "not cheaper") continue;
      const suggested = suggestions.find((e) => e.target === edit.target && e.candidateId === p.id);
      const startTimes = new Set([a.startTime]);
      if (!request.remaining.some((c) => /same schedule|current schedule/i.test(c))) {
        if (suggested) startTimes.add(suggested.startTime);
        const weekday = new Date(day.date + "T12:00:00Z").getUTCDay();
        for (const window of p.hours ?? []) {
          if (window.weekday === weekday && window.opens > a.startTime)
            startTimes.add(window.opens);
        }
      }
      for (const startTime of startTimes) {
        const activities = day.activities.map((x) =>
          x === a
            ? { ...a, name: p.name, hours: p.hours, openingHours: p.openingHours, startTime }
            : x,
        );
        if (scheduleIssue(trip, { ...day, activities })) continue;
        options.push({
          rank: reason === "lower estimate" ? 0 : 2,
          edit: { ...edit, candidateId: p.id, startTime },
        });
        break;
      }
    }
  }
  const preferred = (e: Edit) =>
    Number(suggestions.some((s) => s.target === e.target && s.candidateId === e.candidateId));
  const best = options.sort((a, b) => a.rank - b.rank || preferred(b.edit) - preferred(a.edit))[0];
  if (best) return { edit: best.edit };
  const reason = !eligible
    ? "All stops on " + day.date + " are booked, locked or marked to keep."
    : comparable
      ? "No cheaper alternative fits the schedule on " + day.date + "."
      : "There are not enough comparable prices for eligible stops on " + day.date + ".";
  return { reason, eligible };
}

export async function verifyWalking(
  trip: Itinerary,
  original: TripDay,
  day: TripDay,
  signal?: AbortSignal,
  previousSuggestion?: TripDay,
  alternatives: TripDay[] = [day],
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
        route.legs.every(
          (l) =>
            Number.isFinite(l.meters) &&
            l.meters >= 0 &&
            Number.isFinite(l.minutes) &&
            l.minutes >= 0,
        )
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
  const prior = previousSuggestion && (await measure(previousSuggestion.activities));
  if (previousSuggestion && !prior) return fail(unavailable);
  let incomplete = false;
  let scheduleConflict: string | undefined;
  for (const candidate of alternatives) {
    const route =
      candidate.activities.every((a, i) => a.id === original.activities[i]?.id) &&
      candidate.activities.length === original.activities.length
        ? baseline
        : await measure(candidate.activities);
    if (!route) {
      incomplete = true;
      continue;
    }
    const after = total(route.legs);
    if (after >= before || (prior && after >= total(prior.legs))) continue;
    const issue = scheduleIssue(trip, candidate, route.legs);
    if (issue) {
      scheduleConflict = issue;
      continue;
    }
    return {
      day: candidate,
      walking: {
        beforeMeters: before,
        afterMeters: after,
        beforeMinutes: baseline.legs.reduce((n, l) => n + l.minutes, 0),
        afterMinutes: route.legs.reduce((n, l) => n + l.minutes, 0),
      },
      summary: day.date + " walking route: " + before + " m → " + after + " m.",
    };
  }
  return fail(
    incomplete
      ? unavailable
      : (scheduleConflict ??
          "The proposed route does not reduce walking" +
            (prior ? " further than the current suggestion" : "") +
            " on " +
            day.date +
            "."),
  );
}
