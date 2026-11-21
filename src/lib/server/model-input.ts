import "server-only";
import { z } from "zod";
import { type PlaceCandidate, type TripInput } from "../domain/schema";

export const defaultPlanningModel = "inclusionai/ling-3.2-flash:free";
export function prepareModelInput(input: TripInput, places: PlaceCandidate[], dates: string[]) {
  const cap = { relaxed: 4, moderate: 6, intensive: 8 }[input.pace];
  const maximum = Math.min(50, Math.max(12, dates.length * 6));
  const groups = new Map<string, PlaceCandidate[]>();
  for (const place of places) {
    const group = groups.get(place.category) ?? [];
    group.push(place);
    groups.set(place.category, group);
  }
  const candidates: PlaceCandidate[] = [];
  const seen = new Set<string>();
  for (let index = 0; candidates.length < maximum; index++) {
    let added = false;
    for (const group of groups.values()) {
      const candidate = group[index];
      if (!candidate || seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      candidates.push(candidate);
      added = true;
      if (candidates.length === maximum) break;
    }
    if (!added) break;
  }
  if (!candidates.length) throw new Error("No planning candidates");
  const aliases = new Map(candidates.map((candidate, index) => [`p${index + 1}`, candidate]));
  const activity = z
    .object({
      candidateId: z.enum([...aliases.keys()] as [string, ...string[]]),
      description: z.string().max(180),
      startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      duration: z.number().int().min(5).max(720),
      cost: z.number().int().nonnegative().max(1000000000).nullable(),
      costBasis: z.enum(["person", "group"]),
    })
    .strict();
  const day = z
    .object({
      date: z.enum(dates as [string, ...string[]]),
      title: z.string().max(80),
      activities: z.array(activity).min(1).max(cap),
    })
    .strict();
  const schema = z
    .object({
      clarification: z.string().max(500).nullable(),
      limitations: z.array(z.string().max(240)).max(4),
      days: z.array(day).max(dates.length),
    })
    .strict();
  return {
    aliases,
    day,
    schema,
    maxTokens: Math.min(16000, 500 + dates.length * (80 + cap * 120)),
    candidates: [...aliases].map(([id, place]) => ({
      id,
      name: place.name,
      category: place.category,
      location: place.location && {
        lat: Number(place.location.lat.toFixed(4)),
        lng: Number(place.location.lng.toFixed(4)),
      },
      openingHours: place.openingHours?.slice(0, 160) ?? null,
    })),
  };
}
export type ModelOutput = z.infer<ReturnType<typeof prepareModelInput>["schema"]>;

export class DayPreviewParser {
  private content = "";
  private depth = 0;
  private string = false;
  private escaped = false;
  private stringStart = 0;
  private lastString = "";
  private key = "";
  private inDays = false;
  private dayStart = -1;
  constructor(private onDay: (day: unknown) => void) {}
  push(delta: string) {
    const start = this.content.length;
    this.content += delta;
    for (let i = start; i < this.content.length; i++) {
      const char = this.content[i];
      if (this.string) {
        if (this.escaped) this.escaped = false;
        else if (char === "\\") this.escaped = true;
        else if (char === '"') {
          this.string = false;
          if (this.depth === 1) {
            try {
              this.lastString = JSON.parse(this.content.slice(this.stringStart, i + 1));
            } catch {
              this.lastString = "";
            }
          }
        }
        continue;
      }
      if (char === '"') {
        this.string = true;
        this.stringStart = i;
      } else if (char === ":" && this.depth === 1) this.key = this.lastString;
      else if (char === "," && this.depth === 1) this.key = "";
      else if (char === "{" || char === "[") {
        if (char === "[" && this.depth === 1 && this.key === "days") this.inDays = true;
        if (char === "{" && this.depth === 2 && this.inDays) this.dayStart = i;
        this.depth++;
      } else if (char === "}" || char === "]") {
        if (char === "}" && this.depth === 3 && this.inDays && this.dayStart >= 0) {
          try {
            this.onDay(JSON.parse(this.content.slice(this.dayStart, i + 1)));
          } catch {
            /* Final schema validation handles malformed output. */
          }
          this.dayStart = -1;
        }
        if (char === "]" && this.depth === 2 && this.inDays) this.inDays = false;
        this.depth--;
      }
    }
  }
}
