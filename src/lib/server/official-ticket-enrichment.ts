import "server-only";
import type { Activity, ActivityAlternative, Itinerary } from "../domain/schema";
import {
  officialTicketQuoteSchema,
  type OfficialMenuEvidence,
  type OfficialPriceKind,
  type OfficialWebsiteEvidence,
} from "../domain/official-ticket-price";
import { googlePhotoPlaceIdSchema } from "../domain/place-photo";
import { minutes, usableOfficialTicket } from "../domain/itinerary";
import { isDemo } from "./config";
import { officialTicketPrice, type OfficialTicketPageCache } from "./official-ticket-price";

type Place = Activity | ActivityAlternative;
type Quote = NonNullable<Place["officialTicket"]>;
type AdmissionIntent = "general" | "exterior" | "park" | "ticketed";
type Lookup = {
  placeId: string;
  visitDate: string;
  kind?: OfficialPriceKind;
  website?: string;
  priority: number;
  admissionIntent?: AdmissionIntent;
};
const identity = (
  placeId: string,
  visitDate: string,
  kind?: OfficialPriceKind,
  intent?: AdmissionIntent,
) => JSON.stringify([placeId, visitDate, kind ?? "adult-admission", intent]);
const priceKind = (place: Place): OfficialPriceKind | undefined =>
  place.category === "food"
    ? "set-meal"
    : place.category === "other" || place.category === "shopping"
      ? "standard-activity"
      : undefined;
const canonicalId = (place: Place) => {
  const googleId = googlePhotoPlaceIdSchema.safeParse(place.googlePlaceId);
  return googleId.success ? googleId.data : place.placeId || null;
};
function admissionIntent(place: Place, kind?: OfficialPriceKind): AdmissionIntent | undefined {
  if (kind) return undefined;
  const description = [
    place.description,
    "recommendationReason" in place ? place.recommendationReason : "",
  ]
    .join(" ")
    .replace(/\bself[- ]guided\b/gi, "");
  if (
    /\b(?:guided (?:tour|visit)|private tour|paid (?:tour|entry|admission)|ticketed|book (?:a |the )?tour|buy (?:a |the )?ticket)\b/i.test(
      description,
    )
  )
    return "ticketed";
  if (
    (place.category === "nature" || place.category === "sightseeing") &&
    /\bpark\b/i.test(place.name)
  ) {
    const parkFacility =
      /\b(?:ice[- ]skat(?:e|ing)|skating ribbon|rock[- ]climb(?:ing)?|climbing wall|climb (?:the )?wall|mini(?:ature)?[- ]golf|conservatory|water park|zoo|aquarium|museum|equipment rental)\b/i;
    return parkFacility.test(`${place.name} ${description}`) ? "ticketed" : "park";
  }
  return /\b(?:exterior|outside|outdoors?|public plaza|sidewalk|street[- ]level)\b/i.test(
    description,
  )
    ? "exterior"
    : "general";
}

function savedQuote(place: Place, date: string) {
  const quote = usableOfficialTicket(place, date);
  const parsed = officialTicketQuoteSchema.safeParse(quote);
  const kind = priceKind(place);
  return parsed.success &&
    quote?.kind === kind &&
    (!quote?.freeVisit || admissionIntent(place, kind) !== "ticketed")
    ? quote
    : null;
}
const validAmount = (value: number | null | undefined) =>
  value != null && Number.isSafeInteger(value) && value >= 0 && value <= 1000000000;

function hasSourceOrManualPrice(place: Place) {
  const range = place.costRange;
  return Boolean(
    ((place.costStatus === "user" || place.costStatus === "source") && validAmount(place.cost)) ||
    place.priceLevel === "PRICE_LEVEL_FREE" ||
    (range &&
      /^[A-Z]{3}$/.test(range.currency) &&
      validAmount(range.min) &&
      (range.max === null || (validAmount(range.max) && range.max >= range.min))),
  );
}

function withSignal<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void task.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

