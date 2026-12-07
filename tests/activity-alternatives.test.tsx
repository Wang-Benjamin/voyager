// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { ActivityDetails } from "@/components/activity-details";
import { activityCostLabel } from "@/lib/domain/itinerary";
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

describe("saved activity alternatives", () => {
  it("shows distinct saved choices with reasons, sample costs and Maps links", async () => {
    const { trip, activity } = fixture();
    render(<ActivityDetails activity={activity} trip={trip} onClose={vi.fn()} />);
    const section = screen.getByRole("region", { name: "Alternatives" });
    const choices = within(section).getAllByRole("listitem");
    expect(choices).toHaveLength(activity.alternatives!.length);
    activity.alternatives!.forEach((alternative, index) => {
      expect(within(choices[index]).getByText(alternative.name, { exact: true })).toBeTruthy();
      expect(
        within(choices[index]).getByText(alternative.recommendationReason, { exact: true }),
      ).toBeTruthy();
      expect(
        within(choices[index]).getByText(
          activityCostLabel(alternative, trip.input.travelers, trip.input.currency),
          { exact: true },
        ),
      ).toBeTruthy();
      const link = within(choices[index]).getByRole("link", {
        name: `Search for ${alternative.name} in Google Maps`,
      });
      expect(new URL(link.getAttribute("href")!).searchParams.get("query")).toContain(
        alternative.name,
      );
      expect(within(choices[index]).getByText(/Sample estimate/)).toBeTruthy();
    });
    expect(within(section).queryByRole("button")).toBeNull();
    expect(within(section).queryByText(/AI estimate/)).toBeNull();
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

  it("explains the selected AI price scope, unit basis and estimate date", async () => {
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
      screen.getByText(/USD per group\. Rough AI estimate for Lisbon and this activity category/),
    ).toBeTruthy();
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
    expect(screen.queryByText(/Rough AI estimate for/)).toBeNull();
    expect(screen.getByText("$84.00 · group of 2", { exact: true })).toBeTruthy();
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
  });

  it("explains AI prices for alternatives without adding their costs to the main stop", async () => {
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
    const section = screen.getByRole("region", { name: "Alternatives" });
    expect(within(section).getByText(/USD per person\. Rough AI estimate for Lisbon/)).toBeTruthy();
    expect(within(section).getByText(/Only one matching option was available/)).toBeTruthy();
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
    expect(screen.getByText("Saved alternative 1", { exact: true })).toBeTruthy();
    expect(screen.queryByText("Saved Google place", { exact: true })).toBeNull();
    const link = screen.getByRole("link", { name: "Open Saved alternative 1 in Google Maps" });
    expect(new URL(link.getAttribute("href")!).searchParams.get("query_place_id")).toBe(
      "saved_alternative",
    );
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
  });

  it("keeps stored choices readable when refreshing the main place fails", async () => {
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
    expect(screen.getByRole("region", { name: "Alternatives" })).toBeTruthy();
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
