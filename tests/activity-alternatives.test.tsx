// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { ActivityDetails } from "@/components/activity-details";
import { defaultTripInput, demoCandidates, makeDemoTrip } from "@/lib/domain/demo";
import { itinerarySchema, type Activity, type PriceEstimate } from "@/lib/domain/schema";
import type { PlaceDetails } from "@/lib/server/google";
import { ApiError } from "@/lib/client/api";

const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/client/api", async (original) => ({
  ...(await original<typeof import("@/lib/client/api")>()),
  api: mocks.api,
}));

const estimate: PriceEstimate = {
  min: 1500,
  max: 2500,
  currency: "USD",
  basis: "group",
  estimatedAt: "2026-12-07T00:00:00Z",
  method: "ai",
  scope: "city-category",
};

function details(name = "Sample place"): PlaceDetails {
  return {
    placeId: null,
    name,
    rating: null,
    ratingCount: null,
    hours: [],
    priceLevel: null,
    website: null,
    mapsUrl: null,
    reviews: [],
  };
}

function fixture() {
  const trip = makeDemoTrip(defaultTripInput())!;
  return { trip, activity: trip.days[0].activities[0] };
}

beforeEach(() => {
  mocks.api.mockReset().mockResolvedValue(details());
});
afterEach(cleanup);