/** Best-effort, request-scoped verification before independent AI allowances. */
export async function enrichOfficialTicketPrices<T extends Itinerary>(
  trip: T,
  options: {
    signal?: AbortSignal;
    requestId?: string;
    timeBudgetMs?: number;
    officialWebsites?: ReadonlyMap<string, string | null>;
    menuEvidence?: Map<string, OfficialMenuEvidence>;
    websiteEvidence?: Map<string, OfficialWebsiteEvidence>;
  } = {},
): Promise<T> {
  options.signal?.throwIfAborted();
  if (isDemo()) return trip;
  const suppliedBudget = options.timeBudgetMs ?? 18000;
  if (!Number.isFinite(suppliedBudget) || suppliedBudget <= 0) return trip;
  const quotes = new Map<string, Quote>();
  const missing = new Map<string, Lookup>();
  const visitsOutsideLunch = new Set<string>();
  for (const day of trip.days) {
    for (const activity of day.activities) {
      const start = minutes(activity.startTime);
      for (const place of [activity, ...(activity.alternatives ?? [])]) {
        const placeId = canonicalId(place);
        if (!placeId) continue;
        const kind = priceKind(place);
        const intent = admissionIntent(place, kind);
        if (kind === "set-meal" && (start < 11 * 60 || start >= 15 * 60))
          visitsOutsideLunch.add(placeId);
        const key = identity(placeId, day.date, kind, intent);
        const existing = savedQuote(place, day.date);
        if (existing) quotes.set(key, existing);
        if (existing) continue;
        const hasWebsite = options.officialWebsites?.has(placeId) ?? false;
        const website = options.officialWebsites?.get(placeId)?.trim();
        if (hasWebsite && !website) continue;
        if (!hasWebsite && !googlePhotoPlaceIdSchema.safeParse(place.googlePlaceId).success)
          continue;
        const priority = hasSourceOrManualPrice(place) ? 1 : 0;
        const previous = missing.get(key);
        if (previous) previous.priority = Math.min(previous.priority, priority);
        else
          missing.set(key, {
            placeId,
            visitDate: day.date,
            kind,
            admissionIntent: intent,
            ...(hasWebsite && { website }),
            priority,
          });
      }
    }
  }
  const entries = [...missing]
    .filter(([key]) => !quotes.has(key))
    .sort((left, right) => left[1].priority - right[1].priority);
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(new DOMException("Official ticket verification timed out", "TimeoutError")),
    Math.max(1, Math.min(18000, Math.floor(suppliedBudget))),
  );
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const pageCache: OfficialTicketPageCache = new Map();
  const { menuEvidence, websiteEvidence } = options;
  let cursor = 0;
  try {
    await Promise.all(
      Array.from({ length: Math.min(4, entries.length) }, async () => {
        while (!signal.aborted && cursor < entries.length) {
          const [key, item] = entries[cursor++];
          try {
            signal.throwIfAborted();
            const result = await withSignal(
              officialTicketPrice(item.placeId, item.visitDate, {
                signal,
                requestId: options.requestId,
                pageCache,
                ...(item.website !== undefined && { website: item.website }),
                ...(item.kind && { kind: item.kind }),
                ...(item.admissionIntent &&
                  item.admissionIntent !== "ticketed" && {
                    freeVisitContext: {
                      currency: trip.input.currency,
                      exteriorVisit: item.admissionIntent === "exterior",
                      ...(item.admissionIntent === "park" && { parkVisit: true }),
                    },
                  }),
                ...(websiteEvidence &&
                  item.priority === 0 && {
                    onWebsiteEvidence: (evidence: OfficialWebsiteEvidence) => {
                      if (!signal.aborted) websiteEvidence.set(item.placeId, evidence);
                    },
                  }),
                ...(menuEvidence &&
                  item.kind === "set-meal" &&
                  item.priority === 0 && {
                    onMenuEvidence: (evidence: OfficialMenuEvidence) => {
                      if (signal.aborted) return;
                      const items = visitsOutsideLunch.has(item.placeId)
                        ? evidence.items.filter((price) => !price.lunchOnly)
                        : evidence.items;
                      if (items.length) menuEvidence.set(item.placeId, { ...evidence, items });
                    },
                  }),
              }),
              signal,
            );
            if (signal.aborted) return;
            if (result.status !== "found") continue;
            const parsed = officialTicketQuoteSchema.safeParse({
              ...result.price,
              visitDate: item.visitDate,
            });
            if (parsed.success && parsed.data?.kind === item.kind) quotes.set(key, parsed.data);
          } catch {
            // One unavailable website, quota or extraction must not discard other quotes.
          }
        }
      }),
    );
  } finally {
    clearTimeout(timer);
  }
  options.signal?.throwIfAborted();
  let changed = false;
  const apply = <P extends Place>(place: P, date: string): P => {
    const placeId = canonicalId(place);
    if (!placeId || savedQuote(place, date)) return place;
    const kind = priceKind(place);
    const quote = quotes.get(identity(placeId, date, kind, admissionIntent(place, kind)));
    if (!quote) return place;
    changed = true;
    return { ...place, officialTicket: quote };
  };
  const days = trip.days.map((day) => {
    let dayChanged = false;
    const activities = day.activities.map((activity) => {
      const selected = apply(activity, day.date);
      const alternatives = activity.alternatives?.map((place) => apply(place, day.date));
      const alternativesChanged = alternatives?.some(
        (place, index) => place !== activity.alternatives![index],
      );
      if (selected === activity && !alternativesChanged) return activity;
      dayChanged = true;
      return alternativesChanged ? { ...selected, alternatives } : selected;
    });
    return dayChanged ? { ...day, activities } : day;
  });
  return changed ? { ...trip, days } : trip;
}
