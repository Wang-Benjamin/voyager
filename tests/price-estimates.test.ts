import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import { activityPriceSource } from "@/lib/domain/itinerary";
import { googleReferences } from "@/lib/domain/place-storage";
import {
  itinerarySchema,
  type Activity,
  type ActivityAlternative,
  type Itinerary,
  type PriceEstimate,
} from "@/lib/domain/schema";
import { AppError } from "@/lib/server/errors";
import { providerJson, ProviderRequestError } from "@/lib/server/http";
import { planningModels, coolDownModel } from "@/lib/server/planning-models";
import { consumePlanningQuota } from "@/lib/server/quotas";
import { enrichMissingPrices } from "@/lib/server/price-estimates";
import { refreshGooglePlaces } from "@/lib/server/place-refresh";
import { googlePlace } from "@/lib/server/google-places";
import type {
  OfficialMenuEvidence,
  OfficialWebsiteEvidence,
} from "@/lib/domain/official-ticket-price";

vi.mock("@/lib/server/http", async (original) => ({
  ...(await original<typeof import("@/lib/server/http")>()),
  providerJson: vi.fn(),
}));
vi.mock("@/lib/server/planning-models", () => ({
  planningModels: vi.fn(),
  coolDownModel: vi.fn(),
}));
vi.mock("@/lib/server/quotas", () => ({ consumePlanningQuota: vi.fn() }));
vi.mock("@/lib/server/google-places", () => ({ googlePlace: vi.fn() }));

function fields(
  id: string,
): Omit<Activity, "id" | "startTime" | "duration" | "keepPlaceAndTime" | "alternatives"> {
  return {
    name: `Google-only name ${id}`,
    description: `Google-only description ${id}`,
    category: "sightseeing",
    cost: null,
    costRange: null,
    priceLevel: null,
    costBasis: "person",
    costStatus: "unknown",
    address: `Google-only address ${id}`,
    location: { lat: 40.7411, lng: -73.9897 },
    placeId: `candidate_${id}`,
    googlePlaceId: `google_${id}`,
    openingHours: "Google-only opening hours",
    hours: null,
    sources: [
      {
        provider: "google",
        id: `google_${id}`,
        url: "https://maps.google.com/",
        retrievedAt: "2026-12-07T00:00:00Z",
      },
    ],
  };
}
function stop(id: string, overrides: Partial<Activity> = {}): Activity {
  return { ...fields(id), id: `activity_${id}`, startTime: "09:00", duration: 60, ...overrides };
}
function alternative(
  id: string,
  overrides: Partial<ActivityAlternative> = {},
): ActivityAlternative {
  return {
    ...fields(id),
    placeId: `candidate_${id}`,
    recommendationReason:
      "Another retrieved option for this visit. Check suitability before choosing it.",
    ...overrides,
  };
}
function fixture(activities = [stop("main")]): Itinerary {
  const sample = makeDemoTrip(defaultTripInput())!;
  const days = Array.from({ length: Math.ceil(activities.length / 12) }, (_, index) => ({
    ...sample.days[index],
    activities: activities.slice(index * 12, (index + 1) * 12),
  }));
  return {
    ...sample,
    input: {
      ...sample.input,
      destination: "New York, USA",
      currency: "USD",
      endDate: days.at(-1)!.date,
    },
    days,
    limitations: [],
  };
}
function completion(estimates: unknown) {
  return { choices: [{ message: { content: JSON.stringify({ estimates }) } }] };
}
function requestBody(index = 0) {
  return JSON.parse(String(vi.mocked(providerJson).mock.calls[index][1]?.body));
}
function requestedItems(index = 0): {
  id: string;
  category: string;
  name?: string;
  menu?: { currency: string; items: { label: string; amount: number }[] };
  websiteText?: string[];
}[] {
  return JSON.parse(requestBody(index).messages[1].content).items;
}
function autoCompletion(options: RequestInit = {}, amount = 1700) {
  const body = JSON.parse(String(options.body));
  const items: { id: string }[] = JSON.parse(body.messages[1].content).items;
  return completion(items.map(({ id }) => ({ id, amount, basis: "person" })));
}
const existing: PriceEstimate = {
  min: 1200,
  max: 2400,
  currency: "USD",
  basis: "person",
  estimatedAt: "2026-12-07T00:00:00Z",
  method: "ai",
  scope: "city-category",
};

