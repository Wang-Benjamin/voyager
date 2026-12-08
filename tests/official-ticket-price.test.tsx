// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { OfficialTicketPrice } from "@/components/official-ticket-price";
import { ActivityDetails } from "@/components/activity-details";
import { AlternativePicker } from "@/components/alternative-picker";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import type { Activity } from "@/lib/domain/schema";

const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/client/api", async (original) => ({
  ...(await original<typeof import("@/lib/client/api")>()),
  api: mocks.api,
}));

function fixture() {
  const trip = makeDemoTrip(defaultTripInput())!;
  trip.input.currency = "EUR";
  trip.input.travelers = 2;
  const visitDate = trip.days[0].date;
  const place: Activity = {
    ...trip.days[0].activities[0],
    category: "museum",
    googlePlaceId: "official_museum",
    cost: null,
    costRange: null,
    priceLevel: null,
    costStatus: "unknown",
    priceEstimate: {
      min: 1000,
      max: 1000,
      currency: "EUR",
      basis: "person",
      method: "ai",
      scope: "city-category",
      estimatedAt: "2026-12-07T00:00:00Z",
    },
    officialTicket: {
      amount: 2700,
      currency: "EUR",
      evidence: "Standard adult admission €27. Child and member rates differ.",
      sourceUrl: "https://museum.example/tickets",
      checkedAt: "2026-12-07T12:00:00Z",
      visitDate,
    },
  };
  return { trip, place, visitDate };
}

beforeEach(() => {
  mocks.api.mockReset().mockResolvedValue({
    placeId: null,
    name: "Museum",
    rating: null,
    ratingCount: null,
    hours: [],
    priceLevel: null,
    website: null,
    mapsUrl: null,
    reviews: [],
  });
});
afterEach(cleanup);

