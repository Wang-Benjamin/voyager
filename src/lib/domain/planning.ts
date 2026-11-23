import { z } from "zod";
import { tripInputSchema, dateSchema, timeSchema } from "./schema";

export const planningStages = ["finding_places", "planning_days", "checking_plan"] as const;
export type PlanningStage = (typeof planningStages)[number];
export type CitySuggestion = { id: string; label: string; provider?: "google" | "geoapify" };
export const planningClientTimeout = 130000;
export const planningPreviewSchema = z.object({
  date: dateSchema,
  title: z.string().max(120),
  stops: z
    .array(z.object({ name: z.string().max(160), startTime: timeSchema }))
    .min(1)
    .max(8),
});
export type PlanningPreview = z.infer<typeof planningPreviewSchema>;

export function localToday(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
export function dateAfter(date: string, days: number) {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}
export function todayInZone(timezone: string | null, now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone?.slice(0, 100) || "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const part = (type: string) => parts.find((value) => value.type === type)!.value;
    return `${part("year")}-${part("month")}-${part("day")}`;
  } catch {
    return now.toISOString().slice(0, 10);
  }
}
export function planningInputSchema(today: string) {
  dateSchema.parse(today);
  return tripInputSchema.refine((input) => input.startDate >= today, {
    path: ["startDate"],
    message: "Choose today or a future date.",
  });
}