describe("activity details", () => {
  it("shows only the current place and does not expose saved alternatives or a picker button", async () => {
    const { trip, activity } = fixture();
    render(<ActivityDetails activity={activity} trip={trip} onClose={vi.fn()} onEdit={vi.fn()} />);
    expect(screen.getByRole("dialog", { name: activity.name })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Alternatives" })).toBeNull();
    activity.alternatives!.forEach((alternative) => {
      expect(screen.queryByText(alternative.name, { exact: true })).toBeNull();
      expect(screen.queryByText(alternative.recommendationReason, { exact: true })).toBeNull();
      expect(
        screen.queryByRole("link", { name: `Search for ${alternative.name} in Google Maps` }),
      ).toBeNull();
    });
    expect(screen.queryByRole("button", { name: /alternative/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit activity" })).toBeTruthy();
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
    expect(mocks.api.mock.calls[0][0]).toBe("places/details");
  });

  it("keeps legacy trips without alternatives free of an empty section", async () => {
    const { trip, activity } = fixture();
    const legacy = { ...activity };
    delete legacy.alternatives;
    render(<ActivityDetails activity={legacy} trip={trip} onClose={vi.fn()} />);
    expect(screen.queryByRole("region", { name: "Alternatives" })).toBeNull();
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
  });

  it("explains the selected estimate scope, unit basis and date without an AI label", async () => {
    const { trip, activity } = fixture();
    trip.input.currency = "USD";
    const aiPriced = {
      ...activity,
      cost: null,
      costRange: null,
      priceLevel: null,
      costStatus: "unknown" as const,
      priceEstimate: estimate,
    };
    render(<ActivityDetails activity={aiPriced} trip={trip} onClose={vi.fn()} />);
    expect(
      screen.getByText(/USD per group\. Rough estimate for Lisbon and this activity category/),
    ).toBeTruthy();
    expect(screen.queryByText(/AI estimate/)).toBeNull();
    expect(screen.getByText(/generated Dec 7, 2026/)).toBeTruthy();
    expect(screen.getByText(/Check the venue's current prices before booking/)).toBeTruthy();
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
  });

  it("does not describe an overridden AI range as the current selected price", async () => {
    const { trip, activity } = fixture();
    trip.input.currency = "USD";
    const priced = {
      ...activity,
      cost: 4200,
      costStatus: "user" as const,
      priceEstimate: estimate,
    };
    render(<ActivityDetails activity={priced} trip={trip} onClose={vi.fn()} />);
    expect(screen.queryByText(/Rough estimate for/)).toBeNull();
    expect(screen.getByText("$84.00 · group of 2", { exact: true })).toBeTruthy();
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
  });

  it("explains a representative official-menu meal estimate and links its source without exposing alternatives", async () => {
    const { trip, activity } = fixture();
    trip.input.currency = "USD";
    const priced: Activity = {
      ...activity,
      category: "food",
      cost: null,
      costRange: null,
      priceLevel: null,
      costStatus: "unknown",
      priceEstimate: {
        ...estimate,
        min: 1800,
        max: 1800,
        basis: "person",
        scope: "official-menu",
        sourceUrl: "https://restaurant.example/menu",
      },
    };
    render(<ActivityDetails activity={priced} trip={trip} onClose={vi.fn()} />);
    expect(screen.getByText("$36.00 menu estimate · group of 2", { exact: true })).toBeTruthy();
    expect(
      screen.getByText(
        /\$18.00 USD per person. Estimates one meal per person from the official menu/,
      ),
    ).toBeTruthy();
    expect(screen.getByText(/Tax and tip are not included in this estimate/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "View official menu" }).getAttribute("href")).toBe(
      "https://restaurant.example/menu",
    );
    expect(screen.queryByText(/Rough estimate for/)).toBeNull();
    expect(screen.queryByRole("button", { name: /alternative/i })).toBeNull();
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
    expect(mocks.api.mock.calls[0][0]).toBe("places/details");
  });

  it.each(["person", "group"] as const)(
    "shows an official-website %s estimate with its source and scope explanation",
    async (basis) => {
      const { trip, activity } = fixture();
      trip.input.currency = "USD";
      const priced: Activity = {
        ...activity,
        category: "nature",
        cost: null,
        costRange: null,
        priceLevel: null,
        costStatus: "unknown",
        priceEstimate: {
          ...estimate,
          min: 1800,
          max: 1800,
          basis,
          scope: "official-website",
          sourceUrl: "https://activity.example/prices",
        },
      };
      render(<ActivityDetails activity={priced} trip={trip} onClose={vi.fn()} />);
      expect(
        screen.getByText(
          `${basis === "person" ? "$36.00" : "$18.00"} website estimate · group of 2`,
          { exact: true },
        ),
      ).toBeTruthy();
      expect(
        screen.getByText(/Estimate based on information from the official website/).textContent,
      ).toContain(`USD per ${basis}`);
      expect(screen.getByRole("link", { name: "View official website" }).getAttribute("href")).toBe(
        "https://activity.example/prices",
      );
      expect(screen.queryByText(/Rough estimate for/)).toBeNull();
      expect(screen.queryByText(/Tax and tip/)).toBeNull();
      await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
      expect(mocks.api.mock.calls[0][0]).toBe("places/details");
    },
  );

  it.each(["official-menu", "official-website"] as const)(
    "keeps an exact official set meal ahead of a stored %s estimate",
    async (scope) => {
      const { trip, activity } = fixture();
      trip.input.currency = "USD";
      const priced: Activity = {
        ...activity,
        category: "food",
        cost: null,
        costRange: null,
        priceLevel: null,
        costStatus: "unknown",
        priceEstimate: {
          ...estimate,
          min: 1800,
          max: 1800,
          basis: "person",
          scope,
          sourceUrl: "https://restaurant.example/menu",
        },
        officialTicket: {
          amount: 2200,
          currency: "USD",
          evidence: "Set meal USD 22 per person.",
          sourceUrl: "https://restaurant.example/set-meal",
          checkedAt: estimate.estimatedAt,
          visitDate: trip.days[0].date,
          kind: "set-meal",
        },
      };
      render(
        <ActivityDetails
          activity={priced}
          trip={trip}
          visitDate={trip.days[0].date}
          onClose={vi.fn()}
        />,
      );
      expect(
        screen.getByText("$44.00 official set meal · group of 2", { exact: true }),
      ).toBeTruthy();
      expect(screen.queryByRole("link", { name: "View official menu" })).toBeNull();
      expect(screen.queryByRole("link", { name: "View official website" })).toBeNull();
      expect(
        screen.getByRole("link", { name: "View official price source" }).getAttribute("href"),
      ).toBe("https://restaurant.example/set-meal");
      expect(screen.queryByText(/Tax and tip are not included in this estimate/)).toBeNull();
      await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
    },
  );

  it("keeps stored alternative prices and their estimate explanations out of the details view", async () => {
    const { trip, activity } = fixture();
    const alternative = {
      ...activity.alternatives![0],
      cost: null,
      costRange: null,
      priceLevel: null,
      costStatus: "unknown" as const,
      priceEstimate: { ...estimate, basis: "person" as const },
    };
    render(
      <ActivityDetails
        activity={{ ...activity, alternatives: [alternative] }}
        trip={trip}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByRole("region", { name: "Alternatives" })).toBeNull();
    expect(screen.queryByText(alternative.name, { exact: true })).toBeNull();
    expect(screen.queryByText(/USD per person\. Rough estimate for Lisbon/)).toBeNull();
    expect(screen.queryByText(/Only one matching option/)).toBeNull();
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
  });

  it("uses readable placeholders and canonical Maps links for stored Google references", async () => {
    mocks.api.mockReturnValue(new Promise(() => {}));
    const { trip, activity } = fixture();
    const googleSource = {
      provider: "google" as const,
      id: "saved_main",
      url: null,
      retrievedAt: "2026-12-07",
    };
    const stored: Activity = {
      ...activity,
      name: "Saved Google place",
      googlePlaceId: "saved_main",
      sources: [googleSource],
      alternatives: [
        {
          ...activity.alternatives![0],
          name: "Saved Google place",
          googlePlaceId: "saved_alternative",
          placeId: "saved_alternative",
          sources: [{ ...googleSource, id: "saved_alternative" }],
        },
      ],
    };
    render(<ActivityDetails activity={stored} trip={trip} onClose={vi.fn()} />);
    expect(screen.getByRole("dialog", { name: "Saved place" })).toBeTruthy();
    expect(screen.getByText(/Refreshing this saved Google Maps place/)).toBeTruthy();
    expect(screen.queryByText("Saved alternative 1", { exact: true })).toBeNull();
    expect(screen.queryByText("Saved Google place", { exact: true })).toBeNull();
    const link = screen.getByRole("link", { name: "Open saved place in Google Maps" });
    expect(new URL(link.getAttribute("href")!).searchParams.get("query_place_id")).toBe(
      "saved_main",
    );
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
  });

  it("keeps the current reference readable without exposing alternatives when refresh fails", async () => {
    mocks.api.mockRejectedValue(
      new ApiError("Place service is unavailable.", "PROVIDER_SETUP", 503, {}, false),
    );
    const { trip, activity } = fixture();
    const stored: Activity = {
      ...activity,
      name: "Saved Google place",
      googlePlaceId: "saved_main",
      sources: [{ provider: "google", id: "saved_main", url: null, retrievedAt: "2026-12-07" }],
    };
    render(<ActivityDetails activity={stored} trip={trip} onClose={vi.fn()} />);
    await screen.findByText(/This saved place's current details are unavailable/);
    expect(screen.queryByRole("region", { name: "Alternatives" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open saved place in Google Maps" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe("demo alternative fixtures", () => {
  it.each([
    ["Lisbon, Portugal", "EUR"],
    ["Paris, France", "EUR"],
    ["Tokyo, Japan", "JPY"],
  ] as const)(
    "uses two or three unscheduled, distinct sample candidates per stop in %s",
    (destination, currency) => {
      const trip = makeDemoTrip({ ...defaultTripInput(), destination, currency })!;
      expect(itinerarySchema.safeParse(trip).success).toBe(true);
      const candidates = demoCandidates(destination, true)!.candidates;
      const activities = trip.days.flatMap((day) => day.activities);
      const scheduledIds = new Set(activities.map((activity) => activity.placeId));
      const scheduledNames = new Set(
        activities.map((activity) => activity.name.toLocaleLowerCase()),
      );
      for (const activity of activities) {
        expect(activity.priceEstimate).toBeUndefined();
        expect(activity.alternatives!.length).toBeGreaterThanOrEqual(2);
        expect(activity.alternatives!.length).toBeLessThanOrEqual(3);
        const ids = activity.alternatives!.map((alternative) => alternative.placeId);
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids).not.toContain(activity.placeId);
        expect(
          new Set(activity.alternatives!.map((place) => place.name.toLocaleLowerCase())).size,
        ).toBe(ids.length);
        for (const alternative of activity.alternatives!) {
          const candidate = candidates.find((item) => item.id === alternative.placeId)!;
          expect(candidate).toBeTruthy();
          expect(alternative.name).toBe(candidate.name);
          expect(scheduledIds.has(alternative.placeId)).toBe(false);
          expect(scheduledNames.has(alternative.name.toLocaleLowerCase())).toBe(false);
          expect(alternative.googlePlaceId).toBeNull();
          expect(alternative.priceEstimate).toBeUndefined();
          expect(alternative.sources[0].provider).toBe("demo");
          expect(alternative.costRange).toEqual(candidate.costRange);
          expect(alternative).not.toHaveProperty("id");
          expect(alternative).not.toHaveProperty("startTime");
          expect(alternative).not.toHaveProperty("duration");
          expect(alternative).not.toHaveProperty("alternatives");
          if (activity.category === "food") expect(alternative.category).toBe("food");
        }
      }
      expect(mocks.api).not.toHaveBeenCalled();
    },
  );

  it("keeps the original default schedules, canonical IDs and sample costs", () => {
    const samples = [
      {
        destination: "Lisbon, Portugal",
        currency: "EUR",
        key: "lisbon",
        names: [
          "Pastéis de Belém",
          "Jerónimos Monastery",
          "Belém riverside lunch",
          "Belém Tower gardens",
          "Praça do Comércio",
          "Lisbon Cathedral",
          "Alfama lunch",
          "Miradouro de Santa Luzia",
          "Jardim da Estrela",
          "National Museum of Ancient Art",
          "Santos neighborhood lunch",
          "Time Out Market surroundings",
        ],
        starts: [
          "09:00",
          "10:15",
          "12:15",
          "14:00",
          "09:00",
          "10:20",
          "11:50",
          "13:35",
          "09:00",
          "10:40",
          "13:10",
          "14:55",
        ],
        durations: [45, 90, 75, 60, 50, 60, 75, 60, 70, 120, 75, 60],
        costs: [800, 1800, 2200, 0, 0, 500, 2000, 0, 0, 1500, 2200, 1000],
      },
      {
        destination: "Paris, France",
        currency: "EUR",
        key: "paris",
        names: [
          "Jardin du Luxembourg",
          "Latin Quarter cafés",
          "Île de la Cité",
          "Seine riverside walk",
          "Musée d'Orsay",
          "Saint-Germain lunch",
          "Jardin des Tuileries",
          "Palais-Royal gardens",
        ],
        starts: [
          "09:00",
          "10:45",
          "12:15",
          "14:15",
          "09:00",
          "11:30",
          "13:15",
          "15:00",
          "09:00",
          "10:45",
          "12:15",
          "14:15",
        ],
        durations: [75, 60, 90, 60, 120, 75, 75, 60],
        costs: [0, 1800, 0, 0, 1600, 2500, 0, 0],
      },
      {
        destination: "Tokyo, Japan",
        currency: "JPY",
        key: "tokyo",
        names: [
          "Sensō-ji",
          "Nakamise shopping street",
          "Asakusa lunch",
          "Sumida Park",
          "Ueno Park",
          "Tokyo National Museum",
          "Ueno neighborhood lunch",
          "Ameyoko",
        ],
        starts: [
          "09:00",
          "11:00",
          "12:30",
          "14:15",
          "09:00",
          "10:45",
          "13:15",
          "15:00",
          "09:00",
          "11:00",
          "12:30",
          "14:15",
        ],
        durations: [90, 60, 75, 60, 75, 120, 75, 60],
        costs: [0, 1200, 2000, 0, 0, 1000, 1800, 1000],
      },
    ] as const;
    for (const sample of samples) {
      const trip = makeDemoTrip({
        ...defaultTripInput(),
        destination: sample.destination,
        currency: sample.currency,
      })!;
      const activities = trip.days.flatMap((day) => day.activities);
      expect(activities.map((activity) => activity.startTime)).toEqual(sample.starts);
      expect(
        activities.map((activity) => ({
          name: activity.name,
          placeId: activity.placeId,
          duration: activity.duration,
          cost: activity.cost,
        })),
      ).toEqual(
        Array.from({ length: 12 }, (_, index) => {
          const sourceIndex = index % sample.names.length;
          return {
            name: sample.names[sourceIndex],
            placeId: `demo_${sample.key}_${sourceIndex}`,
            duration: sample.durations[sourceIndex],
            cost: sample.costs[sourceIndex],
          };
        }),
      );
    }
  });

  it("builds complete sample choices without provider or AI requests", () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("Demo generation must not make network requests.");
    });
    try {
      for (const destination of ["Lisbon", "Paris", "Tokyo"]) {
        expect(makeDemoTrip({ ...defaultTripInput(), destination })).not.toBeNull();
      }
      expect(fetch).not.toHaveBeenCalled();
      expect(mocks.api).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });
});