describe("stored official adult admission", () => {
  it.each([
    { freeVisit: "admission" as const, label: "Free admission" },
    { freeVisit: "public-viewing" as const, label: "Free to view" },
  ])(
    "shows scoped $label in activity details with evidence, source and date",
    async ({ freeVisit, label }) => {
      const { trip, place, visitDate } = fixture();
      const evidence =
        freeVisit === "admission"
          ? "General admission to the permanent collection is free."
          : "The public promenade offers free exterior viewing. Guided visits are separately ticketed.";
      const freePlace = {
        ...place,
        officialTicket: {
          ...place.officialTicket!,
          amount: 0,
          currency: "USD",
          freeVisit,
          evidence,
        },
      };
      render(
        <ActivityDetails
          activity={freePlace}
          trip={trip}
          visitDate={visitDate}
          onClose={vi.fn()}
        />,
      );
      expect(screen.getAllByText(label, { exact: true })).toHaveLength(2);
      expect(screen.getByText(evidence)).toBeTruthy();
      expect(screen.getByText(/Checked Dec 7, 2026/).textContent).toContain(visitDate);
      expect(
        screen.getByRole("link", { name: "View official visit source" }).getAttribute("href"),
      ).toBe(freePlace.officialTicket.sourceUrl);
      expect(screen.queryByText(/Published adult admission/)).toBeNull();
      expect(screen.queryByText(/Rough estimate for/)).toBeNull();
      if (freeVisit === "public-viewing")
        expect(
          screen.getByText(/Paid entry, tours and guided visits are not included/),
        ).toBeTruthy();
      await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
      expect(mocks.api.mock.calls[0][0]).toBe("places/details");
    },
  );

  it.each([
    { freeVisit: "admission" as const, label: "Free admission" },
    { freeVisit: "public-viewing" as const, label: "Free to view" },
  ])(
    "shows $label for a saved alternative without changing selection or the original trip",
    ({ freeVisit, label }) => {
      const { trip, place } = fixture();
      const day = trip.days[0];
      const current = day.activities.find((activity) => activity.category !== "food")!;
      current.alternatives = [
        {
          ...current.alternatives![0],
          category: current.category,
          location: current.location,
          cost: null,
          costRange: null,
          priceLevel: null,
          costStatus: "unknown",
          officialTicket: {
            ...place.officialTicket!,
            amount: 0,
            currency: "USD",
            freeVisit,
            evidence: "Public access is free; optional guided visits are charged separately.",
          },
          name: "Public viewpoint",
          placeId: "public_viewpoint",
          googlePlaceId: "public_viewpoint",
          recommendationReason: "Another public stop nearby.",
        },
      ];
      const snapshot = structuredClone(trip);
      const onAccept = vi.fn();
      render(
        <AlternativePicker
          trip={trip}
          dayId={day.id}
          activityId={current.id}
          busy={false}
          onClose={vi.fn()}
          onAccept={onAccept}
        />,
      );
      const radio = screen.getByRole("radio", { name: "Public viewpoint" }) as HTMLInputElement;
      const card = within(radio.closest("li")!);
      expect(card.getAllByText(label, { exact: true })).toHaveLength(2);
      const source = card.getByRole("link", { name: "View official visit source" });
      expect(source.closest("label")).toBeNull();
      fireEvent.click(source);
      expect(radio.checked).toBe(false);
      fireEvent.click(radio);
      expect(screen.getByRole("region", { name: "Replacement preview" })).toBeTruthy();
      expect(
        (screen.getByRole("button", { name: "Apply replacement" }) as HTMLButtonElement).disabled,
      ).toBe(false);
      expect(onAccept).not.toHaveBeenCalled();
      expect(mocks.api).not.toHaveBeenCalled();
      expect(trip).toEqual(snapshot);
    },
  );

  it("keeps a selected paid user activity price while presenting the narrower free public-viewing source", async () => {
    const { trip, place, visitDate } = fixture();
    render(
      <ActivityDetails
        activity={{
          ...place,
          cost: 5000,
          costStatus: "user",
          officialTicket: { ...place.officialTicket!, amount: 0, freeVisit: "public-viewing" },
        }}
        trip={trip}
        visitDate={visitDate}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText("€100.00 · group of 2", { exact: true })).toBeTruthy();
    expect(screen.getByText("Budget uses the current activity price.")).toBeTruthy();
    expect(screen.getByText(/Paid entry, tours and guided visits are not included/)).toBeTruthy();
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
  });

  it("renders the matching quote, evidence, date and official source without requests or a check button", () => {
    const { place, visitDate } = fixture();
    const original = structuredClone(place);
    render(<OfficialTicketPrice place={place} visitDate={visitDate} />);
    expect(screen.getByText("Published adult admission: €27.00 EUR per adult")).toBeTruthy();
    expect(screen.getByText(place.officialTicket!.evidence)).toBeTruthy();
    expect(screen.getByText(/Checked Dec 7, 2026/).textContent).toContain(visitDate);
    expect(
      screen.getByRole("link", { name: "View official ticket source" }).getAttribute("href"),
    ).toBe(place.officialTicket!.sourceUrl);
    expect(screen.queryByRole("button")).toBeNull();
    expect(mocks.api).not.toHaveBeenCalled();
    expect(place).toEqual(original);
  });

  it("hides saved quotes for a different or missing visit date and when no quote was saved", () => {
    const { place, visitDate } = fixture();
    const view = render(<OfficialTicketPrice place={place} visitDate="2030-01-01" />);
    expect(screen.queryByText(/Published adult admission/)).toBeNull();
    view.rerender(<OfficialTicketPrice place={place} />);
    expect(screen.queryByRole("link")).toBeNull();
    view.rerender(
      <OfficialTicketPrice place={{ ...place, officialTicket: undefined }} visitDate={visitDate} />,
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(mocks.api).not.toHaveBeenCalled();
  });

  it.each([
    { cost: 1500, costStatus: "user" as const },
    { cost: 1500, costStatus: "source" as const },
    { priceLevel: "PRICE_LEVEL_FREE" as const },
    { costRange: { min: 1500, max: 2000, currency: "EUR" } },
  ])(
    "shows the source quote and identifies when another price is used in the budget (%j)",
    (overrides) => {
      const { place, visitDate } = fixture();
      render(<OfficialTicketPrice place={{ ...place, ...overrides }} visitDate={visitDate} />);
      expect(screen.getByText(/Published adult admission/)).toBeTruthy();
      expect(screen.getByText("Budget uses the current activity price.")).toBeTruthy();
      expect(screen.getByRole("link", { name: "View official ticket source" })).toBeTruthy();
      expect(mocks.api).not.toHaveBeenCalled();
    },
  );

  it("shows free published admission and stored quotes without requiring a live Google reference", () => {
    const { place, visitDate } = fixture();
    render(
      <OfficialTicketPrice
        place={{
          ...place,
          googlePlaceId: null,
          officialTicket: { ...place.officialTicket!, amount: 0 },
        }}
        visitDate={visitDate}
      />,
    );
    expect(screen.getByText("Published adult admission: €0.00 EUR per adult")).toBeTruthy();
    expect(mocks.api).not.toHaveBeenCalled();
  });

  it("shows the selected official price in details and keeps the older rough estimate explanation hidden", async () => {
    const { trip, place, visitDate } = fixture();
    render(
      <ActivityDetails activity={place} trip={trip} visitDate={visitDate} onClose={vi.fn()} />,
    );
    expect(screen.getByText("€54.00 official adult admission · group of 2")).toBeTruthy();
    expect(screen.getByText("Published adult admission: €27.00 EUR per adult")).toBeTruthy();
    expect(screen.queryByText(/Rough estimate for/)).toBeNull();
    expect(screen.queryByRole("button", { name: /official ticket price/i })).toBeNull();
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
    expect(mocks.api.mock.calls[0][0]).toBe("places/details");
  });

  it("falls back to the stored estimate in details when the quote belongs to another date", async () => {
    const { trip, place, visitDate } = fixture();
    render(
      <ActivityDetails
        activity={{
          ...place,
          officialTicket: { ...place.officialTicket!, visitDate: "2030-01-01" },
        }}
        trip={trip}
        visitDate={visitDate}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText("€20.00 estimate · group of 2")).toBeTruthy();
    expect(screen.getByText(/Rough estimate for/)).toBeTruthy();
    expect(screen.queryByText(/Published adult admission/)).toBeNull();
    expect(screen.queryByRole("link", { name: "View official ticket source" })).toBeNull();
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
    expect(mocks.api.mock.calls[0][0]).toBe("places/details");
  });

  it("shows an alternative's stored official source without selecting it, preserves preview, and never checks prices", () => {
    const { trip, place } = fixture();
    const day = trip.days[0];
    const current = day.activities[0];
    current.alternatives = [
      {
        ...current.alternatives![0],
        category: "food",
        location: current.location,
        cost: place.cost,
        costRange: place.costRange,
        priceLevel: place.priceLevel,
        costStatus: place.costStatus,
        priceEstimate: place.priceEstimate,
        officialTicket: {
          ...place.officialTicket!,
          kind: "set-meal",
          evidence: "Lunch set menu: €27 per person.",
          sourceUrl: "https://restaurant.example/menu",
        },
        name: "Nearby restaurant",
        placeId: "new_restaurant",
        googlePlaceId: "new_restaurant",
        recommendationReason: "A nearby restaurant.",
      },
    ];
    const original = structuredClone(trip);
    const onAccept = vi.fn();
    render(
      <AlternativePicker
        trip={trip}
        dayId={day.id}
        activityId={current.id}
        busy={false}
        onClose={vi.fn()}
        onAccept={onAccept}
      />,
    );
    const radio = screen.getByRole("radio", { name: "Nearby restaurant" }) as HTMLInputElement;
    const card = within(radio.closest("li")!);
    expect(card.getByText("€54.00 official set meal · group of 2")).toBeTruthy();
    expect(card.getByText("Published set meal: €27.00 EUR per person")).toBeTruthy();
    fireEvent.click(card.getByRole("link", { name: "View official price source" }));
    expect(radio.checked).toBe(false);
    expect(
      (screen.getByRole("button", { name: "Apply replacement" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(radio);
    expect(screen.getByRole("region", { name: "Replacement preview" })).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Apply replacement" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(onAccept).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /official ticket price/i })).toBeNull();
    expect(mocks.api).not.toHaveBeenCalled();
    expect(trip).toEqual(original);
  });
});