beforeEach(() => {
  vi.stubEnv("APP_MODE", "connected");
  vi.stubEnv("OPENROUTER_API_KEY", "test-only-key");
  vi.stubEnv("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1");
  vi.stubEnv("OPENROUTER_MODEL", "openrouter/free");
  vi.stubEnv("OPENROUTER_FALLBACK_MODELS", "");
  vi.stubEnv("OPENROUTER_REQUIRE_ZDR", "false");
  vi.stubEnv("OPENROUTER_DATA_COLLECTION", "allow");
  vi.stubEnv("LLM_TOTAL_TIMEOUT_MS", "90000");
  vi.stubEnv("LLM_MAX_429_RETRIES", "2");
  vi.mocked(planningModels)
    .mockReset()
    .mockResolvedValue([{ id: "test/fast:free", maxTokens: 8192, temperature: 0.3 }]);
  vi.mocked(consumePlanningQuota).mockReset().mockResolvedValue(undefined);
  vi.mocked(coolDownModel).mockReset();
  vi.mocked(providerJson)
    .mockReset()
    .mockImplementation(async (_url, options) => autoCompletion(options) as never);
  vi.mocked(googlePlace).mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("missing itinerary price enrichment", () => {
  it("requests a typical local allowance for unknown venues or inapplicable website prices and prices both alternatives in the same call", async () => {
    const trip = fixture([
      stop("main", {
        category: "museum",
        alternatives: [
          alternative("first", { category: "museum" }),
          alternative("second", { category: "museum" }),
        ],
      }),
    ]);
    vi.mocked(providerJson).mockResolvedValue(
      completion([
        { id: "e3", amount: 1800, basis: "person" },
        { id: "e1", amount: 2400, basis: "person" },
        { id: "e2", amount: 1200, basis: "person" },
      ]),
    );
    const result = await enrichMissingPrices(trip, {
      websiteEvidence: new Map([
        [
          "google_main",
          {
            sourceUrl: "https://museum.example/visit",
            lines: [
              "Exhibitions and visitor facilities; no directly applicable admission amount is published.",
            ],
          },
        ],
      ]),
    });
    expect(providerJson).toHaveBeenCalledOnce();
    expect(consumePlanningQuota).toHaveBeenCalledOnce();
    const prompt = requestBody().messages[0].content;
    expect(prompt).toContain(
      "give a typical local planning allowance based on the destination and activity category",
    );
    expect(prompt).toContain(
      "Missing venue details or a published price alone are not reasons to return null",
    );
    const input = JSON.parse(requestBody().messages[1].content);
    expect(input.destination).toBe(trip.input.destination);
    expect(
      input.items.map((item: { id: string; category: string }) => ({
        id: item.id,
        category: item.category,
      })),
    ).toEqual([
      { id: "e1", category: "museum" },
      { id: "e2", category: "museum" },
      { id: "e3", category: "museum" },
    ]);
    const main = result.days[0].activities[0];
    const estimates = [main, ...main.alternatives!].map((place) => place.priceEstimate);
    expect(estimates.map((estimate) => estimate?.min)).toEqual([2400, 1200, 1800]);
    expect(estimates.map((estimate) => estimate?.scope)).toEqual([
      "official-website",
      "city-category",
      "city-category",
    ]);
    for (const estimate of estimates)
      expect(estimate).toMatchObject({
        max: estimate!.min,
        currency: "USD",
        method: "ai",
        basis: "person",
      });
    expect(itinerarySchema.safeParse(result).success).toBe(true);
  });

  it("uses independent website context for every category in the same estimate batch", async () => {
    const activities = [
      stop("museum", { category: "museum" }),
      stop("culture", { category: "culture" }),
      stop("sights", { category: "sightseeing" }),
      stop("park", { category: "nature" }),
      stop("meal", { category: "food" }),
      stop("shopping", { category: "shopping" }),
      stop("service", { category: "other" }),
    ];
    const texts = [
      "History museum with permanent and special exhibits; admission fees apply.",
      "Cultural center with craft demonstrations and performances.",
      "Scenic observation experience with a lift and viewing platform.",
      "Garden trails with seasonal paid attractions and a visitor center.",
      "Casual restaurant serving noodles and rice mains; prices vary by dish.",
      "Market with shopping visits and optional guided experiences.",
      "Wellness venue offering treatment sessions and group workshops.",
    ];
    const websiteEvidence: ReadonlyMap<string, OfficialWebsiteEvidence> = new Map(
      activities.map((place, index) => [
        place.googlePlaceId!,
        {
          sourceUrl: `https://venue-${index}.example/visit`,
          lines: [texts[index]],
        },
      ]),
    );
    vi.mocked(providerJson).mockResolvedValue(
      completion(
        activities.map((_, index) => ({
          id: `e${index + 1}`,
          amount: 1200 + index * 500,
          basis: index === 6 ? "group" : "person",
        })),
      ),
    );
    const result = await enrichMissingPrices(fixture(activities), { websiteEvidence });
    expect(providerJson).toHaveBeenCalledOnce();
    expect(consumePlanningQuota).toHaveBeenCalledOnce();
    expect(requestedItems().map((item) => item.websiteText)).toEqual(texts.map((text) => [text]));
    for (const [index, place] of result.days[0].activities.entries()) {
      expect(place.priceEstimate).toMatchObject({
        min: 1200 + index * 500,
        max: 1200 + index * 500,
        currency: "USD",
        method: "ai",
        scope: "official-website",
        sourceUrl: `https://venue-${index}.example/visit`,
        basis: index === 6 ? "group" : "person",
      });
      expect(activityPriceSource(place)).toBe("ai");
      expect(place.officialTicket).toBeUndefined();
    }
    expect(itinerarySchema.safeParse(result).success).toBe(true);
    expect(requestBody().messages[0].content).toContain(
      "venue type, activities and fee information",
    );
    expect(requestBody().messages[0].content).toContain(
      "Do not quote or convert arbitrary published fees",
    );
    expect(JSON.stringify(requestBody().messages)).not.toMatch(
      /venue-\d\.example|Google-only|google_museum/,
    );
  });

  it("keeps website-context estimates in trip currency while generic aliases retain their old scope", async () => {
    const trip = fixture([stop("site"), stop("generic")]);
    vi.mocked(providerJson).mockResolvedValue(
      completion([
        { id: "e1", amount: 2500, basis: "person" },
        { id: "e2", amount: 1700, basis: "group" },
      ]),
    );
    const result = await enrichMissingPrices(trip, {
      websiteEvidence: new Map([
        [
          "google_site",
          {
            sourceUrl: "https://site.example/fees",
            lines: [
              "An observation experience; published fees mention JPY 4000 for selected tickets.",
            ],
          },
        ],
      ]),
    });
    expect(result.days[0].activities[0].priceEstimate).toMatchObject({
      min: 2500,
      currency: "USD",
      scope: "official-website",
    });
    expect(result.days[0].activities[1].priceEstimate).toMatchObject({
      min: 1700,
      currency: "USD",
      basis: "group",
      scope: "city-category",
    });
    expect(result.days[0].activities[1].priceEstimate).not.toHaveProperty("sourceUrl");
    expect(requestedItems()[1]).not.toHaveProperty("websiteText");
  });

  it("keeps exact native-menu selection stronger than additional website context", async () => {
    const trip = fixture([stop("meal", { category: "food" })]);
    const options = {
      websiteEvidence: new Map([
        [
          "google_meal",
          {
            sourceUrl: "https://restaurant.example/about",
            lines: ["A casual noodle restaurant with seasonal dishes."],
          },
        ],
      ]),
      menuEvidence: new Map([
        [
          "google_meal",
          {
            sourceUrl: "https://restaurant.example/menu",
            currency: "JPY",
            items: [{ label: "Noodle main", amount: 1200 }],
          },
        ],
      ]),
    };
    vi.mocked(providerJson).mockResolvedValue(
      completion([{ id: "e1", amount: 1200, basis: "person" }]),
    );
    const result = await enrichMissingPrices(trip, options);
    expect(requestedItems()[0]).toMatchObject({
      websiteText: options.websiteEvidence.get("google_meal")!.lines,
      menu: { currency: "JPY", items: [{ label: "Noodle main", amount: 1200 }] },
    });
    expect(result.days[0].activities[0].priceEstimate).toMatchObject({
      min: 1200,
      currency: "JPY",
      basis: "person",
      scope: "official-menu",
      sourceUrl: "https://restaurant.example/menu",
    });
    vi.mocked(providerJson).mockResolvedValue(
      completion([{ id: "e1", amount: 2500, basis: "person" }]),
    );
    const unsupported = await enrichMissingPrices(trip, options);
    expect(unsupported.days[0].activities[0].priceEstimate).toBeUndefined();
  });

  it("retains independent venue text while excluding listing IDs, links and private values", async () => {
    const trip = fixture([stop("site", { name: "Heritage Museum" })]);
    await enrichMissingPrices(trip, {
      privateValues: ["privatePerson"],
      websiteEvidence: new Map([
        [
          "google_site",
          {
            sourceUrl: "https://official.example/visit",
            lines: [
              "Heritage Museum offers historical exhibits. Contact visitor@example.test privatePerson",
              "https://official.example/visit",
              "www.official.example",
              "  ",
              ...Array.from({ length: 20 }, (_, index) => `Exhibit ${index} ${"x".repeat(1600)}`),
            ],
          },
        ],
      ]),
    });
    const item = requestedItems()[0];
    expect(item).not.toHaveProperty("name");
    expect(item.websiteText).toHaveLength(8);
    expect(item.websiteText!.every((line) => line.length <= 240)).toBe(true);
    expect(item.websiteText![0]).toContain("Heritage Museum offers historical exhibits");
    const encoded = JSON.stringify(requestBody().messages);
    for (const value of [
      "official.example",
      "visitor@example.test",
      "privatePerson",
      "google_site",
    ])
      expect(encoded).not.toContain(value);
  });

  it.each([
    { sourceUrl: "http://official.example/visit", lines: ["Museum exhibits"] },
    { sourceUrl: "https://user:secret@official.example/visit", lines: ["Museum exhibits"] },
    { sourceUrl: "https://official.example/visit", lines: [] },
    {
      sourceUrl: "https://official.example/visit",
      lines: ["https://official.example/visit", "  "],
    },
  ])("uses the generic path when no safe website text remains: %j", async (evidence) => {
    const result = await enrichMissingPrices(fixture(), {
      websiteEvidence: new Map([["google_main", evidence]]),
    });
    expect(requestedItems()[0]).not.toHaveProperty("websiteText");
    expect(result.days[0].activities[0].priceEstimate).toMatchObject({
      scope: "city-category",
      currency: "USD",
    });
    expect(result.days[0].activities[0].priceEstimate).not.toHaveProperty("sourceUrl");
  });

  it("does not replace existing prices and preserves unsupported null website estimates as unknown", async () => {
    const trip = fixture([
      stop("source", { cost: 2500, costStatus: "source" }),
      stop("saved", { priceEstimate: existing }),
      stop("missing"),
    ]);
    vi.mocked(providerJson).mockResolvedValue(
      completion([{ id: "e1", amount: null, basis: "person" }]),
    );
    const result = await enrichMissingPrices(trip, {
      websiteEvidence: new Map(
        trip.days[0].activities.map((place) => [
          place.googlePlaceId!,
          {
            sourceUrl: "https://official.example/visit",
            lines: ["Museum exhibits and activities."],
          },
        ]),
      ),
    });
    expect(requestedItems()).toHaveLength(1);
    expect(result.days[0].activities[0].cost).toBe(2500);
    expect(result.days[0].activities[1].priceEstimate).toEqual(existing);
    expect(result.days[0].activities[2].priceEstimate).toBeUndefined();
    expect(result.limitations).toEqual([expect.stringContaining("could not be estimated")]);
  });

  it("uses separate native-currency menu evidence per food alias in the same existing batch", async () => {
    const trip = fixture([
      stop("bistro", {
        category: "food",
        alternatives: [alternative("ramen", { category: "food" })],
      }),
      stop("generic", { category: "food" }),
    ]);
    const menuEvidence: ReadonlyMap<string, OfficialMenuEvidence> = new Map([
      [
        "google_bistro",
        {
          sourceUrl: "https://bistro.example/menu",
          currency: "EUR",
          items: [
            { label: "Pasta main", amount: 1800 },
            { label: "Fish main", amount: 2400 },
          ],
        },
      ],
      [
        "google_ramen",
        {
          sourceUrl: "https://ramen.example/menu",
          currency: "JPY",
          items: [
            { label: "Ramen bowl", amount: 1200 },
            { label: "Noodle set", amount: 1800 },
          ],
        },
      ],
    ]);
    vi.mocked(providerJson).mockResolvedValue(
      completion([
        { id: "e3", amount: 2100, basis: "group" },
        { id: "e1", amount: 2400, basis: "person" },
        { id: "e2", amount: 1200, basis: "person" },
      ]),
    );
    const result = await enrichMissingPrices(trip, { menuEvidence });
    expect(providerJson).toHaveBeenCalledOnce();
    expect(consumePlanningQuota).toHaveBeenCalledOnce();
    expect(requestedItems()).toEqual([
      {
        id: "e1",
        category: "food",
        menu: { currency: "EUR", items: menuEvidence.get("google_bistro")!.items },
      },
      {
        id: "e2",
        category: "food",
        menu: { currency: "JPY", items: menuEvidence.get("google_ramen")!.items },
      },
      { id: "e3", category: "food" },
    ]);
    const [bistro, generic] = result.days[0].activities;
    expect(bistro.priceEstimate).toMatchObject({
      min: 2400,
      max: 2400,
      currency: "EUR",
      basis: "person",
      method: "ai",
      scope: "official-menu",
      sourceUrl: "https://bistro.example/menu",
    });
    expect(bistro.alternatives![0].priceEstimate).toMatchObject({
      min: 1200,
      max: 1200,
      currency: "JPY",
      basis: "person",
      method: "ai",
      scope: "official-menu",
      sourceUrl: "https://ramen.example/menu",
    });
    expect(generic.priceEstimate).toMatchObject({
      min: 2100,
      currency: "USD",
      basis: "group",
      scope: "city-category",
    });
    expect(generic.priceEstimate).not.toHaveProperty("sourceUrl");
    expect(itinerarySchema.safeParse(result).success).toBe(true);
    const body = requestBody();
    expect(body.messages[0].content).toContain("representative regular meal");
    expect(body.messages[0].content).toContain("Do not convert currency");
    expect(body.response_format.json_schema.schema.properties.estimates.items.required).toEqual([
      "id",
      "amount",
      "basis",
    ]);
    const encoded = JSON.stringify(body.messages);
    for (const value of [
      "bistro.example",
      "ramen.example",
      "Google-only",
      "google_bistro",
      "google_ramen",
    ])
      expect(encoded).not.toContain(value);
  });

  it.each([
    { amount: 9999, basis: "person" },
    { amount: 1800, basis: "group" },
    { amount: null, basis: "person" },
  ])("leaves a menu estimate unknown when the choice is unsupported: %j", async (choice) => {
    const trip = fixture([stop("meal", { category: "food" })]);
    vi.mocked(providerJson).mockResolvedValue(completion([{ id: "e1", ...choice }]));
    const result = await enrichMissingPrices(trip, {
      menuEvidence: new Map([
        [
          "google_meal",
          {
            sourceUrl: "https://meal.example/menu",
            currency: "EUR",
            items: [{ label: "Pasta main", amount: 1800 }],
          },
        ],
      ]),
    });
    expect(result.days[0].activities[0].priceEstimate).toBeUndefined();
    expect(result.days[0].activities[0].officialTicket).toBeUndefined();
    expect(result.limitations).toEqual([expect.stringContaining("could not be estimated")]);
    expect(providerJson).toHaveBeenCalledOnce();
  });

  it("does not accept another restaurant's menu amount while retaining a valid sibling result", async () => {
    const trip = fixture([
      stop("first", { category: "food" }),
      stop("second", { category: "food" }),
    ]);
    vi.mocked(providerJson).mockResolvedValue(
      completion([
        { id: "e1", amount: 3000, basis: "person" },
        { id: "e2", amount: 3000, basis: "person" },
      ]),
    );
    const result = await enrichMissingPrices(trip, {
      menuEvidence: new Map([
        [
          "google_first",
          {
            sourceUrl: "https://first.example/menu",
            currency: "USD",
            items: [{ label: "Noodle main", amount: 1200 }],
          },
        ],
        [
          "google_second",
          {
            sourceUrl: "https://second.example/menu",
            currency: "EUR",
            items: [{ label: "Dinner main", amount: 3000 }],
          },
        ],
      ]),
    });
    expect(result.days[0].activities[0].priceEstimate).toBeUndefined();
    expect(result.days[0].activities[1].priceEstimate).toMatchObject({
      min: 3000,
      scope: "official-menu",
      currency: "EUR",
    });
  });

  it("bounds and redacts menu labels and amounts without sending URLs or lunch-only metadata", async () => {
    const trip = fixture([stop("meal", { category: "food" })]);
    await enrichMissingPrices(trip, {
      privateValues: ["privatePerson"],
      menuEvidence: new Map([
        [
          "google_meal",
          {
            sourceUrl: "https://official.example/menu",
            currency: "JPY",
            items: [
              {
                label: "Pasta traveler@example.test privatePerson https://public.example/menu",
                amount: 1550,
                lunchOnly: true,
              },
              { label: "", amount: 1000 },
              { label: "Bad", amount: -1 },
              { label: "Bad", amount: Number.NaN },
              { label: "Bad", amount: 1.5 },
              ...Array.from({ length: 20 }, (_, index) => ({
                label: `Main ${index} ${"x".repeat(180)}`,
                amount: 2000 + index,
              })),
            ],
          },
        ],
      ]),
    });
    const menu = requestedItems()[0].menu!;
    expect(menu.items).toHaveLength(12);
    expect(menu.currency).toBe("JPY");
    expect(
      menu.items.every((item) => item.label.length <= 120 && Number.isSafeInteger(item.amount)),
    ).toBe(true);
    expect(menu.items[0]).toEqual({
      label: "Pasta [email removed] [account value removed]",
      amount: 1550,
    });
    const encoded = JSON.stringify(requestBody().messages);
    for (const value of [
      "official.example",
      "public.example",
      "traveler@example.test",
      "privatePerson",
      "lunchOnly",
    ])
      expect(encoded).not.toContain(value);
  });

  it.each([
    { sourceUrl: "http://official.example/menu" },
    { sourceUrl: "https://user:password@official.example/menu" },
    { currency: "usd" },
    { items: [{ label: "Invalid", amount: -1 }] },
  ])(
    "does not label generic estimates as sourced from invalid menu evidence: %j",
    async (patch) => {
      const trip = fixture([stop("meal", { category: "food" })]);
      const result = await enrichMissingPrices(trip, {
        menuEvidence: new Map([
          [
            "google_meal",
            {
              sourceUrl: "https://official.example/menu",
              currency: "USD",
              items: [{ label: "Main", amount: 1700 }],
              ...patch,
            },
          ],
        ]),
      });
      expect(requestedItems()[0]).not.toHaveProperty("menu");
      expect(result.days[0].activities[0].priceEstimate).toMatchObject({
        min: 1700,
        scope: "city-category",
      });
      expect(result.days[0].activities[0].priceEstimate).not.toHaveProperty("sourceUrl");
    },
  );

  it("uses the required canonical menu key and never attaches food menus to a non-food alias", async () => {
    const trip = fixture([
      stop("google", { category: "food" }),
      stop("manual", { category: "food", googlePlaceId: null }),
      stop("museum", { category: "museum" }),
    ]);
    const menu = {
      sourceUrl: "https://official.example/menu",
      currency: "EUR",
      items: [{ label: "Main", amount: 1700 }],
    };
    const result = await enrichMissingPrices(trip, {
      menuEvidence: new Map([
        ["candidate_google", menu],
        ["candidate_manual", menu],
        ["google_museum", menu],
      ]),
    });
    expect(requestedItems().map((item) => Boolean(item.menu))).toEqual([false, true, false]);
    expect(result.days[0].activities[1].priceEstimate).toMatchObject({
      scope: "official-menu",
      currency: "EUR",
    });
    expect(result.days[0].activities[2].priceEstimate).toMatchObject({
      scope: "city-category",
      currency: "USD",
    });
  });

  it("sends independent same-category venue names in one batch and maps distinct returned amounts by alias", async () => {
    const independentSources = (provider: "user" | "geoapify") => [
      { provider, id: provider, url: null, retrievedAt: "2026-12-07T00:00:00Z" },
    ];
    const trip = fixture([
      stop("cafe", {
        name: "Canal Café",
        category: "food",
        googlePlaceId: null,
        sources: independentSources("geoapify"),
        alternatives: [
          alternative("bistro", {
            name: "Garden Bistro",
            category: "food",
            googlePlaceId: null,
            sources: independentSources("user"),
          }),
        ],
      }),
      stop("dining", {
        name: "Grand Dining Room",
        category: "food",
        googlePlaceId: null,
        sources: independentSources("geoapify"),
      }),
      stop("google", { name: "Google-only restaurant name", category: "food" }),
    ]);
    vi.mocked(providerJson).mockResolvedValue(
      completion([
        { id: "e4", amount: 2200, basis: "person" },
        { id: "e2", amount: 3800, basis: "person" },
        { id: "e1", amount: 950, basis: "person" },
        { id: "e3", amount: 7800, basis: "person" },
      ]),
    );

    const result = await enrichMissingPrices(trip);
    expect(providerJson).toHaveBeenCalledOnce();
    expect(requestedItems()).toEqual([
      { id: "e1", category: "food", name: "Canal Café" },
      { id: "e2", category: "food", name: "Garden Bistro" },
      { id: "e3", category: "food", name: "Grand Dining Room" },
      { id: "e4", category: "food" },
    ]);
    const [cafe, dining, google] = result.days[0].activities;
    expect([
      cafe.priceEstimate?.min,
      cafe.alternatives![0].priceEstimate?.min,
      dining.priceEstimate?.min,
      google.priceEstimate?.min,
    ]).toEqual([950, 3800, 7800, 2200]);
    for (const place of [cafe, cafe.alternatives![0], dining, google]) {
      expect(place.priceEstimate).toMatchObject({
        max: place.priceEstimate!.min,
        currency: "USD",
        scope: "city-category",
        method: "ai",
      });
    }
    const encoded = JSON.stringify(requestBody());
    expect(encoded).not.toContain("Google-only restaurant name");
    expect(encoded).not.toContain("google_google");
    expect(encoded).not.toContain("candidate_cafe");
  });

  it("redacts and bounds permitted names while keeping Google-linked and unapproved-source items anonymous", async () => {
    const trip = fixture([
      stop("redacted", {
        name: `  Canal Café traveler@example.test username=alice privatePerson ${"x".repeat(160)}`.slice(
          0,
          160,
        ),
        category: "food",
        googlePlaceId: null,
        sources: [{ provider: "user", id: "manual", url: null, retrievedAt: "2026-12-07" }],
      }),
      stop("google_id", {
        name: "Private Google-linked venue",
        category: "food",
        sources: [{ provider: "user", id: "manual", url: null, retrievedAt: "2026-12-07" }],
      }),
      stop("google_source", {
        name: "Private Google-sourced venue",
        category: "food",
        googlePlaceId: null,
      }),
      stop("demo_source", {
        name: "Demo-only venue",
        category: "food",
        googlePlaceId: null,
        sources: [{ provider: "demo", id: "sample", url: null, retrievedAt: "2026-12-07" }],
      }),
    ]);
    await enrichMissingPrices(trip, { privateValues: ["privatePerson"] });
    const items = requestedItems();
    expect(items).toHaveLength(4);
    expect(items[0].name).toHaveLength(160);
    expect(items[0].name).toMatch(/^Canal Café /);
    expect(items[0].name).toContain("[email removed]");
    expect(items[0].name).toContain("[account value removed]");
    expect(items.slice(1)).toEqual([
      { id: "e2", category: "food" },
      { id: "e3", category: "food" },
      { id: "e4", category: "food" },
    ]);
    const encoded = JSON.stringify(requestBody());
    for (const value of [
      "traveler@example.test",
      "alice",
      "privatePerson",
      "Private Google-linked venue",
      "Private Google-sourced venue",
      "Demo-only venue",
    ])
      expect(encoded).not.toContain(value);
  });

  it("adds single-value independent prices to the final main stop and server-supplemented alternative", async () => {
    const trip = fixture([stop("main", { alternatives: [alternative("flatiron")] })]);
    const before = structuredClone(trip);
    vi.mocked(providerJson).mockResolvedValue(
      completion([
        { id: "e1", amount: 2500, basis: "person" },
        { id: "e2", amount: 3200, basis: "group" },
      ]),
    );
    const result = await enrichMissingPrices(trip);
    const main = result.days[0].activities[0];
    expect(main.priceEstimate).toMatchObject({
      min: 2500,
      max: 2500,
      currency: "USD",
      basis: "person",
      method: "ai",
      scope: "city-category",
    });
    expect(main.alternatives![0].priceEstimate).toMatchObject({
      min: 3200,
      max: 3200,
      basis: "group",
      currency: "USD",
    });
    expect(Number.isFinite(Date.parse(main.priceEstimate!.estimatedAt))).toBe(true);
    expect(main.cost).toBeNull();
    expect(main.costRange).toBeNull();
    expect(main.name).toBe(before.days[0].activities[0].name);
    expect(trip).toEqual(before);
    expect(result.limitations).toEqual([]);
    expect(itinerarySchema.safeParse(result).success).toBe(true);
    expect(consumePlanningQuota).toHaveBeenCalledOnce();
    expect(await enrichMissingPrices(result)).toBe(result);
    expect(providerJson).toHaveBeenCalledOnce();
  });

  it("deduplicates canonical references across main stops and alternatives while preserving known instances", async () => {
    const trip = fixture([
      stop("main"),
      stop("other", {
        cost: 500,
        alternatives: [alternative("alias", { googlePlaceId: "google_main" })],
      }),
      stop("known", { googlePlaceId: "google_main", cost: 900, costStatus: "user" }),
    ]);
    const result = await enrichMissingPrices(trip);
    expect(requestedItems()).toEqual([{ id: "e1", category: "sightseeing" }]);
    const [main, other, known] = result.days[0].activities;
    expect(other.alternatives![0].priceEstimate).toEqual(main.priceEstimate);
    expect(known.cost).toBe(900);
    expect(known.priceEstimate).toBeUndefined();
  });

  it("skips source ranges, verified free prices, user prices, legacy costs and existing AI estimates", async () => {
    const trip = fixture([
      stop("range", { costRange: { min: 1000, max: 2000, currency: "EUR" } }),
      stop("free", { priceLevel: "PRICE_LEVEL_FREE" }),
      stop("user", { cost: 1700, costStatus: "user" }),
      stop("legacy", { cost: 400, costStatus: "estimated" }),
      stop("zero", { cost: 0 }),
      stop("existing", { priceEstimate: existing }),
    ]);
    expect(await enrichMissingPrices(trip)).toBe(trip);
    expect(planningModels).not.toHaveBeenCalled();
    expect(consumePlanningQuota).not.toHaveBeenCalled();
    expect(providerJson).not.toHaveBeenCalled();
  });

  it("reuses an existing canonical AI estimate for missing references without copying user costs or requesting again", async () => {
    const trip = fixture([
      stop("missing"),
      stop("other", {
        cost: 600,
        alternatives: [
          alternative("alias", { googlePlaceId: "google_missing", priceEstimate: existing }),
        ],
      }),
      stop("user", { googlePlaceId: "google_missing", cost: 900, costStatus: "user" }),
    ]);
    const result = await enrichMissingPrices(trip);
    expect(result.days[0].activities[0].priceEstimate).toEqual(existing);
    expect(result.days[0].activities[0].cost).toBeNull();
    expect(result.days[0].activities[2].cost).toBe(900);
    expect(result.days[0].activities[2].priceEstimate).toBeUndefined();
    expect(result.days[0].activities[1].alternatives![0]).toEqual(
      trip.days[0].activities[1].alternatives![0],
    );
    expect(planningModels).not.toHaveBeenCalled();
    expect(consumePlanningQuota).not.toHaveBeenCalled();
    expect(providerJson).not.toHaveBeenCalled();
    expect(result.limitations).toEqual([]);
  });

  it("keeps an explicit zero AI allowance distinguishable from a source-backed free price", async () => {
    vi.mocked(providerJson).mockResolvedValue(
      completion([{ id: "e1", amount: 0, basis: "person" }]),
    );
    const result = await enrichMissingPrices(fixture());
    const main = result.days[0].activities[0];
    expect(main.priceEstimate).toMatchObject({ min: 0, max: 0, method: "ai" });
    expect(main.cost).toBeNull();
    expect(main.priceLevel).toBeNull();
    expect(activityPriceSource(main)).toBe("ai");
  });

  it("leaves unsupported null estimates unknown and explains the remaining uncertainty", async () => {
    vi.mocked(providerJson).mockResolvedValue(
      completion([{ id: "e1", amount: null, basis: "person" }]),
    );
    const result = await enrichMissingPrices(fixture());
    expect(result.days[0].activities[0].priceEstimate).toBeUndefined();
    expect(result.days[0].activities[0].cost).toBeNull();
    expect(result.limitations).toEqual([expect.stringContaining("could not be estimated")]);
  });

  it("also estimates unmatched manual stops without sending their activity IDs", async () => {
    const result = await enrichMissingPrices(
      fixture([stop("manual", { placeId: null, googlePlaceId: null })]),
    );
    expect(result.days[0].activities[0].priceEstimate).toBeTruthy();
    expect(requestBody().messages[1].content).not.toContain("activity_manual");
  });

  it("sends only anonymous categories and redacted user trip context, with existing free-provider settings", async () => {
    const trip = fixture([
      stop("main", { priceLevel: "PRICE_LEVEL_EXPENSIVE", alternatives: [alternative("other")] }),
    ]);
    trip.input.destination = "New York, traveler@example.com username=secretperson";
    const env = { ...process.env };
    await enrichMissingPrices(trip, { privateValues: ["secretperson"], requestId: "request-123" });
    const body = requestBody();
    const encoded = JSON.stringify(body);
    for (const text of [
      "Google-only",
      "google_main",
      "candidate_main",
      "40.7411",
      "73.9897",
      "PRICE_LEVEL_EXPENSIVE",
      "traveler@example.com",
      "secretperson",
      "test-only-key",
    ])
      expect(encoded).not.toContain(text);
    expect(JSON.parse(body.messages[1].content)).toEqual({
      destination: expect.stringContaining("New York"),
      startDate: trip.input.startDate,
      endDate: trip.input.endDate,
      currency: "USD",
      minorUnitDigits: 2,
      travelers: 2,
      items: [
        { id: "e1", category: "sightseeing" },
        { id: "e2", category: "sightseeing" },
      ],
    });
    expect(body.provider).toMatchObject({
      max_price: { prompt: 0, completion: 0 },
      require_parameters: true,
      data_collection: "allow",
      zdr: false,
    });
    expect(body.response_format.json_schema).toMatchObject({
      name: "price_estimates",
      strict: true,
    });
    expect(body.response_format.json_schema.schema.additionalProperties).toBe(false);
    expect(body.response_format.json_schema.schema.properties.estimates.items.required).toEqual([
      "id",
      "amount",
      "basis",
    ]);
    expect(providerJson).toHaveBeenCalledWith(
      "https://openrouter.ai/api/v1/chat/completions",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer test-only-key" }),
        signal: expect.any(AbortSignal),
      }),
      expect.any(Number),
      "chat-stream",
      expect.objectContaining({ requestId: "request-123" }),
    );
    expect(process.env).toEqual(env);
  });

  it("prices all eight mains ahead of their 24 alternatives without changing traversal aliases when the later batch fails", async () => {
    const trip = fixture(
      Array.from({ length: 8 }, (_, index) =>
        stop(`main_${index}`, {
          alternatives: Array.from({ length: 3 }, (_, option) =>
            alternative(`option_${index}_${option}`),
          ),
        }),
      ),
    );
    vi.mocked(providerJson)
      .mockImplementationOnce(async (_url, options) => {
        const items: { id: string }[] = JSON.parse(
          JSON.parse(String(options?.body)).messages[1].content,
        ).items;
        return completion(
          items.map(({ id }) => ({ id, amount: Number(id.slice(1)) * 100, basis: "person" })),
        ) as never;
      })
      .mockRejectedValue(new Error("sensitive later batch failure"));
    const result = await enrichMissingPrices(trip);
    const mainAliases = Array.from({ length: 8 }, (_, index) => `e${index * 4 + 1}`);
    const alternativeAliases = Array.from({ length: 32 }, (_, index) => `e${index + 1}`).filter(
      (id) => !mainAliases.includes(id),
    );
    const firstBatchIds = [...mainAliases, ...alternativeAliases.slice(0, 16)];
    expect(providerJson).toHaveBeenCalledTimes(2);
    expect(consumePlanningQuota).toHaveBeenCalledTimes(2);
    expect(requestedItems(0).map((item) => item.id)).toEqual(firstBatchIds);
    expect(requestedItems(1).map((item) => item.id)).toEqual(alternativeAliases.slice(16));
    const mains = result.days[0].activities;
    expect(mains.map((place) => place.priceEstimate?.min)).toEqual(
      mainAliases.map((id) => Number(id.slice(1)) * 100),
    );
    mains.forEach((place, index) =>
      place.alternatives!.forEach((option, optionIndex) => {
        const alias = `e${index * 4 + optionIndex + 2}`;
        expect(option.priceEstimate?.min).toBe(
          firstBatchIds.includes(alias) ? Number(alias.slice(1)) * 100 : undefined,
        );
      }),
    );
    expect(result.limitations).toEqual([expect.stringContaining("could not be estimated")]);
    expect(JSON.stringify(result.limitations)).not.toContain("sensitive");
  });

  it("limits requests to 24 unique items per batch with bounded tokens", async () => {
    const result = await enrichMissingPrices(
      fixture(Array.from({ length: 25 }, (_, index) => stop(String(index)))),
    );
    expect(providerJson).toHaveBeenCalledTimes(2);
    expect(consumePlanningQuota).toHaveBeenCalledTimes(2);
    expect(requestedItems(0)).toHaveLength(24);
    expect(requestedItems(1)).toEqual([{ id: "e25", category: "sightseeing" }]);
    expect(requestBody(0).max_tokens).toBeLessThanOrEqual(8192);
    expect(
      result.days
        .flatMap((day) => day.activities)
        .every((activity) => activity.priceEstimate?.min === 1700),
    ).toBe(true);
  });

  it("preserves valid earlier batches if a later provider request fails", async () => {
    vi.mocked(providerJson)
      .mockImplementationOnce(async (_url, options) => autoCompletion(options) as never)
      .mockRejectedValue(new Error("sensitive provider detail"));
    const result = await enrichMissingPrices(
      fixture(Array.from({ length: 25 }, (_, index) => stop(String(index)))),
    );
    const activities = result.days.flatMap((day) => day.activities);
    expect(activities.slice(0, 24).every((activity) => activity.priceEstimate)).toBe(true);
    expect(activities[24].priceEstimate).toBeUndefined();
    expect(result.limitations).toEqual([expect.stringContaining("could not be estimated")]);
    expect(JSON.stringify(result.limitations)).not.toContain("sensitive");
  });

  it("applies a well-formed returned subset while leaving omitted known aliases unknown without retrying", async () => {
    const trip = fixture([stop("omitted"), stop("returned")]);
    vi.mocked(providerJson).mockResolvedValue(
      completion([{ id: "e2", amount: 1900, basis: "person" }]),
    );
    const result = await enrichMissingPrices(trip);
    expect(result.days[0].activities[0].priceEstimate).toBeUndefined();
    expect(result.days[0].activities[0].cost).toBeNull();
    expect(result.days[0].activities[1].priceEstimate).toMatchObject({
      min: 1900,
      max: 1900,
      currency: "USD",
      basis: "person",
      scope: "city-category",
    });
    expect(result.limitations).toEqual([expect.stringContaining("could not be estimated")]);
    expect(providerJson).toHaveBeenCalledOnce();
    expect(consumePlanningQuota).toHaveBeenCalledOnce();
  });

  it.each([
    [
      { id: "e1", amount: 1000, basis: "person" },
      { id: "e1", amount: 2000, basis: "person" },
    ],
    [
      { id: "e1", amount: 1000, basis: "person" },
      { id: "unknown", amount: 2000, basis: "person" },
    ],
    [
      { id: "e1", amount: 1000, basis: "person" },
      { id: "e2", amount: -1, basis: "person" },
    ],
    [
      { id: "e1", amount: 1000, basis: "person" },
      { id: "e2", amount: 1.5, basis: "person" },
    ],
    [
      { id: "e1", amount: 1000, basis: "person" },
      { id: "e2", amount: 1000000001, basis: "person" },
    ],
    [
      { id: "e1", amount: 1000, basis: "person" },
      { id: "e2", amount: 2000, basis: "family" },
    ],
    [
      { id: "e1", amount: 1000, basis: "person" },
      { id: "e2", amount: 2000, basis: "person", currency: "EUR" },
    ],
  ])("rejects a malformed whole batch without applying partial prices (%#)", async (...items) => {
    vi.mocked(providerJson).mockResolvedValue(completion(items));
    const result = await enrichMissingPrices(fixture([stop("a"), stop("b")]));
    expect(result.days[0].activities.every((activity) => !activity.priceEstimate)).toBe(true);
    expect(result.limitations).toHaveLength(1);
    expect(providerJson).toHaveBeenCalledOnce();
  });

  it.each(["missing-key", "paid-model", "invalid-base", "invalid-privacy"])(
    "keeps the trip usable for %s configuration",
    async (kind) => {
      if (kind === "missing-key") vi.stubEnv("OPENROUTER_API_KEY", "replace_me");
      if (kind === "paid-model") vi.stubEnv("OPENROUTER_MODEL", "test/paid");
      if (kind === "invalid-base")
        vi.stubEnv("OPENROUTER_BASE_URL", "https://untrusted.example/api/v1");
      if (kind === "invalid-privacy") vi.stubEnv("OPENROUTER_REQUIRE_ZDR", "maybe");
      const trip = fixture();
      const result = await enrichMissingPrices(trip);
      expect(result.days).toEqual(trip.days);
      expect(result.limitations).toHaveLength(1);
      expect(consumePlanningQuota).not.toHaveBeenCalled();
      expect(providerJson).not.toHaveBeenCalled();
    },
  );

  it("does not request prices in demo mode", async () => {
    vi.stubEnv("APP_MODE", "demo");
    const trip = fixture();
    expect(await enrichMissingPrices(trip)).toBe(trip);
    expect(planningModels).not.toHaveBeenCalled();
    expect(consumePlanningQuota).not.toHaveBeenCalled();
  });

  it("does not turn a planning quota failure into a failed itinerary or provider request", async () => {
    vi.mocked(consumePlanningQuota).mockRejectedValue(
      new AppError(429, "QUOTA_REACHED", "private quota detail"),
    );
    const result = await enrichMissingPrices(fixture());
    expect(result.days[0].activities[0].priceEstimate).toBeUndefined();
    expect(result.limitations).toEqual([expect.stringContaining("could not be estimated")]);
    expect(providerJson).not.toHaveBeenCalled();
    expect(consumePlanningQuota).toHaveBeenCalledOnce();
  });

  it("uses at most the three existing capability-checked free routes on upstream failures", async () => {
    vi.mocked(planningModels).mockResolvedValue([
      { id: "test/a:free", maxTokens: 8192 },
      { id: "test/b:free", maxTokens: 4096 },
      { id: "test/c:free", maxTokens: 2048 },
    ]);
    vi.mocked(providerJson).mockRejectedValue(
      new ProviderRequestError(503, { reasons: ["provider_error"] }),
    );
    const result = await enrichMissingPrices(fixture());
    expect(providerJson).toHaveBeenCalledTimes(3);
    expect(consumePlanningQuota).toHaveBeenCalledTimes(3);
    expect([requestBody(0).model, requestBody(1).model, requestBody(2).model]).toEqual([
      "test/a:free",
      "test/b:free",
      "test/c:free",
    ]);
    expect(result.days[0].activities[0].priceEstimate).toBeUndefined();
  });

  it("shares the existing bounded 429 retry budget between batches", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    let calls = 0;
    vi.mocked(providerJson).mockImplementation(async (_url, options) => {
      calls++;
      if (calls === 1 || calls >= 3)
        throw new ProviderRequestError(429, { reasons: ["rate_limit"] });
      return autoCompletion(options) as never;
    });
    const promise = enrichMissingPrices(
      fixture(Array.from({ length: 25 }, (_, index) => stop(String(index)))),
    );
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(2000);
    const result = await promise;
    expect(providerJson).toHaveBeenCalledTimes(4);
    expect(
      result.days.flatMap((day) => day.activities).filter((activity) => activity.priceEstimate),
    ).toHaveLength(24);
  });

  it("honors an already-cancelled request without catalog, quota or provider calls", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      enrichMissingPrices(fixture(), { signal: controller.signal }),
    ).rejects.toHaveProperty("name", "AbortError");
    expect(planningModels).not.toHaveBeenCalled();
    expect(consumePlanningQuota).not.toHaveBeenCalled();
    expect(providerJson).not.toHaveBeenCalled();
  });

  it("cancels a pending catalog read before any quota can be consumed", async () => {
    vi.mocked(planningModels).mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const pending = expect(
      enrichMissingPrices(fixture(), { signal: controller.signal }),
    ).rejects.toHaveProperty("name", "AbortError");
    controller.abort();
    await pending;
    expect(consumePlanningQuota).not.toHaveBeenCalled();
    expect(providerJson).not.toHaveBeenCalled();
  });

  it("checks cancellation again after quota and never starts the provider request", async () => {
    const controller = new AbortController();
    vi.mocked(consumePlanningQuota).mockImplementation(async () => controller.abort());
    await expect(
      enrichMissingPrices(fixture(), { signal: controller.signal }),
    ).rejects.toHaveProperty("name", "AbortError");
    expect(consumePlanningQuota).toHaveBeenCalledOnce();
    expect(providerJson).not.toHaveBeenCalled();
  });

  it("cancels an in-flight provider request instead of returning an apparently successful partial trip", async () => {
    const controller = new AbortController();
    vi.mocked(providerJson).mockImplementation(() => new Promise(() => {}));
    const pending = expect(
      enrichMissingPrices(fixture(), { signal: controller.signal }),
    ).rejects.toHaveProperty("name", "AbortError");
    await vi.waitFor(() => expect(providerJson).toHaveBeenCalledOnce());
    controller.abort();
    await pending;
    expect(consumePlanningQuota).toHaveBeenCalledOnce();
  });

  it("shares a 20-second total deadline across all batches and returns earlier prices on its own timeout", async () => {
    vi.useFakeTimers();
    vi.mocked(providerJson)
      .mockImplementationOnce(async (_url, options) => autoCompletion(options) as never)
      .mockImplementation(() => new Promise(() => {}));
    const pending = enrichMissingPrices(
      fixture(Array.from({ length: 25 }, (_, index) => stop(String(index)))),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(providerJson).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20000);
    const result = await pending;
    expect(
      result.days.flatMap((day) => day.activities).filter((activity) => activity.priceEstimate),
    ).toHaveLength(24);
    expect(result.limitations).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("finishes gracefully within the enclosing generation's remaining budget", async () => {
    vi.useFakeTimers();
    vi.mocked(providerJson).mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const pending = enrichMissingPrices(fixture(), {
      signal: controller.signal,
      timeBudgetMs: 150,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(providerJson).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(150);
    const result = await pending;
    expect(result.limitations).toHaveLength(1);
    expect(controller.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains independent prices through storage projection, JSON reload and Google refresh", async () => {
    const generated = await enrichMissingPrices(
      fixture([stop("main", { alternatives: [alternative("other")] })]),
    );
    const stored = itinerarySchema.parse(JSON.parse(JSON.stringify(googleReferences(generated))));
    expect(stored.days[0].activities[0].priceEstimate).toEqual(
      generated.days[0].activities[0].priceEstimate,
    );
    vi.mocked(googlePlace).mockImplementation(async (id) => ({
      id,
      googlePlaceId: id,
      name: "Fresh Google name",
      address: "Fresh Google address",
      location: null,
      category: "sightseeing",
      openingHours: null,
      hours: null,
      source: { provider: "google", id, url: null, retrievedAt: "2026-12-07T01:00:00Z" },
    }));
    const refreshed = await refreshGooglePlaces(stored);
    expect(refreshed.days[0].activities[0].priceEstimate).toEqual(
      generated.days[0].activities[0].priceEstimate,
    );
    expect(refreshed.days[0].activities[0].alternatives![0].priceEstimate).toEqual(
      generated.days[0].activities[0].alternatives![0].priceEstimate,
    );
    expect(activityPriceSource(refreshed.days[0].activities[0])).toBe("ai");
    expect(providerJson).toHaveBeenCalledOnce();
  });
});
