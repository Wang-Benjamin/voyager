import { describe, expect, it } from "vitest";
import { defaultTripInput, demoCandidates, makeDemoTrip } from "@/lib/domain/demo";
import { activityCategories, tripDates } from "@/lib/domain/schema";
import {
  DayPreviewParser,
  prepareModelInput,
  planningMessages,
  revisionProse,
} from "@/lib/server/model-input";

describe("compact generation input", () => {
  it("resolves revision references in clarifications and descriptions before display", () => {
    const day = makeDemoTrip(defaultTripInput())!.days[0];
    const candidate = demoCandidates("Paris")!.candidates[0];
    const aliases = new Map([["p1", candidate]]);
    expect(revisionProse("Replace s1 with P1?", aliases, day)).toBe(
      "Replace " + day.activities[0].name + " with " + candidate.name + "?",
    );
    expect(revisionProse("s1–s4 or p1–p12?", aliases)).not.toMatch(/\b[ps]\d+\b/i);
  });
  it("balances a bounded shortlist across interests and scales the output budget to trip length", () => {
    const input = defaultTripInput();
    const places = activityCategories.flatMap((category) =>
      Array.from({ length: 10 }, (_, index) => ({
        ...demoCandidates("Lisbon")!.candidates[0],
        category,
        id: `${category}-${index}-${"x".repeat(200)}`,
      })),
    );
    const dates = tripDates(input.startDate, input.endDate);
    const short = prepareModelInput(input, places, dates);
    const long = prepareModelInput(
      input,
      places,
      Array.from({ length: 14 }, (_, index) => `2027-06-${String(index + 1).padStart(2, "0")}`),
    );
    expect(short.candidates.length).toBeLessThan(places.length);
    expect(new Set(short.candidates.map((place) => place.category)).size).toBe(
      activityCategories.length,
    );
    expect(short.candidates.every((place) => /^p\d+$/.test(place.id))).toBe(true);
    expect(short.maxTokens).toBeLessThan(long.maxTokens);
    expect(long.candidates.length).toBeLessThanOrEqual(50);
    expect(JSON.stringify(short.candidates)).not.toContain("x".repeat(200));
  });
  it("extracts only complete top-level days across escaped strings and arbitrary chunks", () => {
    const days: unknown[] = [];
    const parser = new DayPreviewParser((value) => days.push(value));
    const day = {
      date: "2027-06-12",
      title: 'A "quiet" day } [ days',
      activities: [{ description: "Nested { text }" }],
    };
    const text = JSON.stringify({
      clarification: null,
      limitations: ['The word "days": [ is data'],
      days: [day],
    });
    for (const char of text.slice(0, -2)) parser.push(char);
    expect(days).toEqual([day]);
    parser.push(text.slice(-2));
    expect(days).toEqual([day]);
  });
});

describe("prompt privacy boundary", () => {
  it("excludes account fields, redacts emails and known usernames, and omits Google facts", () => {
    const input = {
      ...defaultTripInput(),
      email: "account@example.com",
      username: "privateAccount",
      password: "AccountPassword!",
      notes: "Contact me@example.com; privateAccount; password=Secret123",
    };
    const source = demoCandidates("Lisbon")!.candidates[0];
    const candidate = {
      ...source,
      name: "Google Canonical Name",
      address: "Google Address",
      googlePlaceId: "google-place-id",
      source: { ...source.source, provider: "google" as const },
    };
    const prepared = prepareModelInput(input, [candidate], [input.startDate]);
    expect(prepared.candidates).toEqual([{ id: "p1", category: candidate.category }]);
    const text = JSON.stringify(
      planningMessages(
        input,
        [input.startDate],
        prepared.candidates,
        [],
        {
          trip: makePrivacyTrip(input),
          feedback: "username=privateAccount contact account@example.com",
        },
        ["privateAccount", "account@example.com"],
      ),
    );
    for (const secret of [
      "account@example.com",
      "me@example.com",
      "privateAccount",
      "AccountPassword!",
      "Secret123",
      "Google Canonical Name",
      "Google Address",
      "google-place-id",
    ])
      expect(text).not.toContain(secret);
  });
});
function makePrivacyTrip(input: ReturnType<typeof defaultTripInput>) {
  return {
    id: "test",
    title: "privateAccount",
    input,
    timezone: "UTC",
    days: [{ id: "day", date: input.startDate, title: "Day", activities: [] }],
    limitations: [],
    schemaVersion: 1 as const,
    revision: 0,
    createdAt: "",
    updatedAt: "",
  };
}
