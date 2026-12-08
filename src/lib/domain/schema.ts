import { z } from "zod";
import { pruneTransferModes } from "./commute";
import { officialPriceSourceUrlSchema, officialTicketQuoteSchema } from "./official-ticket-price";

export const currencies = [
  "USD",
  "EUR",
  "GBP",
  "CAD",
  "AUD",
  "JPY",
  "CHF",
  "INR",
  "SGD",
  "BRL",
] as const;
export const activityCategories = [
  "sightseeing",
  "museum",
  "food",
  "nature",
  "shopping",
  "culture",
  "other",
] as const;
export const transportModes = ["walk", "drive", "transit", "bicycle"] as const;
export const usernameSchema = z
  .string()
  .trim()
  .min(3, "Use at least 3 characters.")
  .max(24, "Use at most 24 characters.")
  .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, "Start with a letter; use letters, numbers, or underscores.");
export const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a valid date.")
  .refine((value) => {
    const date = new Date(`${value}T12:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, "Choose a valid date.");
export const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a valid time.");

export const tripInputSchema = z
  .object({
    destination: z.string().trim().min(2, "Enter a destination.").max(160),
    startDate: dateSchema,
    endDate: dateSchema,
    travelers: z
      .number({ error: "Enter the number of travelers." })
      .int()
      .min(1, "Add at least one traveler.")
      .max(50, "Use 50 travelers or fewer."),
    budget: z
      .number({ error: "Enter a budget amount." })
      .positive("Enter a budget greater than zero.")
      .max(10000000, "Use a budget of 10,000,000 or less."),
    currency: z.enum(currencies),
    budgetBasis: z.enum(["group", "person"]),
    interests: z.array(z.enum(activityCategories)).max(7),
    dietary: z.string().trim().max(300),
    pace: z.enum(["relaxed", "moderate", "intensive"]),
    transport: z.enum(transportModes),
    accessibility: z.string().trim().max(300),
    notes: z.string().trim().max(1500),
  })
  .strict()
  .superRefine((input, context) => {
    const days = dayCount(input.startDate, input.endDate);
    if (days < 1)
      context.addIssue({
        code: "custom",
        path: ["endDate"],
        message: "End your trip on or after the start date.",
      });
    if (days > 14)
      context.addIssue({
        code: "custom",
        path: ["endDate"],
        message: "Plan up to 14 days at a time.",
      });
  });

export const sourceSchema = z.object({
  provider: z.enum(["google", "geoapify", "user", "demo"]),
  id: z.string().max(300),
  url: z
    .string()
    .url()
    .refine((value) => value.startsWith("https://"))
    .nullable(),
  retrievedAt: z.string(),
});
export const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});
export const hoursSchema = z.object({
  weekday: z.number().int().min(0).max(6),
  opens: timeSchema,
  closes: timeSchema,
});
export const costRangeSchema = z
  .object({
    min: z.number().int().nonnegative().max(1000000000),
    max: z.number().int().nonnegative().max(1000000000).nullable(),
    currency: z.string().regex(/^[A-Z]{3}$/),
  })
  .strict()
  .refine((range) => range.max === null || range.max >= range.min, "Invalid cost range.");
export const priceLevelSchema = z.enum([
  "PRICE_LEVEL_FREE",
  "PRICE_LEVEL_INEXPENSIVE",
  "PRICE_LEVEL_MODERATE",
  "PRICE_LEVEL_EXPENSIVE",
  "PRICE_LEVEL_VERY_EXPENSIVE",
]);
const priceEstimateFields = {
  min: z.number().int().nonnegative().max(1000000000),
  max: z.number().int().nonnegative().max(1000000000),
  currency: z.string().regex(/^[A-Z]{3}$/),
  estimatedAt: z.iso.datetime(),
  method: z.literal("ai"),
};
export const priceEstimateSchema = z
  .discriminatedUnion("scope", [
    z
      .object({
        ...priceEstimateFields,
        basis: z.enum(["person", "group"]),
        scope: z.literal("city-category"),
      })
      .strict(),
    z
      .object({
        ...priceEstimateFields,
        basis: z.literal("person"),
        scope: z.literal("official-menu"),
        sourceUrl: officialPriceSourceUrlSchema,
      })
      .strict(),
    z
      .object({
        ...priceEstimateFields,
        basis: z.enum(["person", "group"]),
        scope: z.literal("official-website"),
        sourceUrl: officialPriceSourceUrlSchema,
      })
      .strict(),
  ])
  .refine((estimate) => estimate.max >= estimate.min, "Invalid AI price estimate range.")
  .refine(
    (estimate) => estimate.scope !== "official-menu" || estimate.min === estimate.max,
    "A menu estimate must be one per-person amount.",
  )
  .refine(
    (estimate) => estimate.scope !== "official-website" || estimate.min === estimate.max,
    "A website estimate must be one amount.",
  );
export const activityPlaceSchema = z
  .object({
    name: z.string().trim().min(1, "Name the activity.").max(160),
    description: z.string().trim().max(1000),
    category: z.enum(activityCategories),
    cost: z.number().int().nonnegative().max(1000000000).nullable(),
    costRange: costRangeSchema.nullable().optional(),
    priceLevel: priceLevelSchema.nullable().optional(),
    priceEstimate: priceEstimateSchema.optional(),
    officialTicket: officialTicketQuoteSchema.optional(),
    costBasis: z.enum(["person", "group"]),
    costStatus: z.enum(["estimated", "unknown", "source", "user"]),
    address: z.string().max(300),
    location: locationSchema.nullable(),
    placeId: z.string().max(300).nullable(),
    googlePlaceId: z.string().max(300).nullable(),
    openingHours: z.string().max(500).nullable(),
    hours: z.array(hoursSchema).max(28).nullable(),
    sources: z.array(sourceSchema).max(4),
  })
  .strict();
export const activityAlternativeSchema = activityPlaceSchema.extend({
  placeId: z.string().min(1).max(300),
  recommendationReason: z.string().trim().min(1).max(500),
});
export const activitySchema = activityPlaceSchema.extend({
  keepPlaceAndTime: z.boolean().optional(),
  id: z.string().min(1).max(100),
  startTime: timeSchema,
  duration: z.number().int().min(5).max(720),
  alternatives: z
    .array(activityAlternativeSchema)
    .max(3)
    .refine(
      (alternatives) =>
        new Set(alternatives.map((place) => place.googlePlaceId ?? place.placeId)).size ===
        alternatives.length,
      "Choose different alternative places.",
    )
    .optional(),
});
export const daySchema = z
  .object({
    id: z.string().min(1).max(100),
    date: dateSchema,
    title: z.string().max(120),
    activities: z.array(activitySchema).max(12),
    transport: z.enum(transportModes).optional(),
    transferModes: z
      .array(
        z
          .object({
            fromId: z.string().min(1).max(100),
            toId: z.string().min(1).max(100),
            mode: z.enum(transportModes),
          })
          .strict(),
      )
      .max(11)
      .optional(),
  })
  .strict()
  .transform((day) => pruneTransferModes(day));
export const itinerarySchema = z
  .object({
    id: z.string().min(1).max(100),
    title: z.string().trim().min(1).max(160),
    input: tripInputSchema,
    timezone: z
      .string()
      .max(80)
      .refine((value) => {
        try {
          new Intl.DateTimeFormat("en", { timeZone: value });
          return true;
        } catch {
          return false;
        }
      }, "Invalid destination time zone."),
    days: z.array(daySchema).min(1).max(14),
    limitations: z.array(z.string().max(500)).max(20),
    generationMethod: z.enum(["ai", "basic"]).optional(),
    schemaVersion: z.literal(1),
    revision: z.number().int().nonnegative(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict()
  .superRefine((trip, context) => {
    const dates = tripDates(trip.input.startDate, trip.input.endDate);
    if (
      trip.days.length !== dates.length ||
      trip.days.some((day, index) => day.date !== dates[index])
    ) {
      context.addIssue({
        code: "custom",
        path: ["days"],
        message: "Include exactly one ordered day for every trip date.",
      });
    }
    const ids = [
      trip.id,
      ...trip.days.map((day) => day.id),
      ...trip.days.flatMap((day) => day.activities.map((activity) => activity.id)),
    ];
    if (new Set(ids).size !== ids.length)
      context.addIssue({
        code: "custom",
        path: ["days"],
        message: "Each day and activity needs a unique ID.",
      });
  });

export type TripInput = z.infer<typeof tripInputSchema>;
export type PriceEstimate = z.infer<typeof priceEstimateSchema>;
export type ActivityAlternative = z.infer<typeof activityAlternativeSchema>;
export type Activity = z.infer<typeof activitySchema>;
export type TripDay = z.infer<typeof daySchema>;
export type Itinerary = z.infer<typeof itinerarySchema>;
export type Location = z.infer<typeof locationSchema>;
export type AccessRole = "owner" | "editor" | "viewer";
export type Profile = { uid: string; username: string; email: string; createdAt: string };
export type Member = { uid: string; username: string; role: AccessRole };
export type Plan = Itinerary & {
  ownerId: string;
  memberIds: string[];
  members: Record<string, Member>;
  receipts: string[];
  linksRevokedAt?: number;
};
export type PlanSummary = Pick<Itinerary, "id" | "title" | "input" | "updatedAt" | "revision"> & {
  role: AccessRole;
  activityCount: number;
};
export type PlaceCandidate = {
  isCafe?: boolean;
  id: string;
  googlePlaceId?: string;
  name: string;
  category: Activity["category"];
  address: string;
  location: Location | null;
  openingHours: string | null;
  hours: Activity["hours"];
  costRange?: Activity["costRange"];
  priceLevel?: Activity["priceLevel"];
  source: z.infer<typeof sourceSchema>;
  timezone?: string;
};
export type RouteLeg = { fromId: string; toId: string; minutes: number; meters: number };
export type RouteResult = {
  path: Location[];
  legs: RouteLeg[];
  status: "live" | "illustrative" | "unavailable";
  message?: string;
};
export type Warning = {
  code: "budget" | "overlap" | "closed" | "location" | "unknown-cost" | "travel" | "hours";
  message: string;
  activityId?: string;
  dayId?: string;
};
export type DayReview = {
  keptPlaces?: string[];
  keepPlaces?: boolean;
  goalClauses?: string[];
  verifiedGoals?: string[];
  walking?: {
    beforeMeters: number;
    afterMeters: number;
    beforeMinutes: number;
    afterMinutes: number;
  };
  firstStart?: boolean;
  budget?: {
    before: { min: number; max: number | null; unknown: number };
    after: { min: number; max: number | null; unknown: number };
  };
  fixed?: string[];
  replacements?: { from: string; to: string }[];
};
export const refinementSchema = z.object({
  days: z.array(daySchema).min(1).max(14),
  history: z.array(z.string().min(1).max(1200)).min(1),
  conditions: z.record(
    z.string(),
    z.object({
      walking: z.boolean(),
      firstStart: z.boolean(),
      fixed: z.array(z.string()).max(12),
      keptPlaces: z.array(z.string()).max(12).optional(),
      keepPlaces: z.boolean().optional(),
      replacements: z.array(z.object({ from: z.string(), to: z.string() })).max(12),
      goalClauses: z.array(z.string()),
    }),
  ),
});
export type Refinement = z.infer<typeof refinementSchema>;
export function refinementContext(
  current: Extract<RevisionResult, { kind: "proposal" }>,
  history: string[],
): Refinement {
  return {
    days: current.proposal.days.filter((day) => current.dayIds.includes(day.id)),
    history,
    conditions: Object.fromEntries(
      current.dayIds.map((id) => {
        const review = current.review?.[id];
        return [
          id,
          {
            walking: Boolean(review?.walking),
            firstStart: Boolean(review?.firstStart),
            fixed: review?.fixed ?? [],
            keptPlaces: review?.keptPlaces,
            keepPlaces: review?.keepPlaces,
            replacements: review?.replacements ?? [],
            goalClauses: review?.goalClauses ?? [],
          },
        ];
      }),
    ),
  };
}
export type RevisionResult =
  | {
      kind: "proposal";
      proposal: Itinerary;
      dayIds: string[];
      baseRevision: number;
      summary: string;
      review?: Record<string, DayReview>;
    }
  | { kind: "clarification" | "no_change"; message: string };

export function dayCount(start: string, end: string) {
  return (
    Math.floor((Date.parse(`${end}T12:00:00Z`) - Date.parse(`${start}T12:00:00Z`)) / 86400000) + 1
  );
}
export function tripDates(start: string, end: string) {
  return Array.from({ length: Math.max(0, Math.min(14, dayCount(start, end))) }, (_, index) =>
    new Date(Date.parse(`${start}T12:00:00Z`) + index * 86400000).toISOString().slice(0, 10),
  );
}
export function initial(username: string) {
  return Array.from(username.trim())[0]?.toLocaleUpperCase("en-US") || "?";
}
