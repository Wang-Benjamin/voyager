import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { defaultTripInput, demoCandidates } from "@/lib/domain/demo";
import { activityCostLabel, totals, toItinerary } from "@/lib/domain/itinerary";
import { generateTrip } from "@/lib/server/planner";
import { createPlan, updatePlan } from "@/lib/server/plans";
import { repository, FileRepository } from "@/lib/server/repository";
import { retrievePlaces } from "@/lib/server/places";
import { planningModels } from "@/lib/server/planning-models";
import { officialTicketPrice } from "@/lib/server/official-ticket-price";
import type { Plan } from "@/lib/domain/schema";
import type { RequestUser } from "@/lib/server/session";

vi.mock("@/lib/server/places", () => ({ retrievePlaces: vi.fn() }));
vi.mock("@/lib/server/official-ticket-price", () => ({ officialTicketPrice: vi.fn() }));
vi.mock("@/lib/server/quotas", () => ({
  consumePlanningQuota: vi.fn(async () => {}),
  consumeQuota: vi.fn(async () => {}),
}));
vi.mock("@/lib/server/planning-models", () => ({
  planningModels: vi.fn(),
  coolDownModel: vi.fn(),
}));
vi.mock("@/lib/server/repository", async (original) => ({
  ...(await original<typeof import("@/lib/server/repository")>()),
  repository: vi.fn(),
}));
const fetchMock = vi.fn<typeof fetch>();
let directory = "";
const user: RequestUser = {
  uid: "price-owner",
  guest: false,
  profile: {
    uid: "price-owner",
    username: "PriceOwner",
    email: "owner@example.test",
    createdAt: "",
  },
};
const completion = (value: unknown) =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) } }] }));
const publishedAmounts = new Map([
  ["canonical-0", 1500],
  ["canonical-1", 0],
  ["canonical-3", 1900],
]);

