import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defaultTripInput, demoCandidates, makeDemoTrip } from "@/lib/domain/demo";
import { activityCategories, tripDates, type PlaceCandidate } from "@/lib/domain/schema";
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
    const short = prepareModelInput(input, places, [dates[0]]);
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

type JsonSchemaNode = {
  type?: string;
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchemaNode;
  anyOf?: JsonSchemaNode[];
};

function generationFixture(places?: PlaceCandidate[]) {
  const input = defaultTripInput();
  const base = demoCandidates("Lisbon")!.candidates[0];
  const candidates =
    places ??
    Array.from({ length: 4 }, (_, index) => ({
      ...base,
      id: `museum-${index}`,
      category: "museum" as const,
      source: { ...base.source, id: `museum-${index}` },
    }));
  const prepared = prepareModelInput(input, candidates, [input.startDate]);
  const activity = {
    candidateId: "p1",
    description: "Explore the museum.",
    startTime: "09:00",
    duration: 60,
    cost: null,
    costBasis: "person" as const,
  };
  const output = {
    clarification: null,
    limitations: [],
    days: [{ date: input.startDate, title: "Explore", activities: [activity] }],
  };
  return { input, candidates, prepared, activity, output };
}

describe("same-response recommendations and legacy price compatibility", () => {
  it("accepts distinct known alternatives with bounded estimates and still accepts legacy outputs", () => {
    const { prepared, activity, output } = generationFixture();
    expect(prepared.schema.parse(output).days[0].activities[0]).not.toHaveProperty("alternatives");
    const enriched = {
      ...activity,
      estimate: { min: 1200, max: 2400, basis: "person" },
      alternatives: [
        {
          candidateId: "p2",
          reason: "Another museum option.",
          estimate: { min: 800, max: 1800, basis: "person" },
        },
        { candidateId: "p3", reason: "A different visit in the same category.", estimate: null },
        { candidateId: "p4", reason: "Another independent option.", estimate: null },
      ],
    };
    expect(prepared.day.parse({ ...output.days[0], activities: [enriched] }).activities[0]).toEqual(
      enriched,
    );
    expect(
      prepared.schema.safeParse({
        ...output,
        days: [
          { ...output.days[0], activities: [{ ...activity, estimate: null, alternatives: [] }] },
        ],
      }).success,
    ).toBe(true);
  });

  it("exports a strict recommendation-only wire schema while runtime checks still validate alternatives", () => {
    const { prepared, activity, output } = generationFixture();
    const wire = prepared.jsonSchema as JsonSchemaNode;
    const item = wire.properties!.days.items!.properties!.activities.items!;
    expect(item.required).toContain("alternatives");
    expect(item.properties).not.toHaveProperty("estimate");
    const alternative = item.properties!.alternatives.items!;
    expect(Object.keys(alternative.properties!).sort()).toEqual(["candidateId", "reason"]);
    expect(JSON.stringify(wire)).not.toContain('"estimate"');
    const requireAllProperties = (node: JsonSchemaNode) => {
      if (node.properties) {
        expect([...(node.required ?? [])].sort()).toEqual(Object.keys(node.properties).sort());
        expect(node.additionalProperties).toBe(false);
        Object.values(node.properties).forEach(requireAllProperties);
      }
      if (node.items) requireAllProperties(node.items);
      node.anyOf?.forEach(requireAllProperties);
    };
    requireAllProperties(wire);
    expect(() => z.toJSONSchema(prepared.schema)).not.toThrow();
    expect(
      prepared.schema.safeParse({
        ...output,
        days: [
          {
            ...output.days[0],
            activities: [
              {
                ...activity,
                alternatives: [{ candidateId: "p1", reason: "Self", estimate: null }],
              },
            ],
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      prepared.day.safeParse({
        ...output.days[0],
        activities: [
          { ...activity, alternatives: [{ candidateId: "p2", reason: "Another museum." }] },
        ],
      }).success,
    ).toBe(true);
  });

  it.each([
    [{ candidateId: "p1", reason: "Self", estimate: null }],
    [
      { candidateId: "p2", reason: "First", estimate: null },
      { candidateId: "p2", reason: "Duplicate", estimate: null },
    ],
    [{ candidateId: "unknown", reason: "Invented", estimate: null }],
    [{ candidateId: "p2", reason: "x".repeat(161), estimate: null }],
    [{ candidateId: "p2", reason: "   ", estimate: null }],
    ["p2", "p3", "p4", "p2"].map((candidateId) => ({
      candidateId,
      reason: "Too many",
      estimate: null,
    })),
  ])("rejects invalid alternatives: %j", (...alternatives) => {
    const { prepared, activity, output } = generationFixture();
    expect(
      prepared.day.safeParse({ ...output.days[0], activities: [{ ...activity, alternatives }] })
        .success,
    ).toBe(false);
  });

  it("rejects alternatives in a different category or pointing at the same canonical Google venue", () => {
    const base = demoCandidates("Lisbon")!.candidates[0];
    const cases: PlaceCandidate[][] = [
      [
        { ...base, id: "main", category: "museum" },
        { ...base, id: "other", category: "food" },
      ],
      ["main", "other"].map((id) => ({
        ...base,
        id,
        googlePlaceId: "same-google-id",
        source: { ...base.source, provider: "google" },
      })),
    ];
    for (const places of cases) {
      const { prepared, activity, output } = generationFixture(places);
      expect(
        prepared.day.safeParse({
          ...output.days[0],
          activities: [
            {
              ...activity,
              alternatives: [
                { candidateId: "p2", reason: "Duplicate or unrelated", estimate: null },
              ],
            },
          ],
        }).success,
      ).toBe(false);
    }
  });

  it.each([
    { min: -1, max: 100, basis: "person" },
    { min: 100, max: 99, basis: "person" },
    { min: 1.5, max: 100, basis: "person" },
    { min: 0, max: 1000000001, basis: "person" },
    { min: 0, max: 100, basis: "venue" },
    { min: 0, max: 100, basis: "person", currency: "USD" },
    { min: 0, max: 100, basis: "person", model: "arbitrary-model" },
  ])("rejects unbounded, reversed or extra estimate fields: %j", (estimate) => {
    const { prepared, activity, output } = generationFixture();
    expect(
      prepared.day.safeParse({ ...output.days[0], activities: [{ ...activity, estimate }] })
        .success,
    ).toBe(false);
    expect(
      prepared.day.safeParse({
        ...output.days[0],
        activities: [
          {
            ...activity,
            alternatives: [{ candidateId: "p2", reason: "Another option", estimate }],
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("permits a shorter alternative list when only one independent same-category option exists", () => {
    const fixture = generationFixture();
    const { prepared, activity, output } = generationFixture(fixture.candidates.slice(0, 2));
    expect(
      prepared.day.safeParse({
        ...output.days[0],
        activities: [
          {
            ...activity,
            estimate: null,
            alternatives: [{ candidateId: "p2", reason: "Only other candidate", estimate: null }],
          },
        ],
      }).success,
    ).toBe(true);
  });

  it("keeps Google candidates anonymous without price facts or price-generation instructions", () => {
    const { input, candidates } = generationFixture();
    const places = candidates.map((candidate, index) => ({
      ...candidate,
      googlePlaceId: `private-google-id-${index}`,
      name: `Private Google venue ${index}`,
      address: "Private Google address",
      location: { lat: 12.3456, lng: 45.6789 },
      source: { ...candidate.source, provider: "google" as const },
      ...(index === 1 ? { costRange: { min: 1000, max: 2000, currency: input.currency } } : {}),
      ...(index === 2 ? { priceLevel: "PRICE_LEVEL_FREE" as const } : {}),
      ...(index === 3 ? { priceLevel: "PRICE_LEVEL_EXPENSIVE" as const } : {}),
    }));
    const prepared = prepareModelInput(input, places, [input.startDate]);
    for (const candidate of prepared.candidates)
      expect(Object.keys(candidate).sort()).toEqual(["category", "id"]);
    const messages = planningMessages(input, [input.startDate], prepared.candidates);
    const text = JSON.stringify(messages);
    for (const privateFact of [
      "Private Google venue",
      "Private Google address",
      "private-google-id",
      "12.3456",
      "45.6789",
      "PRICE_LEVEL_EXPENSIVE",
      '"costRange"',
    ])
      expect(text).not.toContain(privateFact);
    expect(messages[0].content).not.toMatch(
      /needsPriceEstimate|include estimate|city\/category|planning range|Legacy costs are estimates/,
    );
    expect(messages[0].content).toContain("Keep cost null");
    expect(messages[0].content).toContain("two or three distinct alternatives");
  });

  it("retains the previous revision contract, prompt and output budget", () => {
    const { input, candidates, activity, output } = generationFixture();
    const prepared = prepareModelInput(input, candidates, [input.startDate], true);
    const conditions = {
      fixedStops: [],
      firstStart: null,
      lessWalking: false,
      walkingSubject: null,
    };
    const day = { ...output.days[0], conditions, activities: [{ ...activity, target: "s1" }] };
    expect(prepared.day.safeParse(day).success).toBe(true);
    expect(
      prepared.day.safeParse({ ...day, activities: [{ ...day.activities[0], estimate: null }] })
        .success,
    ).toBe(false);
    expect(prepared.candidates.every((candidate) => !("needsPriceEstimate" in candidate))).toBe(
      true,
    );
    expect(JSON.stringify(prepared.jsonSchema)).not.toContain('"alternatives"');
    expect(JSON.stringify(prepared.jsonSchema)).not.toContain('"estimate"');
    const cap = { relaxed: 4, moderate: 6, intensive: 8 }[input.pace];
    expect(prepared.maxTokens).toBe(
      Math.min(8192, Math.max(2048, Math.ceil(1.5 * (500 + 80 + cap * 120)) + 384)),
    );
    const messages = planningMessages(input, [input.startDate], prepared.candidates, [], {
      trip: makePrivacyTrip(input),
      feedback: "Start the first activity later",
    });
    expect(messages[0].content).not.toContain("needsPriceEstimate");
    expect(messages[0].content).not.toContain("In this same response");
  });

  it("does not send a price-availability flag for a valid foreign-currency source price", () => {
    const { input, candidates } = generationFixture();
    const candidate = {
      ...candidates[0],
      source: { ...candidates[0].source, provider: "google" as const },
      costRange: { min: 1000, max: 2000, currency: input.currency === "USD" ? "EUR" : "USD" },
    };
    const prepared = prepareModelInput(input, [candidate], [input.startDate]);
    expect(prepared.candidates).toEqual([{ id: "p1", category: candidate.category }]);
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