beforeEach(async () => {
  vi.stubEnv("APP_MODE", "connected");
  vi.stubEnv("OPENROUTER_API_KEY", "test-only-placeholder");
  vi.stubEnv("OPENROUTER_MODEL", "openrouter/free");
  vi.stubEnv("OPENROUTER_FALLBACK_MODELS", "");
  vi.stubEnv("LLM_MAX_429_RETRIES", "0");
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  vi.mocked(officialTicketPrice)
    .mockReset()
    .mockImplementation(async (placeId, _date, options) => {
      const amount = publishedAmounts.get(placeId);
      if (placeId === "canonical-2")
        options.onWebsiteEvidence?.({
          sourceUrl: "https://building.example/visit",
          lines: ["Explore a public exhibition about the building's architecture."],
        });
      if (amount !== undefined) {
        return {
          status: "found",
          price: {
            amount,
            currency: "USD",
            sourceUrl: `https://museum.example/${placeId}/admission`,
            evidence:
              amount === 0
                ? "The sculpture is visible from the public sidewalk."
                : `Adult general admission: USD ${amount / 100}`,
            ...(amount === 0 &&
              options.freeVisitContext && { freeVisit: "public-viewing" as const }),
            checkedAt: "2026-12-07T12:00:00Z",
          },
        };
      }
      return { status: "unavailable", website: "https://museum.example/" };
    });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.mocked(planningModels).mockResolvedValue([{ id: "test/model:free", maxTokens: 8192 }]);
  directory = await mkdtemp(join(tmpdir(), "voyager-price-pipeline-"));
  vi.mocked(repository).mockReturnValue(new FileRepository(directory));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("final recommendation pricing and persistence", () => {
  it("batches the separate official lunch menus for a main stop and its alternatives", async () => {
    const input = {
      ...defaultTripInput(),
      destination: "Toronto",
      currency: "EUR" as const,
      endDate: defaultTripInput().startDate,
    };
    const sample = demoCandidates("Lisbon")!;
    const candidates = ["Restaurant A", "Restaurant B", "Restaurant C"].map((name, i) => ({
      ...sample.candidates[0],
      id: `restaurant-${i}`,
      googlePlaceId: `restaurant-${i}`,
      name,
      category: "food" as const,
      hours: null,
      openingHours: null,
      costRange: null,
      priceLevel: null,
      source: {
        ...sample.candidates[0].source,
        provider: "google" as const,
        id: `restaurant-${i}`,
      },
    }));
    const websites = new Map(candidates.map(({ id }) => [id, `https://${id}.example/menu`]));
    vi.mocked(retrievePlaces).mockResolvedValue({
      ...sample,
      candidates,
      center: candidates[0].location!,
      officialWebsites: websites,
    });
    vi.mocked(officialTicketPrice).mockImplementation(async (id, _date, options) => {
      const website = websites.get(id)!;
      if (id === "restaurant-0" || id === "restaurant-1") {
        const first = id === "restaurant-0";
        options.onMenuEvidence?.({
          sourceUrl: website,
          currency: "CAD",
          items: [{ label: first ? "Lunch set" : "Grilled salmon", amount: first ? 4800 : 3400 }],
        });
      }
      return { status: "unavailable", website };
    });
    fetchMock.mockImplementation(async (_url, options) => {
      const request = JSON.parse(options!.body as string);
      if (request.response_format.json_schema.name === "itinerary")
        return completion({
          clarification: null,
          limitations: [],
          days: [
            {
              date: input.startDate,
              title: "Lunch in Toronto",
              activities: [
                {
                  candidateId: "p1",
                  description: "Lunch.",
                  startTime: "12:00",
                  duration: 60,
                  cost: null,
                  costBasis: "person",
                  alternatives: [{ candidateId: "p2", reason: "Another lunch option." }],
                },
              ],
            },
          ],
        });
      const prompt = JSON.parse(request.messages[1].content);
      return completion({
        estimates: prompt.items.map(
          (item: { id: string; menu?: { items: { amount: number }[] } }) => ({
            id: item.id,
            amount: item.menu?.items[0].amount ?? 3000,
            basis: "person",
          }),
        ),
      });
    });
    const trip = await generateTrip(input);
    const activity = trip.days[0].activities[0];
    expect(activity.priceEstimate).toMatchObject({
      scope: "official-menu",
      min: 4800,
      max: 4800,
      currency: "CAD",
      sourceUrl: websites.get("restaurant-0"),
    });
    const alternative = activity.alternatives!.find(({ placeId }) => placeId === "restaurant-1")!;
    expect(alternative.priceEstimate).toMatchObject({
      scope: "official-menu",
      min: 3400,
      max: 3400,
      currency: "CAD",
      sourceUrl: websites.get("restaurant-1"),
    });
    expect(
      activity.alternatives!.find(({ placeId }) => placeId === "restaurant-2")?.priceEstimate,
    ).toMatchObject({ scope: "city-category", min: 3000, currency: "EUR" });
    expect(officialTicketPrice).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const request = JSON.parse(fetchMock.mock.calls[1][1]!.body as string);
    expect(JSON.stringify(request.messages)).not.toMatch(/Restaurant [ABC]|restaurant-\d/);
    expect(JSON.parse(request.messages[1].content).items).toHaveLength(3);

    const plan = await createPlan(trip, user, randomUUID());
    const saved = await repository().get<Plan>("plans", plan.id);
    expect(saved!.days[0].activities[0].priceEstimate).toEqual(activity.priceEstimate);
    expect(saved!.days[0].activities[0].alternatives![0].priceEstimate).toEqual(
      alternative.priceEstimate,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retrieves official quotes before estimating the remaining missing prices and saves both", async () => {
    const input = {
      ...defaultTripInput(),
      destination: "New York City",
      currency: "USD" as const,
      endDate: defaultTripInput().startDate,
    };
    const sample = demoCandidates("Lisbon")!;
    const candidates = ["Main venue", "Model alternative", "Flatiron Building", "Priced venue"].map(
      (name, index) => ({
        ...sample.candidates[0],
        id: `canonical-${index}`,
        googlePlaceId: `canonical-${index}`,
        name,
        category: "culture" as const,
        hours: null,
        openingHours: null,
        costRange: index === 3 ? { min: 2000, max: 3000, currency: "USD" } : null,
        source: {
          ...sample.candidates[0].source,
          provider: "google" as const,
          id: `canonical-${index}`,
        },
      }),
    );
    vi.mocked(retrievePlaces).mockResolvedValue({
      ...sample,
      candidates,
      center: candidates[0].location!,
      officialWebsites: new Map(
        candidates.map((place) => [place.id, `https://museum.example/${place.id}`]),
      ),
    });
    fetchMock.mockImplementation(async (_url, options) => {
      const request = JSON.parse(options!.body as string);
      if (request.response_format.json_schema.name === "itinerary")
        return completion({
          clarification: null,
          limitations: [],
          days: [
            {
              date: input.startDate,
              title: "A day out",
              activities: [
                {
                  candidateId: "p1",
                  description: "A cultural visit.",
                  startTime: "09:00",
                  duration: 60,
                  cost: null,
                  costBasis: "person",
                  alternatives: [{ candidateId: "p2", reason: "Another cultural visit." }],
                },
              ],
            },
          ],
        });
      const prompt = JSON.parse(request.messages[1].content);
      return completion({
        estimates: prompt.items.map((item: { id: string }, index: number) => ({
          id: item.id,
          amount: 1000 + index * 100,
          basis: "person",
        })),
      });
    });
    const trip = await generateTrip(input);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      vi
        .mocked(officialTicketPrice)
        .mock.calls.map(([id]) => id)
        .sort(),
    ).toEqual(["canonical-0", "canonical-1", "canonical-2", "canonical-3"]);
    for (const [id, , options] of vi.mocked(officialTicketPrice).mock.calls)
      expect(options.website).toBe(`https://museum.example/${id}`);
    const activity = trip.days[0].activities[0];
    expect(activity.officialTicket).toMatchObject({ amount: 1500, visitDate: input.startDate });
    expect(activity.priceEstimate).toBeUndefined();
    const quotedAlternative = activity.alternatives!.find(
      (option) => option.placeId === "canonical-1",
    )!;
    expect(quotedAlternative.officialTicket).toMatchObject({
      amount: 0,
      freeVisit: "public-viewing",
      visitDate: input.startDate,
    });
    expect(activityCostLabel(quotedAlternative, 2, "USD", input.startDate)).toBe("Free to view");
    expect(quotedAlternative.priceEstimate).toBeUndefined();
    expect(activity.alternatives?.map((option) => option.name)).toContain("Flatiron Building");
    const flatiron = activity.alternatives!.find((option) => option.name === "Flatiron Building")!;
    expect(flatiron.recommendationReason).toMatch(/Another retrieved option/);
    expect(flatiron.priceEstimate).toMatchObject({
      min: 1000,
      max: 1000,
      currency: "USD",
      scope: "official-website",
      sourceUrl: "https://building.example/visit",
    });
    expect(activityCostLabel(flatiron, 2, "USD")).toBe("$20.00 website estimate · group of 2");
    const sourcePriced = activity.alternatives!.find((option) => option.placeId === "canonical-3")!;
    expect(sourcePriced.officialTicket).toMatchObject({ amount: 1900, visitDate: input.startDate });
    expect(activityCostLabel(sourcePriced, 2, "USD")).toBe("$40.00–$60.00 est. · group of 2");
    expect(totals(trip).total).toBe(1500 * input.travelers);
    const pricingRequest = JSON.parse(fetchMock.mock.calls[1][1]!.body as string);
    expect(JSON.stringify(pricingRequest.messages)).not.toMatch(/Flatiron|canonical-|Main venue/);
    expect(JSON.parse(pricingRequest.messages[1].content).items).toEqual([
      {
        id: "e1",
        category: "culture",
        websiteText: ["Explore a public exhibition about the building's architecture."],
      },
    ]);

    const receipt = randomUUID();
    const plan = await createPlan(trip, user, receipt);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await createPlan(trip, user, receipt)).id).toBe(plan.id);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const stored = await repository().get<Plan>("plans", plan.id);
    expect(stored!.days[0].activities[0].officialTicket).toEqual(activity.officialTicket);
    expect(
      stored!.days[0].activities[0].alternatives!.find(
        (option) => option.placeId === quotedAlternative.placeId,
      )!.officialTicket,
    ).toEqual(quotedAlternative.officialTicket);
    expect(
      stored!.days[0].activities[0].alternatives!.find(
        (option) => option.placeId === flatiron.placeId,
      )!.priceEstimate,
    ).toEqual(flatiron.priceEstimate);

    // A legacy unpriced option is enriched on an authorized save, then retained in storage.
    const edited = toItinerary(plan);
    delete edited.days[0].activities[0].alternatives!.find(
      (option) => option.placeId === flatiron.placeId,
    )!.priceEstimate;
    const mutation = randomUUID();
    const updated = await updatePlan(plan.id, edited, user, plan.revision, mutation);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(officialTicketPrice).toHaveBeenCalledTimes(4);
    expect(
      updated.days[0].activities[0].alternatives!.find(
        (option) => option.placeId === flatiron.placeId,
      )!.priceEstimate,
    ).toMatchObject({ min: 1000, max: 1000 });
    await updatePlan(plan.id, edited, user, plan.revision, mutation);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await expect(
      updatePlan(plan.id, edited, { ...user, uid: "not-a-member" }, updated.revision, randomUUID()),
    ).rejects.toMatchObject({ code: "PLAN_NOT_FOUND" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
